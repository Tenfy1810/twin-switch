//! 控制台日志的**内存镜像**：`[gateway]` / `[额度]` / `[trae]` 这些行原本只
//! `eprintln!` 到 stderr —— dev 终端能看，打包版用户没有终端，出了问题只能
//! 干瞪眼（2026-12-06 用户要求实时日志窗口）。这里把同样的行存进环形缓冲，
//! 界面「实时日志」面板每秒轮询展示。
//!
//! 用法：把运行时的 `eprintln!` 换成 `crate::logc!(...)`，语法完全一致；
//! stderr 照打（dev 终端不丢），缓冲里多存一份带时间戳的行。
//! ⚠️ 只换**运行时**日志点；测试模块里的 `eprintln!` 不用换（那是探针输出，
//! 不该出现在用户的日志窗口里）。

use std::collections::VecDeque;
use std::fmt;
use std::sync::{Mutex, OnceLock};

/// 缓冲上限：5000 行 —— 一次采样是三家全量、一轮排障动辄几十行，800 行翻两屏
/// 就把开头冲掉了（2026-12-06 用户反馈太少）；5000 行约 1MB 内存，可忽略。
const MAX_LINES: usize = 5000;

struct Buffer {
    next_seq: u64,
    lines: VecDeque<(u64, String)>,
}

fn buf() -> &'static Mutex<Buffer> {
    static B: OnceLock<Mutex<Buffer>> = OnceLock::new();
    B.get_or_init(|| Mutex::new(Buffer { next_seq: 1, lines: VecDeque::new() }))
}

/// `logc!` 的落点：stderr 照打，同时存进环形缓冲（行首加本地时间，秒级）。
pub fn line_fmt(args: fmt::Arguments) {
    eprintln!("{args}");
    let text = format!("{args}");
    let Ok(mut b) = buf().lock() else { return };
    let seq = b.next_seq;
    b.next_seq += 1;
    let ts = chrono::Local::now().format("%H:%M:%S").to_string();
    b.lines.push_back((seq, format!("[{ts}] {text}")));
    while b.lines.len() > MAX_LINES {
        b.lines.pop_front();
    }
}

/// 取 `after_seq` 之后的行与最新序号；首次传 0 拿回缓冲里现有的全部（最多 800 行）。
///
/// 增量协议：前端记下返回的 `next`，下一轮带着它来，只拿新行 —— 一秒一轮、
/// 每轮通常 0～几行，开销可忽略。
pub fn since(after: u64) -> (Vec<String>, u64) {
    let Ok(b) = buf().lock() else { return (Vec::new(), 0) };
    let lines = b
        .lines
        .iter()
        .filter(|(s, _)| *s > after)
        .map(|(_, l)| l.clone())
        .collect();
    (lines, b.next_seq - 1)
}

/// 运行时控制台日志：`logc!("…", x)` 与 `eprintln!` 语法一致，多存一份进内存镜像。
#[macro_export]
macro_rules! logc {
    ($($arg:tt)*) => {
        $crate::modules::console_log::line_fmt(format_args!($($arg)*))
    };
}
