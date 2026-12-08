//! 积分共享页的**实时监控**：内存里的秒级计数器。
//!
//! ## 为什么不直接读 `gateway-metrics.jsonl`
//!
//! 那份是**事后账本**（只写不读、按请求追加、超 1 MB 才滚动）。要 1 秒刷一次就得
//! 反复读几 MB 文件，成本高且数据天生滞后。所以这里另起一层**只活在内存里**的状态：
//!
//! ```text
//! 请求进 handle()   → start()        活跃 +1，登记条目（模型 / Key / 开始时刻）
//! Trace::hit()      → set_upstream() 条目补上「路由到了哪个上游」
//! 上游首字          → first_byte()   记「首字延迟」，活跃条目进入「输出中」
//! 流式每批次        → note_output()  累加已收字节（给活跃条目做进度）
//! Trace::finish()   → finish()       活跃 -1，把这条计入秒桶 / 分钟桶 + 最近请求表
//! 前端每秒          → snapshot(60)   读桶 → 聚合 → 渲染
//! ```
//!
//! ## 三个必须守住的点
//!
//! 1. **活跃计数不能泄漏**：任何提前 return 都得走 [`ActiveGuard`]（Drop 时减一），
//!    否则面板永远显示「正在跑」。`finish` 与 `abandon` 都是幂等的（按 id 找，找不到就忽略）。
//! 2. **刻度分两种**：秒桶留 300 个（5 分钟）、分钟桶留 60 个（1 小时）。60 秒/5 分钟窗口
//!    读秒桶，1 小时窗口读分钟桶 —— 只用一套秒桶要 3600 个槽，没必要。
//! 3. **只报真数**：token 来自上游 usage（拿不到就是 0，不估）；已收字节是上游原始流长度，
//!    不等于 token，界面上必须分开写。**不做**积分/金额折算（用户 2026-11-04 明确不要）。

use std::collections::{HashMap, VecDeque};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, OnceLock};

use serde_json::{json, Value};

/// 秒桶个数（5 分钟）。
const SEC_BUCKETS: usize = 300;
/// 分钟桶个数（1 小时）。
const MIN_BUCKETS: usize = 60;
/// 活跃列表上限：极端并发下只留最近这么多条，避免快照无限大。
const MAX_ACTIVE: usize = 32;
/// 活跃条目最多活这么久（20 分钟）：兜底清扫，见 `snapshot`。
const STALE_ACTIVE_MS: i64 = 20 * 60 * 1000;
/// 「最近请求」表按**问题数**淘汰的阈值：最多留 30 个不同问题的行，
/// 每个问题的行数不限（换号/中断拆多少行都保留）。
/// 为什么只在内存留：这是实时监控的补充视图，事后对账去翻
/// `gateway-metrics.jsonl`（那里全量、带完整错误原文）。
const MAX_RECENT_QUESTIONS: usize = 30;

/// 一个时间桶的累计值。
#[derive(Default, Clone)]
struct Slice {
    requests: u32,
    ok: u32,
    failed: u32,
    /// 被中断的请求（客户端点了停止 / 连接断了）：**不计入 requests、不计入失败率**。
    ///
    /// 它存在的唯一理由：用户点了停止之后，窗口里如果一片 0，看上去像统计坏了
    /// （2026-11-04 用户实测）。这一格让面板能说清「我看见了你的请求，是它被停了」。
    aborted: u32,
    queued: u32,
    prompt: i64,
    completion: i64,
    ttft_sum: i64,
    ttft_n: u32,
    /// 按 Key 的切片（只有产生过用量的 Key 才有条目）。
    keys: Option<HashMap<String, Slice>>,
}

/// 时间桶：`slot` 是它对应的秒（秒桶）或分钟（分钟桶）起点。
struct Bucket {
    slot: i64,
    data: Slice,
}

impl Bucket {
    fn new() -> Self {
        Self {
            slot: i64::MIN,
            data: Slice::default(),
        }
    }
    /// 归位到 `slot`：换桶就清空（环形复用）。
    fn at(&mut self, slot: i64) -> &mut Slice {
        if self.slot != slot {
            self.slot = slot;
            self.data = Slice::default();
        }
        &mut self.data
    }
}

/// 一条正在跑的请求。
struct Active {
    id: u64,
    model: String,
    scope: String,
    key_id: Option<String>,
    /// 下游客户端名（`classify_downstream`：trae / codebuddy / workbuddy / …）。
    client: String,
    /// 用户本轮输入的那句话（请求体 messages 里最后一条真 user 文本，
    /// 已剥掉 `<user_query>` 包装）。`set_question` 之后才有。
    question: String,
    /// 落到的上游池 key（`qoder:xxx` 等）。`set_upstream` 之后才有，空 = 还没选到号。
    upstream: String,
    /// 上游显示名（`PoolEntry::label`）。空 = 没拿到显示名，界面回退池 key。
    upstream_label: String,
    started_ms: i64,
    first_byte_ms: Option<i64>,
    /// 已收上游原始字节（含 SSE / JSON 协议开销，**不是 token**）。
    got_bytes: u64,
}

/// 一条已经收尾的请求（快照里 `recent` 数组的行，给面板「最近请求」表）。
struct Recent {
    /// 请求 id。`abandon` 与 `finish` 是同一条请求的两个收尾口，
    /// 靠它才能在「abandon 先跑」时把中断行改写回真实结果。
    id: u64,
    ts_ms: i64,
    model: String,
    scope: String,
    /// 用的哪把 Key 的**显示名**（压行时就地解析；没用到 Key 是空串）。
    key: String,
    /// 下游客户端名（UA + 特征头识别，2026-12-05 实测校准）。
    client: String,
    /// 显示名优先，没有就回退池 key —— 推好之后界面拿来即用，不再各自回退一遍。
    upstream: String,
    ok: bool,
    /// 被中断（客户端点了停止 / 守卫兜底）：不算失败，也没有 token。
    aborted: bool,
    /// 失败原因摘要（已压平、300 字内）。成功 / 中断时为空。
    error: String,
    /// 用户本轮输入的那句话（从活跃条目透传）。
    question: String,
    ttft_ms: Option<i64>,
    total_ms: i64,
    /// `None` = 上游没给这项统计（不许拿 0 冒充）。
    prompt: Option<i64>,
    completion: Option<i64>,
}

struct State {
    sec: Vec<Bucket>,
    min: Vec<Bucket>,
    active: Vec<Active>,
    /// 最近收尾的请求（尾部进、快照里倒序输出 → 最新在上）。
    recent: VecDeque<Recent>,
    /// Key 名字缓存：`key_id → (name, 刷新时刻 ms)`。避免每秒读一次 keys 文件。
    names: HashMap<String, (String, i64)>,
}

fn state() -> &'static Mutex<State> {
    static S: OnceLock<Mutex<State>> = OnceLock::new();
    S.get_or_init(|| {
        Mutex::new(State {
            sec: (0..SEC_BUCKETS).map(|_| Bucket::new()).collect(),
            min: (0..MIN_BUCKETS).map(|_| Bucket::new()).collect(),
            active: Vec::new(),
            recent: VecDeque::new(),
            names: HashMap::new(),
        })
    })
}

/// 下一个活跃条目 id（0 表示「没登记」）。
fn next_id() -> u64 {
    static N: AtomicU64 = AtomicU64::new(0);
    N.fetch_add(1, Ordering::Relaxed) + 1
}

fn now_ms() -> i64 {
    crate::modules::qoder_accounts::now_ms()
}

fn lock() -> std::sync::MutexGuard<'static, State> {
    // 监控数据**不值得让业务为它失败**：锁中毒时直接拿回内部值。
    state().lock().unwrap_or_else(|e| e.into_inner())
}

// ---------------------------------------------------------------------------
// 写入侧
// ---------------------------------------------------------------------------

/// 登记一条请求，返回 id（`Trace::live_id`）。
///
/// Key 此刻往往还没校验（传 `None`），之后由 `set_key` 补上；
/// Key 显示名在快照时按 `key_id` 现查（带 5 秒缓存），不在这里解析。
pub fn start(model: &str, scope: &str, key_id: Option<&str>) -> u64 {
    let id = next_id();
    let mut st = lock();
    if st.active.len() >= MAX_ACTIVE {
        // 只留最近的：老条目丢掉（它的 finish 会找不到 → 幂等忽略）
        st.active.remove(0);
    }
    st.active.push(Active {
        id,
        model: model.to_string(),
        scope: scope.to_string(),
        key_id: key_id.map(str::to_string),
        client: String::new(),
        question: String::new(),
        upstream: String::new(),
        upstream_label: String::new(),
        started_ms: now_ms(),
        first_byte_ms: None,
        got_bytes: 0,
    });
    id
}

/// 补上作用域（`Trace::hit` 里才知道是 trae-cn / qoder / wb）。
///
/// 登记时还不知道，先给空串；界面上不能显示空作用域，所以命中后立刻补。
pub fn set_scope(id: u64, scope: &str) {
    if id == 0 || scope.is_empty() {
        return;
    }
    let mut st = lock();
    if let Some(a) = st.active.iter_mut().find(|a| a.id == id) {
        a.scope = scope.to_string();
    }
}

/// 补上 Key（`Trace::hit` 里才知道最终用了哪把 Key）。
pub fn set_key(id: u64, key_id: Option<&str>) {
    if id == 0 {
        return;
    }
    let Some(k) = key_id else { return };
    let mut st = lock();
    if let Some(a) = st.active.iter_mut().find(|a| a.id == id) {
        a.key_id = Some(k.to_string());
    }
}

/// 补下游客户端名（`classify_downstream` 的结果，chat 入口识别完就写）。
pub fn set_client(id: u64, client: &str) {
    if id == 0 || client.is_empty() {
        return;
    }
    let mut st = lock();
    if let Some(a) = st.active.iter_mut().find(|a| a.id == id) {
        a.client = client.to_string();
    }
}

/// 补「用户本轮输入的那句话」（chat 入口解析完请求体就写，给
/// 「正在跑 / 最近请求」两表显示）。取不到就留空，界面回退「—」。
pub fn set_question(id: u64, question: &str) {
    if id == 0 || question.is_empty() {
        return;
    }
    let mut st = lock();
    if let Some(a) = st.active.iter_mut().find(|a| a.id == id) {
        a.question = question.to_string();
    }
}

/// 补上最终路由到的上游（`Trace::hit` 里才知道：池 key + 显示名）。
///
/// 换号重试时每个候选拿一份克隆各 `hit` 一次，后写的覆盖先写的 —— 条目上留下的
/// 恰好是「当前正在试 / 最终成功」的那个号，正是界面要显示的。
pub fn set_upstream(id: u64, key: &str, label: &str) {
    if id == 0 || key.is_empty() {
        return;
    }
    let mut st = lock();
    if let Some(a) = st.active.iter_mut().find(|a| a.id == id) {
        a.upstream = key.to_string();
        a.upstream_label = label.to_string();
    }
}

/// 上游的显示串：显示名前带上产品（`qoder / trae / wb`），让人一眼分清同名账号
/// 挂在哪个产品下（2026-12-04 用户要求）。产品取自池 key 前缀 —— key 本身就是
/// 事实来源，不用再传一个参数。没有显示名就回退池 key（它自带 `qoder:` 前缀）。
/// 收尾时明确传入的 label 优先，其次条目里存的显示名，最后回退池 key。
fn upstream_display(hit_label: &str, entry_label: &str, entry_key: &str) -> String {
    let label = if !hit_label.is_empty() {
        hit_label
    } else if !entry_label.is_empty() {
        entry_label
    } else {
        return entry_key.to_string();
    };
    let product = entry_key.split(':').next().unwrap_or("");
    let product = if product == "workbuddy" { "wb" } else { product };
    if product.is_empty() {
        label.to_string()
    } else {
        format!("{product} · {label}")
    }
}

/// 往「最近请求」表里压一条（2026-12-08 用户定版：**按问题数淘汰，条数不限**）。
///
/// 同一问题的多行（合并拆行、换号、中断改写）归为一组；已有 30 个不同问题时，
/// 丢掉最老那个问题的**整组**行，腾出空间再压新行。条数本身不设上限 ——
/// 一个问题拆再多行（连续换号几十次）也就多占几十条几百字节，无所谓。
fn push_recent(st: &mut State, r: Recent) {
    st.recent.push_back(r);
    // 从头部找最老问题的第一行，整组淘汰：头部是最老的行，同问题的行因为
    // 交错收尾不一定物理连续，所以沿链扫完整个「最老问题」的连续段。
    if distinct_question_count(&st.recent) > MAX_RECENT_QUESTIONS {
        let oldest_q = st
            .recent
            .front()
            .map(|old| {
                if old.question.is_empty() {
                    // 没取到问题输入的行没有分组语义，按 id 单独成组。
                    format!("\0id{}", old.id)
                } else {
                    old.question.clone()
                }
            })
            .unwrap_or_default();
        while st
            .recent
            .front()
            .map(|old| {
                if old.question.is_empty() {
                    format!("\0id{}", old.id) == oldest_q
                } else {
                    old.question == oldest_q
                }
            })
            .unwrap_or(false)
        {
            st.recent.pop_front();
        }
    }
}

/// 环形缓冲里有多少个**不同的问题**（空问题行每个单独计数，与淘汰口径一致）。
fn distinct_question_count(recent: &VecDeque<Recent>) -> usize {
    let mut seen = std::collections::HashSet::new();
    for r in recent.iter() {
        if r.question.is_empty() {
            seen.insert(format!("\0id{}", r.id));
        } else {
            seen.insert(r.question.clone());
        }
    }
    seen.len()
}

/// `finish` 晚于 `abandon` 到达时，把最近表里那条「中断」行改写成真实结果。
///
/// 只改这一条（按请求 `id` 从尾部往前找中断行，abandon 刚写的通常就是表尾），
/// 找不到就直接放弃——宁可少一条，也不编一条。
fn amend_aborted_recent(
    st: &mut State,
    id: u64,
    ok: bool,
    prompt: Option<i64>,
    completion: Option<i64>,
    ttft_ms: Option<i64>,
    total_ms: i64,
    err: &str,
) {
    let Some(pos) = st.recent.iter().rposition(|r| r.id == id && r.aborted) else {
        return;
    };
    let r = &mut st.recent[pos];
    r.ok = ok;
    r.aborted = false;
    r.error = err.to_string();
    r.prompt = prompt;
    r.completion = completion;
    if ttft_ms.is_some() {
        r.ttft_ms = ttft_ms;
    }
    if total_ms > 0 {
        r.total_ms = total_ms;
    }
}

/// 记首字时刻（只记第一次）。
pub fn first_byte(id: u64) {
    if id == 0 {
        return;
    }
    let now = now_ms();
    let mut st = lock();
    if let Some(a) = st.active.iter_mut().find(|a| a.id == id) {
        if a.first_byte_ms.is_none() {
            a.first_byte_ms = Some(now);
        }
    }
}

/// 累加「已收上游字节」（流式每批一次）。
///
/// ⚠️ 这是**原始流长度**（含 SSE 帧与 JSON 结构），不等于 token；界面上按 KB 显示。
pub fn note_output(id: u64, bytes: usize) {
    if id == 0 || bytes == 0 {
        return;
    }
    let mut st = lock();
    if let Some(a) = st.active.iter_mut().find(|a| a.id == id) {
        a.got_bytes = a.got_bytes.saturating_add(bytes as u64);
    }
}

/// 收尾：从活跃里摘掉、计入秒桶 / 分钟桶，并写进「最近请求」表。**幂等**。
///
/// `upstream_label` / `total_ms` / `err` 只喂最近表：条目上没有失败原因，而总耗时以
/// `Trace` 记的为准（条目的开始时刻比 `Trace::new` 晚几微秒，两边各算各的会对不上账）。
#[allow(clippy::too_many_arguments)]
pub fn finish(
    id: u64,
    ok: bool,
    prompt: Option<i64>,
    completion: Option<i64>,
    ttft_ms: Option<i64>,
    queued: bool,
    upstream_label: &str,
    total_ms: i64,
    err: &str,
) {
    if id == 0 {
        return;
    }
    let now = now_ms();
    let sec = now / 1000;
    let min = sec / 60;
    // 原始值先留给最近表（None = 上游没给，不许冒充 0）；桶里才归零参与聚合。
    let raw_prompt = prompt;
    let raw_completion = completion;
    let prompt = prompt.unwrap_or(0).max(0);
    let completion = completion.unwrap_or(0).max(0);

    let mut st = lock();
    let Some(pos) = st.active.iter().position(|a| a.id == id) else {
        // 活跃表里没有这条 = `abandon` 已经抢先收过尾了。
        //
        // ⚠️ 这不是罕见路径，而是**流式的常态时序**（2026-12-04 用户实测：面板里
        // 成功请求一条都看不到）：客户端（Trae）收完最后一帧立刻断开 → hyper 丢弃
        // `RxStream` → `abandon` 先跑，往最近表写了一条「中断」；泵任务随后的
        // `trace.finish(true, …)` 在这里找不到条目就直接 return —— 成功结果永远
        // 进不了最近表与统计桶，但 jsonl 落盘（在 `Trace::finish` 里）不受影响，
        // 于是出现「面板全是中断、文件里全是成功」的劈叉。
        //
        // 修法：把最近表尾部那条**同 id 的「中断」行就地改写成真实结果**——
        // token、成败、耗时此刻都是权威值。桶计数保持「中断」格不动（它已经
        // 表达过「这条连接曾被丢弃」，数值统计以改写后的最近行为准）。
        amend_aborted_recent(&mut st, id, ok, raw_prompt, raw_completion, ttft_ms, total_ms, err);
        return;
    };
    let a = st.active.remove(pos);
    // Key 显示名在压行时就地解析（缓存 5 秒），压完 `a` 已经移走拿不到 key_id
    let key_disp = a
        .key_id
        .as_deref()
        .map(|k| key_name(&mut st, k))
        .unwrap_or_default();
    push_recent(
        &mut st,
        Recent {
            id,
            ts_ms: now,
            model: a.model.clone(),
            scope: a.scope.clone(),
            key: key_disp,
            client: a.client.clone(),
            question: a.question.clone(),
            upstream: upstream_display(upstream_label, &a.upstream_label, &a.upstream),
            ok,
            aborted: false,
            error: err.to_string(),
            ttft_ms,
            total_ms,
            prompt: raw_prompt,
            completion: raw_completion,
        },
    );
    let key_id = a.key_id.clone();

    let add = |b: &mut Bucket, slot: i64| {
        let s = b.at(slot);
        s.requests += 1;
        if ok {
            s.ok += 1;
        } else {
            s.failed += 1;
        }
        if queued {
            s.queued += 1;
        }
        s.prompt += prompt;
        s.completion += completion;
        if let Some(t) = ttft_ms {
            s.ttft_sum += t;
            s.ttft_n += 1;
        }
        if let Some(k) = &key_id {
            let m = s.keys.get_or_insert_with(HashMap::new);
            let ks = m.entry(k.clone()).or_default();
            ks.requests += 1;
            ks.prompt += prompt;
            ks.completion += completion;
            if !ok {
                ks.failed += 1;
            }
        }
    };
    let slot_s = bslot(sec, SEC_BUCKETS);
    add(&mut st.sec[slot_s], sec);
    let slot_m = bslot(min, MIN_BUCKETS);
    add(&mut st.min[slot_m], min);
}

/// 没走 `finish` 就丢掉的请求（提前 return / 客户端停止 / panic）：从活跃里摘掉，
/// **不计入请求数与失败率**，但会在秒桶 / 分钟桶里记一次「中断」，
/// 并在「最近请求」表里留一行（aborted）—— 用户看到自己的请求出现在表里才知道
/// 「监控看见了它，是被停掉的，所以没有 token」。
///
/// 为什么不计入统计：这条请求没有结果也没有用量，计进去会把「失败率」和「tok/s」都污染。
/// 为什么还要记 `aborted`：用户点了「停止」之后如果面板一片 0，看起来就像统计坏了
/// （2026-11-04 用户实测）。这一格让面板能说清「请求被中断过，所以没有 token」。
pub fn abandon(id: u64) {
    if id == 0 {
        return;
    }
    let now = now_ms();
    let sec = now / 1000;
    let min = sec / 60;
    let mut st = lock();
    let Some(pos) = st.active.iter().position(|a| a.id == id) else {
        // 已经 `finish` 过（或被清扫掉）：不重复记。
        return;
    };
    let a = st.active.remove(pos);
    // Key 显示名在压行时就地解析（同 `finish` 的口径；中断行也带上）
    let key_disp = a
        .key_id
        .as_deref()
        .map(|k| key_name(&mut st, k))
        .unwrap_or_default();
    // token / 失败原因都没有：留 None / 空，不编。
    push_recent(
        &mut st,
        Recent {
            id,
            ts_ms: now,
            model: a.model.clone(),
            scope: a.scope.clone(),
            key: key_disp,
            client: a.client.clone(),
            question: a.question.clone(),
            upstream: upstream_display("", &a.upstream_label, &a.upstream),
            ok: false,
            aborted: true,
            error: String::new(),
            ttft_ms: a.first_byte_ms.map(|t| (t - a.started_ms).max(0)),
            total_ms: (now - a.started_ms).max(0),
            prompt: None,
            completion: None,
        },
    );
    let slot_s = bslot(sec, SEC_BUCKETS);
    st.sec[slot_s].at(sec).aborted += 1;
    let slot_m = bslot(min, MIN_BUCKETS);
    st.min[slot_m].at(min).aborted += 1;
}

/// 活跃条目的生命周期守卫：`Drop` 时兜底摘除。
pub struct ActiveGuard(pub u64);

impl ActiveGuard {
    /// 把寿命**移交出去**（之后本守卫销毁时不再摘除）。
    ///
    /// 只有一个场景需要：请求已经把响应体交给 hyper 继续输出（流式）。这时函数返回
    /// 不代表请求结束，摘掉就等于面板提前说「跑完了」。移交后由响应体上的
    /// `RxStream`（Drop）与 `Trace::finish` 各自收口。
    pub fn disarm(&mut self) {
        self.0 = 0;
    }
}

impl Drop for ActiveGuard {
    fn drop(&mut self) {
        abandon(self.0);
    }
}

fn bslot(slot: i64, n: usize) -> usize {
    slot.rem_euclid(n as i64) as usize
}

// ---------------------------------------------------------------------------
// 读取侧
// ---------------------------------------------------------------------------

/// 相邻合并后的一行（2026-12-08 用户要求）：同一问题、同一响应端、同一结果的
/// 连续收尾行折叠成一行 —— 耗时 / token 累加、时间显示「开始–结束」、
/// 响应端变化或中断/失败时从那一刻起另起一行重新累加。
struct MergedRecent {
    first_ts: i64,
    last_ts: i64,
    model: String,
    scope: String,
    key: String,
    client: String,
    question: String,
    upstream: String,
    ok: bool,
    aborted: bool,
    error: String,
    /// 合并的原始请求数。
    count: u32,
    /// 各条 `total_ms` 之和。
    total_ms_sum: i64,
    /// token 之和；全为 `None` 时是 `None`（「上游没给」不冒充 0）。
    prompt_sum: Option<i64>,
    completion_sum: Option<i64>,
}

impl MergedRecent {
    /// 结果分组键：中断 / 成败 / 失败原因任一不同都算不同结果，不合并。
    fn result_key(r: &Recent) -> (bool, bool, String) {
        (r.aborted, r.ok, r.error.clone())
    }

    ///
    /// 2026-12-08 修正：多个会话并发时同一问题的请求会与其它问题的请求**交错**
    /// 收尾，「只看上一行」的相邻合并会把同一问题拆成多行。改为**按问题索引**：
    /// `open` 维护「问题 → 当前行」的映射，同一问题只要响应端+结果没变就一直
    /// 累加到那一行，不受交错影响；结果变了或换了响应端，就关闭旧行另起新行。
    fn push_row(open: &mut HashMap<String, usize>, rows: &mut Vec<MergedRecent>, r: &Recent) {
        // 问题为空（没取到输入）不合并，一行就是一行。
        let qkey = if r.question.is_empty() {
            format!("\0id{}", r.id)
        } else {
            r.question.clone()
        };
        let rk = Self::result_key(r);
        if let Some(&idx) = open.get(&qkey) {
            let m = &mut rows[idx];
            if m.upstream == r.upstream && m.aborted == rk.0 && m.ok == rk.1 && m.error == rk.2 {
                m.last_ts = r.ts_ms;
                m.count += 1;
                m.total_ms_sum += r.total_ms;
                m.prompt_sum = match (m.prompt_sum, r.prompt) {
                    (None, None) => None,
                    (Some(a), None) => Some(a),
                    (None, Some(b)) => Some(b),
                    (Some(a), Some(b)) => Some(a + b),
                };
                m.completion_sum = match (m.completion_sum, r.completion) {
                    (None, None) => None,
                    (Some(a), None) => Some(a),
                    (None, Some(b)) => Some(b),
                    (Some(a), Some(b)) => Some(a + b),
                };
                return;
            }
        }
        rows.push(MergedRecent {
            first_ts: r.ts_ms,
            last_ts: r.ts_ms,
            model: r.model.clone(),
            scope: r.scope.clone(),
            key: r.key.clone(),
            client: r.client.clone(),
            question: r.question.clone(),
            upstream: r.upstream.clone(),
            ok: r.ok,
            aborted: r.aborted,
            error: r.error.clone(),
            count: 1,
            total_ms_sum: r.total_ms,
            prompt_sum: r.prompt,
            completion_sum: r.completion,
        });
        open.insert(qkey, rows.len() - 1);
    }
}

/// 给界面用的快照。`window_secs` 支持 60 / 300 / 3600（其它值就近取）。
pub fn snapshot(window_secs: u64) -> Value {
    let now = now_ms();
    let now_sec = now / 1000;
    let win = window_secs.clamp(10, 3600);

    let mut st = lock();
    // ⓪ 清扫卡死的条目：万一某条请求既没 `finish` 也没 `abandon`（提前 return、panic），
    //    它会永远挂在「正在跑」里。20 分钟远超任何正常流（Trae 的读超时上限是 15 分钟），
    //    过期的直接摘掉 —— 监控数据宁可不完整，也不能显示假的「正在跑」。
    //    被清扫的也不进「最近请求」表：它没有任何结果，写了也是编的。
    st.active
        .retain(|a| now - a.started_ms < STALE_ACTIVE_MS);

    // ① 聚合窗口
    let (tot, series, per_key) = if win <= SEC_BUCKETS as u64 {
        let n = win as usize;
        let mut tot = Slice::default();
        let mut per_key: HashMap<String, (i64, i64, u32)> = HashMap::new();
        let mut series = Vec::with_capacity(n);
        for back in (0..n).rev() {
            let slot = now_sec - back as i64;
            let b = &mut st.sec[bslot(slot, SEC_BUCKETS)];
            let s = if b.slot == slot { b.data.clone() } else { Slice::default() };
            merge(&mut tot, &s);
            merge_keys(&mut per_key, &s);
            series.push(Point::of(slot, &s));
        }
        (tot, series, per_key)
    } else {
        let mins = (win / 60).max(1) as usize;
        let now_min = now_sec / 60;
        let mut tot = Slice::default();
        let mut per_key: HashMap<String, (i64, i64, u32)> = HashMap::new();
        let mut series = Vec::with_capacity(mins);
        for back in (0..mins).rev() {
            let slot = now_min - back as i64;
            let b = &mut st.min[bslot(slot, MIN_BUCKETS)];
            let s = if b.slot == slot { b.data.clone() } else { Slice::default() };
            merge(&mut tot, &s);
            merge_keys(&mut per_key, &s);
            series.push(Point::of(slot * 60, &s));
        }
        (tot, series, per_key)
    };

    // ② 先把所有要显示的 Key 名字解析出来（`key_name` 需要可变借，不能夹在借用 active 的时候调）
    let mut names: HashMap<String, String> = HashMap::new();
    let mut need: Vec<String> = per_key.keys().cloned().collect();
    need.extend(st.active.iter().filter_map(|a| a.key_id.clone()));
    need.sort();
    need.dedup();
    for k in need {
        let n = key_name(&mut st, &k);
        names.insert(k, n);
    }
    let active_count_of = |k: &str| st.active.iter().filter(|a| a.key_id.as_deref() == Some(k)).count();

    // ③ 活跃列表
    let active: Vec<Value> = st
        .active
        .iter()
        .map(|a| {
            let elapsed = (now - a.started_ms).max(0);
            let ttft = a.first_byte_ms.map(|t| (t - a.started_ms).max(0));
            json!({
                "model": a.model,
                "scope": a.scope,
                // 下游客户端名（UA + 特征头识别；识别不出时是 UA 首个 token，入口处已填）
                "client": if a.client.is_empty() { Value::Null } else { json!(a.client) },
                "question": if a.question.is_empty() { Value::Null } else { json!(a.question) },
                // 上游显示串（产品 · 显示名，没有显示名回退池 key），统一走
                // `upstream_display`，与「最近请求」表保持同一口径
                "upstream": upstream_display("", &a.upstream_label, &a.upstream),
                "key": a.key_id.as_deref().and_then(|k| names.get(k).cloned()).unwrap_or_default(),
                "elapsedMs": elapsed,
                "ttftMs": ttft,
                // 已经吐过首字 = 进入输出阶段
                "phase": if a.first_byte_ms.is_some() { "streaming" } else { "waiting" },
                "gotBytes": a.got_bytes,
            })
        })
        .collect();

    // ④ 按 Key（窗口内的增量）
    let mut keys: Vec<Value> = per_key
        .iter()
        .map(|(k, (p, c, req))| {
            json!({
                "key": names.get(k).cloned().unwrap_or_else(|| k.clone()),
                "keyId": k,
                "promptTokens": p,
                "completionTokens": c,
                "requests": req,
                "active": active_count_of(k),
            })
        })
        .collect();
    keys.sort_by_key(|v| -(v["promptTokens"].as_i64().unwrap_or(0) + v["completionTokens"].as_i64().unwrap_or(0)));

    // ⑤ 最近请求合并（2026-12-08 用户要求）：同一问题（question）+ 同一响应端
    //   （upstream）+ 同一结果的**相邻**行合并成一行 —— 时间显示「开始–结束」，
    //   耗时 / 输入 / 输出累加，新增「请求数」列；响应端变化或中断/失败时
    //   从那一刻起另起一行。合并放在快照输出层：底层环形缓冲仍是一条一行，
    //   amend 改写、容量清理都不受影响。`st.recent` 尾部最新、头部最老，
    //   按时间从老到新扫出相邻行，最后整体反转成「最新在上」。
    let mut merged_rows: Vec<MergedRecent> = Vec::new();
    // 「问题 → 当前行索引」：并发会话交错收尾时同一问题仍累加到同一行（见 push_row）。
    let mut open: HashMap<String, usize> = HashMap::new();
    for r in st.recent.iter() {
        MergedRecent::push_row(&mut open, &mut merged_rows, r);
    }
    merged_rows.reverse();

    // ④ KPI
    let secs = win as f64;
    let kpi = json!({
        "windowSecs": win,
        "requests": tot.requests,
        "rpm": if secs > 0.0 { (tot.requests as f64) * 60.0 / secs } else { 0.0 },
        "inTokPerSec": if secs > 0.0 { tot.prompt as f64 / secs } else { 0.0 },
        "outTokPerSec": if secs > 0.0 { tot.completion as f64 / secs } else { 0.0 },
        "failed": tot.failed,
        "aborted": tot.aborted,
        "queued": tot.queued,
        "active": st.active.len(),
        // 首字中位数：这里给均值（桶里只存了和与个数，中位数要另存数组）
        "ttftAvgMs": if tot.ttft_n > 0 { tot.ttft_sum / tot.ttft_n as i64 } else { 0 },
        "ttftSamples": tot.ttft_n,
    });

    json!({
        "kpi": kpi,
        "series": series.iter().map(|p| json!({
            "t": p.t,
            "inTok": p.prompt,
            "outTok": p.completion,
            "requests": p.requests,
            "failed": p.failed,
        })).collect::<Vec<_>>(),
        "active": active,
        // 最近收尾的请求明细（最新在上，内存里最多 30 条）：见上面 ⑤ 的合并说明。
        "recent": merged_rows
            .iter()
            .map(|m| {
                json!({
                    "ts": m.first_ts,
                    "endTs": m.last_ts,
                    "model": m.model,
                    "scope": m.scope,
                    "key": if m.key.is_empty() { Value::Null } else { json!(m.key) },
                    "client": if m.client.is_empty() { Value::Null } else { json!(m.client) },
                    "question": if m.question.is_empty() { Value::Null } else { json!(m.question) },
                    "upstream": m.upstream,
                    "ok": m.ok,
                    "aborted": m.aborted,
                    "error": if m.error.is_empty() { Value::Null } else { json!(m.error) },
                    "requests": m.count,
                    "totalMs": m.total_ms_sum,
                    "promptTokens": m.prompt_sum,
                    "completionTokens": m.completion_sum,
                })
            })
            .collect::<Vec<_>>(),
        "keys": keys,
        "alerts": alerts(&kpi, &keys, &tot, win),
        "sampledAt": now,
    })
}

/// 一个折线点。
struct Point {
    t: i64,
    prompt: i64,
    completion: i64,
    requests: u32,
    failed: u32,
}

impl Point {
    fn of(t: i64, s: &Slice) -> Self {
        Self {
            t,
            prompt: s.prompt,
            completion: s.completion,
            requests: s.requests,
            failed: s.failed,
        }
    }
}

fn merge(into: &mut Slice, from: &Slice) {
    into.requests += from.requests;
    into.ok += from.ok;
    into.failed += from.failed;
    into.aborted += from.aborted;
    into.queued += from.queued;
    into.prompt += from.prompt;
    into.completion += from.completion;
    into.ttft_sum += from.ttft_sum;
    into.ttft_n += from.ttft_n;
}

fn merge_keys(into: &mut HashMap<String, (i64, i64, u32)>, from: &Slice) {
    if let Some(m) = &from.keys {
        for (k, s) in m {
            let e = into.entry(k.clone()).or_insert((0, 0, 0));
            e.0 += s.prompt;
            e.1 += s.completion;
            e.2 += s.requests;
        }
    }
}

/// Key 名字：先查缓存（5 秒），过期再读一次 keys 台账。
fn key_name(st: &mut State, key_id: &str) -> String {
    let now = now_ms();
    if let Some((name, at)) = st.names.get(key_id) {
        if now - at < 5_000 {
            return name.clone();
        }
    }
    let resolved = crate::modules::gateway_keys::list()
        .ok()
        .and_then(|v| {
            v.as_array()
                .and_then(|arr| {
                    arr.iter()
                        .find(|k| k.get("id").and_then(Value::as_str) == Some(key_id))
                        .and_then(|k| k.get("name").and_then(Value::as_str))
                        .map(str::to_string)
                })
                // `list()` 可能返回 `{ keys: [...] }`
                .or_else(|| {
                    v.get("keys")
                        .and_then(Value::as_array)
                        .and_then(|arr| {
                            arr.iter()
                                .find(|k| k.get("id").and_then(Value::as_str) == Some(key_id))
                                .and_then(|k| k.get("name").and_then(Value::as_str))
                                .map(str::to_string)
                        })
                })
        })
        .unwrap_or_else(|| {
            // 名字查不到就显示 id 前 8 位，至少还能对上号
            key_id.chars().take(8).collect()
        });
    st.names.insert(key_id.to_string(), (resolved.clone(), now));
    resolved
}

// ---------------------------------------------------------------------------
// P2：阈值告警
// ---------------------------------------------------------------------------

/// 单 Key 在窗口内的 token 速率超过这个值就提示（tok/min）。
const KEY_FAST_TOK_PER_MIN: f64 = 300_000.0;
/// 窗口内请求数达到这个量级才判断失败率（样本太少不下结论）。
const FAIL_MIN_REQUESTS: u32 = 5;
/// 失败率告警阈值。
const FAIL_RATE: f64 = 0.2;
/// 并发活跃超过这个数提醒（一般意味着客户端在并发跑多个会话）。
const ACTIVE_HIGH: usize = 8;

fn alerts(kpi: &Value, keys: &[Value], tot: &Slice, win: u64) -> Vec<Value> {
    let mut out = Vec::new();
    let requests = tot.requests;

    if requests >= FAIL_MIN_REQUESTS {
        let rate = tot.failed as f64 / requests as f64;
        if rate >= FAIL_RATE {
            out.push(json!({
                "level": "error",
                "kind": "fail_rate",
                "text": format!(
                    "失败率 {:.0}%（{} / {} 次请求）",
                    rate * 100.0,
                    tot.failed,
                    requests
                ),
                "hint": "看下方「最近错误」或在网关日志里查具体错误码",
            }));
        }
    }

    if tot.queued > 0 {
        out.push(json!({
            "level": "warn",
            "kind": "queued",
            "text": format!("窗口内有 {} 次撞上上游排队", tot.queued),
            "hint": "上游资源受限，不是本机问题；排队不计费",
        }));
    }

    let secs = win as f64;
    if secs > 0.0 {
        for k in keys {
            let tok = k["promptTokens"].as_i64().unwrap_or(0) + k["completionTokens"].as_i64().unwrap_or(0);
            let per_min = tok as f64 * 60.0 / secs;
            if per_min >= KEY_FAST_TOK_PER_MIN {
                out.push(json!({
                    "level": "warn",
                    "kind": "key_fast",
                    "text": format!(
                        "Key「{}」约 {:.0}k tok/min",
                        k["key"].as_str().unwrap_or("?"),
                        per_min / 1000.0
                    ),
                    "hint": "确认是不是某个客户端在刷；长上下文每轮都会重发全量历史",
                }));
            }
        }
    }

    let active = kpi["active"].as_u64().unwrap_or(0) as usize;
    if active >= ACTIVE_HIGH {
        out.push(json!({
            "level": "info",
            "kind": "active_high",
            "text": format!("当前 {active} 条请求在并发"),
            "hint": "并发高时上游更容易排队，首字延迟会变长",
        }));
    }

    out
}

/// 单测用的**全局串行锁**：实时监控是进程级全局状态，多个测试模块都会碰它，
/// 不串行就会互相把对方的计数搅进来（`before/after` 增量断言直接失真）。
#[cfg(test)]
pub(crate) fn test_lock() -> std::sync::MutexGuard<'static, ()> {
    static L: OnceLock<Mutex<()>> = OnceLock::new();
    L.get_or_init(|| Mutex::new(()))
        .lock()
        .unwrap_or_else(|e| e.into_inner())
}

/// 单测用：把某条活跃条目的开始时刻往前挪（验证过期清扫）。
#[cfg(test)]
pub fn debug_age(id: u64, ms: i64) {
    let mut st = lock();
    if let Some(a) = st.active.iter_mut().find(|a| a.id == id) {
        a.started_ms -= ms;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 这些用例共享进程级全局状态，必须串行跑（见 `super::test_lock`）。
    fn tlock() -> std::sync::MutexGuard<'static, ()> {
        super::test_lock()
    }

    fn sum(field: &str) -> i64 {
        snapshot(60)["series"]
            .as_array()
            .unwrap()
            .iter()
            .map(|p| p[field].as_i64().unwrap_or(0))
            .sum()
    }

    fn alert_kinds() -> Vec<String> {
        snapshot(60)["alerts"]
            .as_array()
            .unwrap()
            .iter()
            .map(|a| a["kind"].as_str().unwrap_or("").to_string())
            .collect()
    }

    /// 一条完整流程：登记 → 首字 → 输出 → 收尾，快照必须能读到（用增量断言，避免被别的用例污染）。
    #[test]
    fn finish_lands_in_window() {
        let _g = tlock();
        let b0 = snapshot(60);
        let before_req = b0["kpi"]["requests"].as_u64().unwrap();
        let before_failed = b0["kpi"]["failed"].as_u64().unwrap();
        let before_active = b0["kpi"]["active"].as_u64().unwrap();
        let before_in = sum("inTok");

        let id = start("m1", "trae-cn", Some("k1"));
        first_byte(id);
        note_output(id, 1024);
        finish(id, true, Some(100), Some(10), Some(300), false, "", 1200, "");

        let s = snapshot(60);
        assert_eq!(s["kpi"]["requests"].as_u64().unwrap() - before_req, 1);
        assert_eq!(
            s["kpi"]["failed"].as_u64().unwrap(),
            before_failed,
            "这条是成功的，不该增加失败数"
        );
        assert_eq!(
            s["kpi"]["active"].as_u64().unwrap(),
            before_active,
            "收尾后活跃应当回到原值"
        );
        assert_eq!(s["series"].as_array().unwrap().len(), 60);
        assert_eq!(sum("inTok") - before_in, 100);
    }

    /// 幂等：同一条 `finish` 两次只算一次（换号重试 / 守卫兜底后重复调用）。
    #[test]
    fn finish_is_idempotent() {
        let _g = tlock();
        let before = snapshot(60)["kpi"]["requests"].as_u64().unwrap();
        let id = start("m2", "wb", None);
        finish(id, true, Some(1), Some(1), None, false, "", 800, "");
        finish(id, true, Some(1), Some(1), None, false, "", 800, "");
        assert_eq!(
            snapshot(60)["kpi"]["requests"].as_u64().unwrap() - before,
            1,
            "第二次 finish 不该再计一次"
        );
    }

    /// 守卫兜底：没走 finish 的请求必须从活跃里消失（否则「正在跑」只增不减）。
    #[test]
    fn guard_prevents_active_leak() {
        let _g = tlock();
        let before = snapshot(60)["kpi"]["active"].as_u64().unwrap();
        {
            let id = start("m3", "qoder", None);
            let _g2 = ActiveGuard(id);
            assert!(snapshot(60)["kpi"]["active"].as_u64().unwrap() >= before + 1);
        }
        assert_eq!(snapshot(60)["kpi"]["active"].as_u64().unwrap(), before);
    }

    /// 移交后的守卫**不许**再摘条目：流式请求把 body 交给 hyper 后，函数返回不代表跑完
    /// （2026-11-04：这条不成立时，流式一开始就回「0 条正在跑」）。
    #[test]
    fn disarmed_guard_hands_over_lifetime() {
        let _g = tlock();
        let before = snapshot(60)["kpi"]["active"].as_u64().unwrap();
        let id = start("m9", "trae-cn", None);
        {
            let mut g = ActiveGuard(id);
            g.disarm();
        }
        assert_eq!(
            snapshot(60)["kpi"]["active"].as_u64().unwrap(),
            before + 1,
            "移交后条目应当还在跑"
        );
        abandon(id);
        assert_eq!(snapshot(60)["kpi"]["active"].as_u64().unwrap(), before);
    }

    /// 活跃条目里能看到「等首字 / 输出中」两档，以及已收字节。
    #[test]
    fn active_entry_reports_phase_and_bytes() {
        let _g = tlock();
        let id = start("m4", "trae-cn", None);
        let find = || {
            snapshot(60)["active"]
                .as_array()
                .unwrap()
                .iter()
                .find(|a| a["model"] == json!("m4"))
                .cloned()
        };
        let row = find().expect("应当出现在活跃列表里");
        assert_eq!(row["phase"], json!("waiting"));
        assert_eq!(row["gotBytes"], json!(0));

        first_byte(id);
        note_output(id, 2048);
        let row = find().unwrap();
        assert_eq!(row["phase"], json!("streaming"));
        assert_eq!(row["gotBytes"], json!(2048));
        abandon(id);
    }

    /// 失败率要高到一定程度才报（一条失败不刷红）。
    #[test]
    fn fail_rate_alert_needs_a_sample() {
        let _g = tlock();
        let before = snapshot(60)["kpi"]["requests"].as_u64().unwrap();
        let id = start("m5", "trae-cn", None);
        finish(id, false, None, None, None, false, "", 500, "boom");
        // 窗口内样本不足（< 5 条）时不该有失败率告警
        if snapshot(60)["kpi"]["requests"].as_u64().unwrap() - before < 5 {
            assert!(!alert_kinds().contains(&"fail_rate".to_string()));
        }

        for _ in 0..5 {
            let id = start("m5", "trae-cn", None);
            finish(id, false, None, None, None, false, "", 500, "boom");
        }
        assert!(
            alert_kinds().contains(&"fail_rate".to_string()),
            "{:?}",
            alert_kinds()
        );
    }

    /// 排队单独一档：它不是失败，别混进失败率。
    #[test]
    fn queued_is_its_own_alert() {
        let _g = tlock();
        let id = start("m6", "trae-cn", None);
        finish(id, true, Some(1), Some(1), None, true, "", 900, "");
        let kinds = alert_kinds();
        assert!(kinds.contains(&"queued".to_string()), "{kinds:?}");
    }

    /// 中断单独一格：**不算一次请求**，否则窗口里的「失败率」会被用户点停止的动作污染。
    #[test]
    fn abandon_counts_as_aborted_not_request() {
        let _g = tlock();
        let b = snapshot(60);
        let before_abort = b["kpi"]["aborted"].as_u64().unwrap();
        let before_req = b["kpi"]["requests"].as_u64().unwrap();
        let id = start("m10", "trae-cn", None);
        abandon(id);
        let s = snapshot(60);
        assert_eq!(s["kpi"]["aborted"].as_u64().unwrap(), before_abort + 1);
        assert_eq!(
            s["kpi"]["requests"].as_u64().unwrap(),
            before_req,
            "中断不该被算成一次完成的请求"
        );
    }

    /// `finish` 之后再 `abandon`（守卫兜底必调）不能重复记中断。
    #[test]
    fn abandon_after_finish_is_not_double_counted() {
        let _g = tlock();
        let before = snapshot(60)["kpi"]["aborted"].as_u64().unwrap();
        let id = start("m11", "trae-cn", None);
        finish(id, true, Some(1), Some(1), None, false, "", 800, "");
        abandon(id);
        assert_eq!(snapshot(60)["kpi"]["aborted"].as_u64().unwrap(), before);
    }

    /// 卡死的条目（没走 finish/abandon）必须被 20 分钟清扫掉，不能永远显示「正在跑」。
    #[test]
    fn stale_active_is_swept() {
        let _g = tlock();
        let before = snapshot(60)["kpi"]["active"].as_u64().unwrap();
        let id = start("m8", "trae-cn", None);
        assert_eq!(snapshot(60)["kpi"]["active"].as_u64().unwrap(), before + 1);
        // 挪到 21 分钟前
        debug_age(id, 21 * 60 * 1000);
        assert_eq!(
            snapshot(60)["kpi"]["active"].as_u64().unwrap(),
            before,
            "过期条目应被清扫"
        );
    }

    /// 1 小时窗口走分钟桶，点数应当是 60。
    #[test]
    fn hour_window_uses_minute_buckets() {
        let _g = tlock();
        let s = snapshot(3600);
        assert_eq!(s["kpi"]["windowSecs"], json!(3600));
        assert_eq!(s["series"].as_array().unwrap().len(), 60);
    }

    /// 窗口换算：60 秒窗口里 1 条请求 = 1 req/min，速率按窗口秒数折算。
    #[test]
    fn rates_are_per_window() {
        let _g = tlock();
        let before = snapshot(60)["kpi"]["requests"].as_u64().unwrap() as f64;
        let id = start("m7", "trae-cn", None);
        finish(id, true, Some(600), Some(60), None, false, "", 1500, "");
        let s = snapshot(60);
        let req = s["kpi"]["requests"].as_u64().unwrap() as f64;
        assert!((req - before) >= 1.0);
        // rpm = requests * 60 / 60 = requests
        assert!((s["kpi"]["rpm"].as_f64().unwrap() - req).abs() < 0.001);
    }

    /// 「最近请求」要能看到每个请求最后路由到了哪个上游（2026-12-04 用户需求）。
    #[test]
    fn recent_keeps_finished_row_with_upstream() {
        let _g = tlock();
        let id = start("m-recent-1", "workbuddy-cn", None);
        set_upstream(id, "workbuddy:acc9", "九号");
        finish(
            id,
            true,
            Some(7),
            Some(3),
            Some(120),
            false,
            "九号",
            900,
            "",
        );

        let snap = snapshot(60);
        let arr = snap["recent"].as_array().unwrap();
        let row = arr
            .iter()
            .find(|v| v["model"] == json!("m-recent-1"))
            .expect("最近表里应当有这条");
        // 显示名前带产品前缀（workbuddy 缩写成 wb），同名账号也能分清挂在哪个产品下
        assert_eq!(row["upstream"], json!("wb · 九号"));
        assert_eq!(row["ok"], json!(true));
        assert_eq!(row["aborted"], json!(false));
        assert_eq!(row["promptTokens"], json!(7));
        assert_eq!(row["completionTokens"], json!(3));
        assert_eq!(row["totalMs"], json!(900));
        // 2026-12-08 合并展示：单行 count = 1，ts/endTs 同刻
        assert_eq!(row["requests"], json!(1));
        assert_eq!(row["endTs"], row["ts"]);
        // 桶里只存归零后的值，None 会变 0；最近表必须保住「上游没给」这个事实。
        let id2 = start("m-recent-2", "trae-cn", None);
        finish(id2, true, None, None, None, false, "", 100, "");
        let snap2 = snapshot(60);
        let arr2 = snap2["recent"].as_array().unwrap();
        let row2 = arr2
            .iter()
            .find(|v| v["model"] == json!("m-recent-2"))
            .unwrap();
        assert_eq!(row2["promptTokens"], json!(null));
    }

    /// 中断也留一行（aborted），且没有显示名时上游回退池 key —— 界面上不许空着。
    #[test]
    fn recent_aborted_row_falls_back_to_pool_key() {
        let _g = tlock();
        let id = start("m-recent-3", "qoder", None);
        set_upstream(id, "qoder:acc2", "");
        abandon(id);
        let snap = snapshot(60);
        let arr = snap["recent"].as_array().unwrap();
        let row = arr
            .iter()
            .find(|v| v["model"] == json!("m-recent-3"))
            .expect("中断的也应当出现在最近表");
        assert_eq!(row["aborted"], json!(true));
        assert_eq!(row["ok"], json!(false));
        assert_eq!(row["upstream"], json!("qoder:acc2"), "没有显示名回退池 key");
        assert_eq!(row["promptTokens"], json!(null), "中断没有 token，不许编");
        assert_eq!(row["error"], json!(null));
    }

    /// 环形缓冲按**问题数**淘汰：超过 30 个问题时丢最老问题的整组行；
    /// 同一问题的行数不限（2026-12-08 用户定版：30 个问题，条数不限制）。
    #[test]
    fn recent_is_bounded() {
        let _g = tlock();
        // 35 个不同问题（各 1 行）→ 应被裁到 30 个问题 / 30 行
        for i in 0..(MAX_RECENT_QUESTIONS + 5) {
            let id = start("m-ring", "trae-cn", None);
            set_question(id, &format!("问题{i}"));
            finish(id, true, None, None, None, false, "", 10, "");
        }
        let n = snapshot(60)["recent"].as_array().unwrap().len();
        assert!(
            n <= MAX_RECENT_QUESTIONS,
            "最近表应当按问题数淘汰，实际 {n} 条"
        );
        // 同一问题 40 行（连续换响应端拆行）→ 全部保留，一个都不丢
        for i in 0..40 {
            let id = start("m-ring2", "trae-cn", None);
            set_question(id, "同一个问题换号狂魔");
            set_upstream(id, "workbuddy:acc-x", &format!("号{i}"));
            finish(id, true, None, None, None, false, &format!("号{i}"), 10, "");
        }
        let binding = snapshot(60);
        let arr = binding["recent"].as_array().unwrap();
        let n2 = arr
            .iter()
            .filter(|v| v["model"] == json!("m-ring2"))
            .count();
        assert_eq!(n2, 40, "同一问题的行数不限，40 行都应保留");
    }

    /// 2026-12-08 用户要求：最近请求表按「问题 + 响应端 + 结果」合并展示 ——
    /// 同问题同响应端同结果的行累加（耗时/token/请求数），响应端变化或中断时另起一行。
    /// 多会话并发时请求交错收尾，同一问题也要合到同一行（按问题索引，不看物理相邻）。
    #[test]
    fn recent_merges_same_question_upstream_result() {
        let _g = tlock();
        // 同问题、同响应端、同结果 ×3 → 合并成一行，累计
        for _ in 0..3 {
            let id = start("m-merge", "workbuddy-cn", None);
            set_question(id, "帮我写个爬虫");
            set_upstream(id, "workbuddy:acc-m", "九号");
            finish(
                id,
                true,
                Some(10),
                Some(5),
                None,
                false,
                "九号",
                100,
                "",
            );
        }
        // 响应端变化 → 另起一行
        let id = start("m-merge", "workbuddy-cn", None);
        set_question(id, "帮我写个爬虫");
        set_upstream(id, "workbuddy:acc-m2", "十号");
        finish(id, true, Some(1), Some(1), None, false, "十号", 50, "");
        // 中断 → 另起一行（即使响应端同）
        let id = start("m-merge", "workbuddy-cn", None);
        set_question(id, "帮我写个爬虫");
        set_upstream(id, "workbuddy:acc-m2", "十号");
        abandon(id);

        let snap = snapshot(60);
        let arr = snap["recent"].as_array().unwrap();
        let rows: Vec<&serde_json::Value> = arr
            .iter()
            .filter(|v| v["model"] == json!("m-merge"))
            .collect();
        assert_eq!(rows.len(), 3, "同问题应有 3 行：成功×3合并、换号成功、中断");
        // 最新在上：中断行第一、换号行第二、合并行第三
        assert_eq!(rows[0]["aborted"], json!(true));
        assert_eq!(rows[1]["upstream"], json!("wb · 十号"));
        let merged = rows[2];
        assert_eq!(merged["requests"], json!(3));
        assert_eq!(merged["totalMs"], json!(300));
        assert_eq!(merged["promptTokens"], json!(30));
        assert_eq!(merged["completionTokens"], json!(15));
        assert_eq!(merged["upstream"], json!("wb · 九号"));
    }

    /// 多会话并发：两个问题的请求交错收尾，各自仍应合并成各自的一行，
    /// 不能因为物理不相邻就拆散（2026-12-08 用户反馈）。
    #[test]
    fn recent_merges_interleaved_questions() {
        let _g = tlock();
        for _ in 0..3 {
            let a = start("m-x", "workbuddy-cn", None);
            let b = start("m-x", "workbuddy-cn", None);
            set_question(a, "问题A");
            set_question(b, "问题B");
            set_upstream(a, "workbuddy:acc-a", "甲号");
            set_upstream(b, "workbuddy:acc-b", "乙号");
            // 交错收尾：A、B 各自完整走完一轮，共 3 轮
            finish(a, true, Some(2), Some(1), None, false, "甲号", 10, "");
            finish(b, true, Some(3), Some(1), None, false, "乙号", 20, "");
        }
        let snap = snapshot(60);
        let arr = snap["recent"].as_array().unwrap();
        let a_rows: Vec<&serde_json::Value> = arr
            .iter()
            .filter(|v| v["model"] == json!("m-x") && v["upstream"] == json!("wb · 甲号"))
            .collect();
        let b_rows: Vec<&serde_json::Value> = arr
            .iter()
            .filter(|v| v["model"] == json!("m-x") && v["upstream"] == json!("wb · 乙号"))
            .collect();
        assert_eq!(a_rows.len(), 1, "交错的 A 问题应合并成 1 行");
        assert_eq!(b_rows.len(), 1, "交错的 B 问题应合并成 1 行");
        assert_eq!(a_rows[0]["requests"], json!(3));
        assert_eq!(b_rows[0]["requests"], json!(3));
        assert_eq!(b_rows[0]["promptTokens"], json!(9));
    }

    /// 流式常态时序：客户端收完最后一帧立刻断开，`abandon` 抢在 `finish` 前面跑。
    ///
    /// 修法前：finish 找不到活跃条目直接 return → 成功结果永远进不了最近表，
    /// 面板显示全是「中断」而 jsonl 里全是成功（2026-12-04 用户实测）。
    /// 修法后：中断行被改写回真实结果。
    #[test]
    fn finish_after_abandon_amends_the_aborted_row() {
        let _g = tlock();
        let id = start("m-amend", "workbuddy-cn", None);
        set_upstream(id, "workbuddy:acc-amend", "九号");
        first_byte(id);
        abandon(id);
        // abandon 后最近表里应有一条中断
        let row = snapshot(60)["recent"]
            .as_array()
            .unwrap()
            .iter()
            .find(|v| v["model"] == json!("m-amend"))
            .expect("中断行应存在")
            .clone();
        assert_eq!(row["aborted"], json!(true));

        // 泵任务随后带着真实结果来收尾
        finish(id, true, Some(33932), Some(173), Some(2292), false, "九号", 4463, "");
        let row = snapshot(60)["recent"]
            .as_array()
            .unwrap()
            .iter()
            .find(|v| v["model"] == json!("m-amend"))
            .expect("改写后行应存在")
            .clone();
        assert_eq!(row["aborted"], json!(false), "中断应被改写为正常收尾");
        assert_eq!(row["ok"], json!(true));
        assert_eq!(row["promptTokens"], json!(33932));
        assert_eq!(row["completionTokens"], json!(173));
        assert_eq!(row["upstream"], json!("wb · 九号"));
    }

    /// finish-after-abandon 但最近表里没有对应中断行（被挤出 30 条窗口）：
    /// 安静放弃，不许编造新行。
    #[test]
    fn amend_without_matching_row_is_a_noop() {
        let _g = tlock();
        let before = snapshot(60)["recent"].as_array().unwrap().len();
        let id = start("m-amend-none", "trae-cn", None);
        // 不 abandon、不 finish，直接伪造「条目已不在活跃表」的场景：
        // 用 0 之外的 id 但把它从活跃表里拿掉 —— 走 amend 分支必须找不到行。
        crate::modules::gateway_live::debug_age(id, 21 * 60 * 1000); // 触发清扫
        snapshot(60); // 清扫在快照时执行
        finish(id, true, Some(1), Some(1), None, false, "", 10, "");
        let after = snapshot(60)["recent"].as_array().unwrap().len();
        assert_eq!(after, before, "无匹配行时不应新增任何行");
    }
}
