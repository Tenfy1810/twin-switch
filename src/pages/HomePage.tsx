import { useCallback, useEffect, useMemo, useState } from "react";
import { Link } from "react-router-dom";
import { toast } from "sonner";
import {
  AlertTriangle,
  ArrowRight,
  Coins,
  Cpu,
  Eraser,
  HardDrive,
  HardDriveDownload,
  HardDriveUpload,
  KeyRound,
  Loader2,
  MessageSquare,
  RefreshCw,
  Sparkles,
  Trash2,
  Users,
} from "lucide-react";

import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { AutoCheckinCard } from "@/components/auto-checkin-card";
import { CheckinButton } from "@/components/checkin-button";
import { TraeClientSwitcher, type TraeClientOption } from "@/components/trae-client-switcher";
import { creditResourceName } from "@/lib/credit-package-names";
import { cn } from "@/lib/utils";
import { selectableClients } from "@/lib/trae-client-list";
import { refreshOverview, rememberReclaim, useOverviewState } from "@/lib/overview-store";
import * as api from "@/lib/api";
import type { WbCreditsResult } from "@/lib/trae-types";

/**
 * 可回收空间的「保鲜期」：超过这个时间才在后台重扫。
 *
 * 两侧清理扫描都要递归统计 GB 级目录，属于本页最贵的一步；
 * 缓存里有 30 分钟内的结果就直接用，不再拖慢启动。
 */
const RECLAIM_TTL_MS = 30 * 60 * 1000;

/** 字节 → 人类可读；与清理页保持同一口径。 */
function human(bytes: number): string {
  if (!bytes) return "0 B";
  const mb = bytes / 1024 / 1024;
  if (mb < 1) return `${(bytes / 1024).toFixed(0)} KB`;
  if (mb < 1024) return `${mb.toFixed(1)} MB`;
  return `${(mb / 1024).toFixed(2)} GB`;
}

function fmtTime(ms: number | null | undefined): string {
  if (!ms) return "—";
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function fmtDay(ms: number | null | undefined): string {
  if (!ms) return "长期有效";
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(d.getMonth() + 1)}/${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function fmtCredits(v: number | undefined): string {
  if (v == null) return "—";
  return v.toLocaleString("zh-CN", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

/** 「刚刚 / 3 分钟前 / 2 小时前」——用于说明缓存有多旧。 */
function ago(ms: number | null | undefined): string {
  if (!ms) return "—";
  const diff = Date.now() - ms;
  if (diff < 60_000) return "刚刚";
  const min = Math.floor(diff / 60_000);
  if (min < 60) return `${min} 分钟前`;
  const hour = Math.floor(min / 60);
  if (hour < 24) return `${hour} 小时前`;
  return `${Math.floor(hour / 24)} 天前`;
}

/** 状态点：运行中 = 绿，未运行 = 灰。 */
function Dot({ on, label }: { on: boolean; label: string }) {
  return (
    <span className="inline-flex items-center gap-1.5 text-xs">
      <span
        className={cn("size-2 rounded-full", on ? "bg-emerald-500" : "bg-muted-foreground/40")}
        aria-hidden="true"
      />
      <span className={on ? "text-foreground" : "text-muted-foreground"}>{label}</span>
    </span>
  );
}

/**
 * 卡片头部的运行徽标（三卡统一，2026-12-07 用户要求）：
 * 上面「运行中 / 已退出」，运行中时下方再给一行进程数小字。
 */
function RunBadge({ running, processCount }: { running: boolean; processCount?: number | null }) {
  return (
    <div className="flex shrink-0 flex-col items-end gap-0.5">
      <Dot on={running} label={running ? "运行中" : "已退出"} />
      {running && processCount != null ? (
        <span className="text-[10px] leading-3 text-muted-foreground tabular-nums">
          {processCount} 个进程
        </span>
      ) : null}
    </div>
  );
}

function Stat({
  icon,
  label,
  value,
  sub,
  loading,
  to,
}: {
  icon: React.ReactNode;
  label: string;
  value: string;
  sub?: string;
  loading?: boolean;
  /** 传入则整卡可点，跳到对应页面（2026-12-06 用户要求首页卡片支持跳转）。 */
  to?: string;
}) {
  const card = (
    <Card
      className={cn(
        "gap-0 py-0",
        to && "transition-colors hover:bg-foreground/[0.03] hover:shadow-xs",
      )}
    >
      <CardContent className="flex items-start gap-3 px-4 py-3.5">
        <span className="mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-lg bg-foreground/[0.05] text-muted-foreground">
          {icon}
        </span>
        <div className="min-w-0">
          <div className="text-xs text-muted-foreground">{label}</div>
          {loading ? (
            <Skeleton className="mt-1 h-6 w-16" />
          ) : (
            <div className="mt-0.5 truncate text-xl leading-6 font-semibold tabular-nums">
              {value}
            </div>
          )}
          {sub ? <div className="mt-0.5 truncate text-xs text-muted-foreground">{sub}</div> : null}
        </div>
      </CardContent>
    </Card>
  );
  if (!to) return card;
  return (
    <Link
      to={to}
      className="block rounded-xl outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
    >
      {card}
    </Link>
  );
}

/** 一行「标签 — 值」，用于状态卡里的信息罗列。
    ⚠️ 标签固定宽度：Trae / WorkBuddy / Qoder 三张卡都用它，值列起点才对得齐。 */
function Row({
  label,
  children,
  mono,
  title,
}: {
  label: string;
  children: React.ReactNode;
  mono?: boolean;
  /** 值被截断时的完整内容（hover 可见）。 */
  title?: string;
}) {
  return (
    <div className="flex items-baseline justify-between gap-3 py-1 text-sm">
      <span className="w-16 shrink-0 text-xs text-muted-foreground">{label}</span>
      <span
        className={cn("min-w-0 truncate text-right", mono && "font-mono text-xs")}
        title={title}
      >
        {children}
      </span>
    </div>
  );
}

/* ── 客户端卡「槽位」骨架（2026-12-07 用户要求三卡一致）────────────────────
   Trae / WorkBuddy / Qoder 三张卡共用这一个渲染骨架：头部（标题 + 描述 + 运行徽标）、
   状态行槽、积分槽（合计 + 明细行 + 说明）、底部按钮槽。每个客户端只负责往槽里填
   数据——有什么填什么，没有的槽留空，结构由骨架保证一致，不再各自手写。 */
/** 状态行槽的一行。 */
interface ClientCardRow {
  label: string;
  value: React.ReactNode;
  title?: string;
  mono?: boolean;
}
/** 积分明细槽的一行（WB 的积分包 / Qoder 的区域都映射到它）。 */
interface ClientCardCreditLine {
  key: string;
  /** 行首名称（WB：账号名；Qoder：区域名）。 */
  name: string;
  /** 金额右侧的补充说明（WB：资源包名；Qoder 无）。 */
  sub?: string;
  /** 右上角补充（WB：到期时间；Qoder：N 个可用 / 未装客户端）。 */
  right?: React.ReactNode;
  /** 金额（已格式化）。 */
  amount: string;
  /** 进度条百分比（WB 的积分包有；0-100，缺省不画条）。 */
  barPct?: number;
  barDead?: boolean;
}
interface ClientCardProps {
  title: string;
  description: React.ReactNode;
  running: boolean;
  processCount?: number | null;
  /** 数据未载入：正文整块骨架。 */
  loading: boolean;
  /** 装了但拿不到数据的整卡提示（Trae 无客户端时）。 */
  emptyHint?: string;
  /** 正文最上方的附加槽（Trae 的多客户端切换条）。 */
  extra?: React.ReactNode;
  rows: ClientCardRow[];
  credits: {
    total: string;
    totalSub: string;
    /** 积分块右上角动作（查询 / 刷新按钮）。 */
    action: React.ReactNode;
    /** 明细节标题（「近期到期」/「分区域明细」）；lines 为空时不渲染。 */
    sectionTitle: string;
    lines: ClientCardCreditLine[];
    /** 明细下方的补充说明（未查询提示 / 失败提示）。 */
    note?: React.ReactNode;
  };
  buttons: { to: string; label: string; icon?: React.ReactNode }[];
}

function ClientCard({
  title,
  description,
  running,
  processCount,
  loading,
  emptyHint,
  extra,
  rows,
  credits,
  buttons,
}: ClientCardProps) {
  return (
    <Card className="flex flex-col">
      <CardHeader className="pb-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <CardTitle className="flex items-center gap-2 text-base">
              <Cpu className="size-4" />
              {title}
            </CardTitle>
            <CardDescription>{description}</CardDescription>
          </div>
          <RunBadge running={running} processCount={processCount} />
        </div>
      </CardHeader>
      <CardContent className="flex flex-1 flex-col gap-3">
        {loading ? (
          <Skeleton className="h-24 rounded-lg" />
        ) : emptyHint ? (
          <p className="text-sm text-muted-foreground">{emptyHint}</p>
        ) : (
          <>
            {extra}
            {rows.length > 0 ? (
              <div className="divide-y rounded-lg border px-3">
                {rows.map((r) => (
                  <Row key={r.label} label={r.label} title={r.title} mono={r.mono}>
                    {r.value}
                  </Row>
                ))}
              </div>
            ) : null}
            {/* 积分槽：三卡同构 —— 头部「积分 + 动作」、合计行、明细行、说明。 */}
            <div className="rounded-lg border p-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="flex items-center gap-1.5 text-sm font-medium">
                  <Coins className="size-4 text-muted-foreground" />
                  积分
                </span>
                {credits.action}
              </div>
              <div className="mt-1.5 flex flex-wrap items-baseline gap-2">
                <span className="text-lg leading-6 font-semibold tabular-nums">
                  {credits.total}
                </span>
                <span className="text-xs text-muted-foreground">{credits.totalSub}</span>
              </div>
              {credits.lines.length > 0 ? (
                <div className="mt-2.5 space-y-2">
                  <div className="text-[11px] font-medium text-muted-foreground">
                    {credits.sectionTitle}
                  </div>
                  {credits.lines.map((l) => (
                    <div key={l.key}>
                      <div className="truncate text-[11px] text-muted-foreground" title={l.name}>
                        {l.name}
                      </div>
                      <div className="flex items-baseline justify-between gap-2">
                        <span className="min-w-0 truncate text-xs" title={l.sub}>
                          <span className="font-medium tabular-nums">{l.amount}</span>
                          <span className="ml-1 text-muted-foreground">积分</span>
                          {l.sub ? (
                            <span className="ml-1.5 text-muted-foreground">{l.sub}</span>
                          ) : null}
                        </span>
                        <span className="shrink-0 text-xs tabular-nums">{l.right}</span>
                      </div>
                      {l.barPct != null ? (
                        <div className="mt-1 h-1 overflow-hidden rounded-full bg-muted">
                          <div
                            className={cn(
                              "h-full rounded-full",
                              l.barDead ? "bg-destructive/60" : "bg-emerald-500",
                            )}
                            style={{ width: `${l.barPct}%` }}
                          />
                        </div>
                      ) : null}
                    </div>
                  ))}
                </div>
              ) : null}
              {credits.note}
            </div>
          </>
        )}
        <div className="mt-auto flex flex-wrap gap-2 pt-1">
          {buttons.map((b) => (
            <Button key={b.to + b.label} asChild variant="outline" size="sm">
              <Link to={b.to}>
                {b.icon}
                {b.label}
              </Link>
            </Button>
          ))}
        </div>
      </CardContent>
    </Card>
  );
}

export default function HomePage() {
  /**
   * 总览数据来自**进程内共享 store**（App 启动时已经预热过一遍）。
   * 因此这里没有「首次加载」的概念：要么直接拿到缓存，要么拿到实时结果，
   * 页面从一开始就是可操作的，不再整页骨架屏。
   */
  const { overview: ov, reclaim, refreshing, fromCache, generatedAt, error } = useOverviewState();

  /** 手动「查询积分」的结果覆盖（只影响本页积分摘要，不动总览缓存）。 */
  const [creditsOverride, setCreditsOverride] = useState<WbCreditsResult | null>(null);
  const [creditsBusy, setCreditsBusy] = useState(false);
  const [reclaimBusy, setReclaimBusy] = useState(false);
  /** 正在联网查积分的 Trae 客户端 key（一次只查一个客户端，互不影响）。 */
  const [traeCreditBusy, setTraeCreditBusy] = useState<string | null>(null);
  /**
   * 首页正在看哪一个 Trae 客户端。
   *
   * ⚠️ 这里只决定「看哪一块」，不参与任何统计：每个客户端的账号 / 会话 / 积分
   *    都由后端按它自己的 key 算好。默认值必须是列表第一项 —— 后端已按
   *    `client_usage::sort_installed()` 排过序，前端别再写死某个 key。
   */
  const [traeClientKey, setTraeClientKey] = useState<string | null>(null);

  const credits = creditsOverride ?? ov?.credits ?? null;

  /**
   * 可回收空间：两侧清理扫描都要递归统计几 GB 目录，**必须放后台**。
   * 缓存里 30 分钟内的结果直接用，避免每次进首页都重扫。
   */
  const loadReclaim = useCallback(async (force = true) => {
    setReclaimBusy(true);
    try {
      // force=true：这条是**全应用唯一主动重扫的入口**（启动后台扫 + 首页手动刷新）。
      // 清理页那两处只读缓存，所以新鲜数据的责任全在这里。本函数被上面那个
      // RECLAIM_TTL_MS 闸门限流（30 分钟最多一次），不会造成反复重扫。
      const [trae, wb, qoder] = await Promise.allSettled([
        api.traeCleanupScan(force),
        api.traeWbCleanupScan(force),
        api.qoderCleanupScan(),
      ]);
      // 口径必须与清理页头部「合计」一致（2026-12-06 用户反馈首页数字偏小）：
      // 三家都用各自清理页头部的同一个数 —— Trae 用 total_bytes（全部扫描项），
      // WB / Qoder 用 totals.bytes；都不是只算「推荐清理」，
      // 否则 600 MB 的客户端缓存会被漏掉，首页和清理页各说各话。
      const traeBytes = trae.status === "fulfilled" ? (trae.value.total_bytes ?? 0) : 0;
      const wbBytes = wb.status === "fulfilled" ? (wb.value.totals?.bytes ?? 0) : 0;
      const qoderBytes = qoder.status === "fulfilled" ? (qoder.value.totals?.bytes ?? 0) : 0;
      // 立刻更新界面并写回后端缓存，下次启动连这块都是热的
      rememberReclaim(traeBytes, wbBytes, qoderBytes);
    } finally {
      setReclaimBusy(false);
    }
  }, []);

  useEffect(() => {
    // 「启动时后台自动扫一遍」就靠这里：前端记着上次扫的时间（30 分钟内不重复扫，
    // 避免重启一下应用就白跑一次几 GB 的遍历）。清理页自己不再重扫。
    if (reclaim && Date.now() - reclaim.at < RECLAIM_TTL_MS) return;
    // 错开启动那一瞬间：首屏渲染、缓存回读、总览重算都在开局抢磁盘与 CPU，
    // 把这一条最贵的扫描往后压半秒，开局更干净。
    // （扫描本身已经在 Rust 的后台线程池里跑，这里纯粹是让 I/O 别挤在一起。）
    const timer = window.setTimeout(() => void loadReclaim(), 600);
    return () => window.clearTimeout(timer);
    // reclaim?.at 变了说明扫完了，此时不该再触发一次 —— 依赖里只放 reclaim
  }, [reclaim, loadReclaim]);

  /// Qoder 概况：纯本地读（账号库 + sqlite 计数 + 进程名），毫秒级，不需要缓存。
  /// 失败也**不要把界面卡在「加载中」** —— 置成空对象让卡片显示 0 / 未知。
  const loadQoder = useCallback(async () => {
    try {
      setQoderSummary(await api.qoderHomeSummary());
    } catch {
      setQoderSummary({
        accounts: 0,
        credits: null,
        regions: [],
        sessions: {},
        running: false,
        processCount: 0,
      });
    }
  }, []);

  const refreshAll = useCallback(async () => {
    await Promise.allSettled([refreshOverview(), loadReclaim()]);
    void loadQoder();
  }, [loadReclaim, loadQoder]);

  // Qoder 概况：**挂载就取**（之前只挂在刷新按钮上 ⇒ 每次打开首页都「加载中」）。
  useEffect(() => {
    void loadQoder();
  }, [loadQoder]);

  /**
   * 运行态心跳（2026-12-07 用户反馈「识别不了 WorkBuddy 运行态」）。
   *
   * 总览只在启动预热 + 手动刷新时重算——客户端若在应用启动**之后**才打开，
   * 首页的「运行中 / N 个进程」会一直停留在旧快照。挂载期间每 15 秒后台
   * 静默重算一次（`refreshOverview` 有 in-flight 复用，不会重复打 WMI）；
   * 页面在后台/最小化时暂停，切回首页时立刻补一次。
   */
  useEffect(() => {
    if (document.hidden) return;
    const kick = () => {
      if (!document.hidden) void refreshOverview();
    };
    const id = window.setInterval(kick, 15_000);
    document.addEventListener("visibilitychange", kick);
    return () => {
      window.clearInterval(id);
      document.removeEventListener("visibilitychange", kick);
    };
    // 只挂一次：refreshOverview 是 store 上的稳定函数，不在依赖里
  }, []);

  const refreshCredits = useCallback(async () => {
    setCreditsBusy(true);
    try {
      const res = await api.workbuddyCreditsQuery(true);
      setCreditsOverride(res);
      toast.success(`积分已更新 ${res.summary.succeeded}/${res.summary.queried}`, {
        description: `合计剩余 ${fmtCredits(res.summary.totalRemaining)}`,
      });
    } catch (e) {
      toast.error("积分查询失败", { description: e instanceof Error ? e.message : String(e) });
    } finally {
      setCreditsBusy(false);
    }
  }, []);

  const wb = ov?.workbuddy;
  const trae = ov?.trae;
  const reclaimTotal = reclaim?.totalBytes ?? 0;

  /** 首页的 Qoder 概况（账号数 / 积分 / 会话 / 客户端状态）。 */
  const [qoderSummary, setQoderSummary] = useState<{
    accounts: number;
    credits: number | null;
    regions: { region: string; label: string; accounts: number; usable: number; credits: number | null; hasClient: boolean }[];
    sessions: Record<string, number>;
    running: boolean;
    processCount: number;
  } | null>(null);

  // 会话总数含 Qoder（2026-12-06 用户要求）。国际版已下线，只算国内版。
  const qoderSessions = qoderSummary?.sessions?.cn ?? 0;
  const totalSessions = (trae?.sessionTotal ?? 0) + (wb?.sessionCount ?? 0) + qoderSessions;

  /** Qoder 积分块「刷新积分」进行中（对已装客户端的区域逐个调账号页同款命令）。 */
  const [qoderCreditBusy, setQoderCreditBusy] = useState(false);

  /**
   * Qoder 一键刷新积分：与 QoderAccountsPage 的「刷新积分」同一条后端命令
   * （`qoder_accounts_refresh_all`），只刷**装了客户端且有账号**的区域；
   * 完成后走 `refreshOverview()` 让整个总览（含本卡积分块）拿最新缓存。
   */
  const refreshQoderCredits = useCallback(async () => {
    const regions = (qoderSummary?.regions ?? []).filter((r) => r.hasClient && r.accounts > 0);
    if (regions.length === 0) {
      toast.info("Qoder 还没有账号，先到「Qoder 账号管理」添加");
      return;
    }
    setQoderCreditBusy(true);
    try {
      let ok = 0;
      let total = 0;
      const fails: string[] = [];
      for (const r of regions) {
        const res = (await api.qoderAccountsRefreshAll(r.region)) as {
          ok: number;
          total: number;
          failed?: { uid: string; error: string }[];
        };
        ok += res.ok;
        total += res.total;
        for (const f of res.failed ?? []) fails.push(`${f.uid}（${f.error}）`);
      }
      await refreshOverview();
      if (fails.length > 0) {
        toast.warning(
          `${ok}/${total} 个账号查到额度；失败：${fails.slice(0, 2).join("、")}${fails.length > 2 ? " 等" : ""}`,
        );
      } else {
        toast.success(`${ok}/${total} 个账号查到额度`);
      }
    } catch (e) {
      toast.error(`刷新积分失败：${String(e)}`);
    } finally {
      setQoderCreditBusy(false);
    }
  }, [qoderSummary]);

  /** 本机已安装的 Trae 客户端（后端已排序：使用记忆 + 能不能跑起来，`[0]` 就是默认要看的那一个）。 */
  const traeClients = useMemo(() => trae?.clients ?? [], [trae]);

  /**
   * 界面上可见的客户端。**已被摘掉的不在其中** —— 2026-10 官方把 TRAE SOLO 并进 Trae CN
   * 之后本机不再有它自己的程序，它不再作为一个可切换的客户端出现（判据只有
   * `@/lib/trae-client-list` 一处）。
   *
   * ⚠️ 下面「选中项兜底」必须看这个列表，不能看 `traeClients` —— 后者仍含已被摘掉的项，
   *    兜底会兜到它身上，于是选中态指向一个界面上根本没有的客户端。
   */
  const visibleTraeClients = useMemo(() => selectableClients(traeClients), [traeClients]);

  /**
   * 可见客户端里正在运行的数量。
   *
   * ⚠️ 不能用后端下发的 `trae.runningClients`：那是**全部**已安装客户端的数，
   *    国际版被临时开关藏起来之后，卡片里画的是 1 个标签、描述却写 2 个在跑 ——
   *    同一屏两个数字不同源，用户只会以为界面坏了。
   */
  const visibleRunningClients = useMemo(
    () => visibleTraeClients.filter((c) => c.running).length,
    [visibleTraeClients],
  );

  /**
   * 切换条的入参；`top` 只认后端下发的 `topPick`，前端不另算「谁最常用」。
   * 同一个组件也被「Trae 会话记录」用着，这里只做字段翻译。
   */
  const traeClientOptions = useMemo<TraeClientOption[]>(
    () =>
      traeClients.map((c) => ({
        key: c.key,
        label: c.label,
        installed: c.installed,
        hasLogin: c.hasLogin,
        // 合并后的客户端（如 SOLO → Trae CN）要戴「已并入」徽标。
        mergedInto: c.mergedInto,
        runnable: c.runnable,
        top: c.key === trae?.topPick,
      })),
    [traeClients, trae?.topPick],
  );

  /**
   * 选中的客户端。**可见列表**首项兜底 + 已被摘掉/消失时自动落回首项，
   * 因此下拉不会出现「选中态指向一个界面上没有的客户端」。
   */
  const activeTraeClient = useMemo(
    () =>
      visibleTraeClients.find((c) => c.key === traeClientKey) ?? visibleTraeClients[0] ?? null,
    [visibleTraeClients, traeClientKey],
  );

  useEffect(() => {
    if (visibleTraeClients.length === 0) {
      if (traeClientKey !== null) setTraeClientKey(null);
      return;
    }
    if (!visibleTraeClients.some((c) => c.key === traeClientKey)) {
      setTraeClientKey(visibleTraeClients[0].key);
    }
  }, [visibleTraeClients, traeClientKey]);

  /**
   * 查询**单个 Trae 客户端**账号库的积分。
   *
   * 查完直接重算总览 —— 不在这里自己拼一份积分摘要：摘要的唯一出口是后端的
   * `app_overview::trae_client_credits`，在两端各推一遍迟早会对不上。
   * 代价是多跑一次总览（和点「刷新」同一条路径），换来的是首页数字永远同源。
   */
  const refreshTraeCredits = useCallback(async (clientKey: string, label: string) => {
    setTraeCreditBusy(clientKey);
    try {
      const res = await api.traeCreditsQuery(clientKey, true);
      toast.success(`${label}：积分已更新 ${res.summary.succeeded}/${res.summary.queried}`, {
        description: `合计剩余 ${fmtCredits(res.summary.totalRemaining)}`,
      });
      await refreshOverview();
    } catch (e) {
      toast.error("积分查询失败", { description: e instanceof Error ? e.message : String(e) });
    } finally {
      setTraeCreditBusy(null);
    }
  }, []);

  /** 首页只展示「近期到期」的前 3 个包，完整列表在「WorkBuddy 账号管理」页。 */
  const expiring = useMemo(() => {
    return (credits?.accounts ?? [])
      .flatMap((a) =>
        (a.activeResources ?? [])
          .filter((r) => r.expireAt != null)
          .slice(0, 2)
          .map((r) => ({ name: a.account.name, r })),
      )
      .sort((x, y) => (x.r.expireAt ?? 0) - (y.r.expireAt ?? 0))
      .slice(0, 3);
  }, [credits]);

  return (
    <div className="page-shell mx-auto flex min-h-full w-full max-w-6xl flex-col gap-5 px-4 py-6">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="flex flex-wrap items-center gap-2 text-xl font-semibold tracking-tight">
            首页 · 本机概览
            {fromCache ? (
              <Badge variant="secondary" className="gap-1 text-[11px] font-normal">
                <HardDrive className="size-3" />
                缓存 · {ago(generatedAt)}
              </Badge>
            ) : null}
          </h1>
          <p className="mt-1 text-sm text-muted-foreground">
            Trae 与 WorkBuddy 的账号、会话、客户端与可回收空间的汇总。本页全部只读，不会改动任何客户端数据。
            {generatedAt ? <span className="ml-2 text-xs">采集于 {fmtTime(generatedAt)}</span> : null}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {/* 一键签到：Trae + WorkBuddy 的全部账号。签到成功后只刷新概览（含积分），
              不重跑「可回收空间」那趟重扫 —— 那是本页最贵的一步，与签到无关。 */}
          <CheckinButton scope="all" onSuccess={() => void refreshOverview()} />
          <Button variant="outline" onClick={() => void refreshAll()} disabled={refreshing}>
            {refreshing ? <Loader2 className="size-4 animate-spin" /> : <RefreshCw className="size-4" />}
            {refreshing ? "刷新中…" : "刷新"}
          </Button>
        </div>
      </div>

      {error ? (
        <Alert variant={ov ? "default" : "destructive"}>
          <AlertTriangle className="size-4" />
          <AlertTitle>{ov ? "本次刷新失败（下面显示的是上一次的数据）" : "加载失败"}</AlertTitle>
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      ) : null}

      {/* 五个大数字（Trae / WorkBuddy / Qoder / 会话 / 可回收） */}
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-5">
        <Stat
          icon={<Users className="size-4" />}
          label="Trae 账号"
          value={String(trae?.accountTotal ?? 0)}
          sub={`${visibleTraeClients.length} 个客户端已安装`}
          loading={!trae}
          to="/trae-switch"
        />
        <Stat
          icon={<Users className="size-4" />}
          label="WorkBuddy 账号"
          value={String(wb?.accountCount ?? 0)}
          sub={`${wb?.queryableCount ?? 0} 个可查积分`}
          loading={!wb}
          to="/workbuddy-switch"
        />
        <Stat
          icon={<Users className="size-4" />}
          label="Qoder 账号"
          value={String(qoderSummary?.accounts ?? 0)}
          sub={
            qoderSummary
              ? `国内版 ${qoderSummary.regions?.find((r) => r.region === "cn")?.accounts ?? 0} 个`
              : "加载中…"
          }
          loading={!qoderSummary}
          to="/qoder-accounts"
        />
        <Stat
          icon={<MessageSquare className="size-4" />}
          label="会话总数"
          value={totalSessions.toLocaleString("zh-CN")}
          sub={
            trae?.anyDecrypted
              ? `Trae ${trae.sessionTotal} · WB ${wb?.sessionCount ?? "—"} · Qoder ${qoderSessions}`
              : `Trae 未解密 · WB ${wb?.sessionCount ?? "—"} · Qoder ${qoderSessions}`
          }
          loading={!ov}
          to="/sessions"
        />
        <Stat
          icon={<Eraser className="size-4" />}
          label="可回收空间"
          value={reclaim ? human(reclaimTotal) : reclaimBusy ? "统计中…" : "—"}
          sub={
            reclaim
              ? `Trae ${human(reclaim.traeBytes)} · WorkBuddy ${human(reclaim.wbBytes)} · Qoder ${human(
                  reclaim.qoderBytes ?? 0,
                )}${reclaimBusy ? " · 更新中…" : ""}`
              : undefined
          }
          loading={!reclaim && reclaimBusy}
          to="/migrate"
        />
      </div>

      {/* 自动签到：每天首次时把还没签的平台各签一次（已签的不重复触发）。
          放在概览数字下面 —— 它是「今天要不要做点什么」的入口，不适合沉到底部。 */}
      <AutoCheckinCard onRan={() => void refreshOverview()} />

      {/* 双栏状态卡。
          ⚠️ `items-start`：Trae 侧是「每个客户端一块」，客户端多的时候会比 WorkBuddy
          侧高出一大截；默认的 `stretch` 会把矮的那张拉成同高，中间留一块空白。 */}
      <div className="grid items-start gap-4 md:grid-cols-2 lg:grid-cols-3">
        {/* Trae：槽位填充。⚠️ 账号库 / 会话 / 解密库 / 积分全部只算选中的这个客户端，
            数字永远不许合并（每个客户端有独立的 database.db 与账号库）。 */}
        <ClientCard
          title="Trae 客户端"
          description={
            trae
              ? `${visibleRunningClients}/${visibleTraeClients.length} 个客户端在运行 · 每个客户端的账号库与会话库各自独立`
              : "加载中…"
          }
          running={visibleRunningClients > 0}
          processCount={activeTraeClient?.processCount ?? null}
          loading={!trae}
          emptyHint={
            trae && visibleTraeClients.length === 0
              ? "本机没有检测到已安装的 Trae 客户端。"
              : undefined
          }
          extra={
            /* 客户端切换条：只在装了多个 Trae 客户端时显示（2026-12-07 用户反馈）。 */
            traeClientOptions.length > 1 && activeTraeClient ? (
              <TraeClientSwitcher
                clients={traeClientOptions}
                value={activeTraeClient.key}
                onChange={setTraeClientKey}
                disabled={traeCreditBusy !== null}
                label="Trae 客户端（首页）"
              />
            ) : null
          }
          rows={
            activeTraeClient
              ? (() => {
                  const c = activeTraeClient;
                  const d = c.decrypted;
                  const cr = c.credits;
                  return [
                    {
                      label: "运行状态",
                      value: c.running ? `${c.processCount} 个进程` : "已退出",
                    },
                    {
                      label: "登录状态",
                      title: c.loginLabel ?? undefined,
                      value: c.hasLogin ? (
                        <span className="text-emerald-600">
                          已登录{c.loginLabel ? ` · ${c.loginLabel}` : ""}
                        </span>
                      ) : (
                        <span className="text-muted-foreground">未登录</span>
                      ),
                    },
                    {
                      label: "账号库",
                      value: `${c.accounts} 个 · 其中 ${cr.queryable} 个可查积分`,
                    },
                    {
                      label: "会话",
                      value:
                        d.sessionCount != null
                          ? `${d.sessionCount} 个（本客户端库）`
                          : "未解密，读不到会话数",
                    },
                    {
                      label: "解密库",
                      value: d.exists ? (
                        d.current ? (
                          <span className="text-emerald-600">最新（与实时库一致）</span>
                        ) : (
                          <span className="text-amber-600">待刷新</span>
                        )
                      ) : (
                        <span className="text-muted-foreground">不存在，需先解密</span>
                      ),
                    },
                    { label: "客户端路径", mono: true, value: c.exe ?? "未定位到" },
                  ];
                })()
              : []
          }
          credits={
            activeTraeClient
              ? (() => {
                  const c = activeTraeClient;
                  const cr = c.credits;
                  const queried = cr.withData > 0;
                  return {
                    total: queried ? fmtCredits(cr.totalRemaining) : "—",
                    totalSub: queried
                      ? `合计剩余 · ${cr.withData}/${cr.accountCount} 个账号${
                          cr.updatedAt ? ` · ${fmtTime(cr.updatedAt)}` : ""
                        }`
                      : "尚未查询",
                    action: (
                      <Button
                        variant="ghost"
                        size="sm"
                        className="h-7 gap-1 px-2 text-xs"
                        disabled={traeCreditBusy !== null || cr.queryable === 0}
                        title={
                          cr.queryable === 0
                            ? "这个客户端的账号库里没有带网页凭证的账号，查不了积分"
                            : "只查这个客户端账号库里的账号，不影响其它客户端"
                        }
                        onClick={() =>
                          void refreshTraeCredits(c.key, c.label)
                        }
                      >
                        {traeCreditBusy === c.key ? (
                          <Loader2 className="size-3.5 animate-spin" />
                        ) : (
                          <RefreshCw className="size-3.5" />
                        )}
                        查询积分
                      </Button>
                    ),
                    sectionTitle: "",
                    lines: [],
                    note:
                      queried ? undefined : (
                        <p className="mt-1.5 text-xs text-muted-foreground">
                          {cr.accountCount === 0
                            ? "这个客户端还没有账号，先到「Trae 账号管理」添加。"
                            : cr.queryable === 0
                              ? "账号库里只有切换载体账号（没有网页凭证），查不了积分。"
                              : "尚未查询。点「查询积分」拉取这个客户端的账号额度。"}
                        </p>
                      ),
                  };
                })()
              : { total: "—", totalSub: "", action: null, sectionTitle: "", lines: [] }
          }
          buttons={[
            { to: "/trae-records", label: "会话记录", icon: <ArrowRight className="size-3.5" /> },
            { to: "/trae-switch", label: "账号管理" },
          ]}
        />

        {/* WorkBuddy：槽位填充。积分摘要只读缓存；完整积分包见「WorkBuddy 账号管理」。 */}
        <ClientCard
          title="WorkBuddy 客户端"
          description={wb ? `数据根 ~/.workbuddy · 会话库 ${human(wb.dbBytes)}` : "加载中…"}
          running={wb?.running ?? false}
          processCount={wb?.processCount ?? null}
          loading={!wb}
          rows={
            wb
              ? [
                  {
                    label: "登录状态",
                    title: wb.currentLabel ?? undefined,
                    value: wb.loggedIn ? (
                      <span className="text-emerald-600">
                        已登录{wb.currentLabel ? ` · ${wb.currentLabel}` : ""}
                      </span>
                    ) : (
                      <span className="text-muted-foreground">未登录</span>
                    ),
                  },
                  {
                    label: "账号库",
                    value: `${wb.accountCount} 个 · 其中 ${wb.queryableCount} 个可查积分`,
                  },
                  {
                    label: "会话",
                    value: `${wb.sessionCount ?? "—"} 个未删除${
                      wb.deletedSessionCount ? ` · 已删除 ${wb.deletedSessionCount} 个` : ""
                    }`,
                  },
                  { label: "会话正文", value: `${wb.bodyFileCount} 个 jsonl 文件` },
                  {
                    label: "登录态文件",
                    mono: true,
                    value: wb.authFileExists ? human(wb.authFileBytes) : "不存在",
                  },
                  { label: "客户端路径", mono: true, value: wb.exe ?? "未定位到" },
                ]
              : []
          }
          credits={(() => {
            const queried = credits != null && credits.summary.queried > 0;
            return {
              total: queried ? fmtCredits(credits.summary.totalRemaining) : "—",
              totalSub: queried
                ? `合计剩余 · ${credits.summary.succeeded}/${credits.summary.queried} 个账号${
                    credits.updatedAt ? ` · ${fmtTime(credits.updatedAt)}` : ""
                  }${credits.cached ? "（缓存）" : ""}`
                : "尚未查询",
              action: (
                <Button
                  variant="ghost"
                  size="sm"
                  className="h-7 gap-1 px-2 text-xs"
                  onClick={() => void refreshCredits()}
                  disabled={creditsBusy}
                >
                  {creditsBusy ? (
                    <Loader2 className="size-3.5 animate-spin" />
                  ) : (
                    <RefreshCw className="size-3.5" />
                  )}
                  查询积分
                </Button>
              ),
              sectionTitle: "近期到期",
              lines: queried
                ? expiring.map(({ name, r }, i) => ({
                    key: `${name}-${i}`,
                    name,
                    sub: creditResourceName(r),
                    amount: fmtCredits(r.remaining),
                    right: (
                      <span
                        className={
                          r.expired
                            ? "text-destructive"
                            : r.expiringSoon
                              ? "text-amber-600"
                              : "text-muted-foreground"
                        }
                      >
                        {r.expired ? "已过期" : fmtDay(r.expireAt)}
                      </span>
                    ),
                    barPct: r.total > 0 ? Math.max(0, Math.min(100, (r.remaining / r.total) * 100)) : 0,
                    barDead: r.expired,
                  }))
                : [],
              note: (
                <>
                  {!queried ? (
                    /*
                      ⚠️ T42 起积分只查本工具账号库，不再读别的工具。「导入本机登录态」收进来的
                      账号凭据是加密信封（本地解不出明文），所以**本身查不了**；要查就得让它
                      变成明文 —— 途径是启动时自动导入（T43，用户不用点任何按钮），
                      或「扫码添加账号」。
                      ⚠️ 别再写「会由参考工具库代查」「做一次『导入参考工具账号』」：前者那条路
                      已经没有了，后者那个按钮也已经被删了（提示指着不存在的入口 = T42 的坑）。
                    */
                    <p className="mt-1.5 text-xs text-muted-foreground">
                      尚未查询。点「查询积分」拉取（只有明文凭据的账号能查；加密信封账号会在每次启动时自动尝试导入明文，若仍不行请用「扫码添加账号」重新扫码）。
                    </p>
                  ) : null}
                  {credits && credits.errors.length ? (
                    <p className="mt-2 text-xs text-amber-600">
                      {credits.errors.length} 个账号查询失败：
                      {credits.errors.map((e) => e.name).join("、")}
                    </p>
                  ) : null}
                </>
              ),
            };
          })()}
          buttons={[
            {
              to: "/workbuddy-records",
              label: "会话记录",
              icon: <ArrowRight className="size-3.5" />,
            },
            { to: "/workbuddy-switch", label: "账号与积分", icon: <Coins className="size-3.5" /> },
          ]}
        />
        {/* Qoder：槽位填充。积分块与 QoderAccountsPage 同一条刷新命令（2026-12-07）。 */}
        <ClientCard
          title="Qoder 客户端"
          description={
            qoderSummary
              ? `账号 ${qoderSummary.accounts} 个 · 会话 ${qoderSummary.sessions?.cn ?? 0} 个`
              : "加载中…"
          }
          running={qoderSummary?.running ?? false}
          processCount={qoderSummary?.processCount ?? null}
          loading={!qoderSummary}
          rows={
            qoderSummary
              ? [
                  /* 运行状态放卡内首行（与 Trae / WB 卡一致），头部徽标只说「运行中」。 */
                  {
                    label: "运行状态",
                    value: qoderSummary.running
                      ? `${qoderSummary.processCount} 个进程`
                      : "已退出",
                  },
                  ...qoderSummary.regions.map((r) => ({
                    label: r.label,
                    value: `${r.accounts} 个账号 · ${r.usable} 个可用${r.hasClient ? "" : " · 未装客户端"}`,
                  })),
                  {
                    label: "会话",
                    value: `${qoderSummary.sessions?.cn ?? 0} 个`,
                  },
                ]
              : []
          }
          credits={(() => {
            const usableAll = qoderSummary?.regions.reduce((n, r) => n + r.usable, 0) ?? 0;
            const accountsAll = qoderSummary?.regions.reduce((n, r) => n + r.accounts, 0) ?? 0;
            return {
              total:
                qoderSummary?.credits != null ? fmtCredits(qoderSummary.credits) : "—",
              totalSub: qoderSummary ? `合计剩余 · ${usableAll}/${accountsAll} 个账号` : "",
              action: (
                /* 与 QoderAccountsPage 同一条刷新命令。 */
                <Button
                  variant="ghost"
                  size="sm"
                  className="h-7 gap-1 px-2 text-xs"
                  disabled={qoderCreditBusy}
                  title="联网查询账号额度（与账号管理页的「刷新积分」同一命令）"
                  onClick={() => void refreshQoderCredits()}
                >
                  {qoderCreditBusy ? (
                    <Loader2 className="size-3.5 animate-spin" />
                  ) : (
                    <RefreshCw className="size-3.5" />
                  )}
                  刷新积分
                </Button>
              ),
              sectionTitle: "账号明细",
              lines: (qoderSummary?.regions ?? []).map((r) => ({
                key: r.region,
                name: r.label,
                sub: r.hasClient ? undefined : "未装客户端",
                amount: r.credits != null ? fmtCredits(r.credits) : "—",
                right:
                  r.credits != null ? (
                    <span className="text-muted-foreground">{r.usable} 个可用</span>
                  ) : (
                    <span className="text-muted-foreground">暂无数据</span>
                  ),
              })),
            };
          })()}
          buttons={[
            { to: "/qoder-accounts", label: "Qoder 账号管理" },
            { to: "/qoder-sessions", label: "Qoder 会话" },
          ]}
        />

      </div>

      {/* 底部：可回收空间 + 注意事项 + 快捷入口 */}
      <div className="grid gap-4 lg:grid-cols-2">
        <Card>
          <CardHeader className="pb-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <CardTitle className="flex items-center gap-2 text-base">
                  <HardDrive className="size-4" />
                  可回收空间
                </CardTitle>
                <CardDescription>
                  与各清理页「合计」同口径（缓存、备份批次、临时解密快照、回收站等全部扫描项）
                  {reclaim ? ` · 扫描于 ${ago(reclaim.at)}` : ""}
                </CardDescription>
              </div>
              <span className="flex items-center gap-2 text-lg font-semibold tabular-nums">
                {reclaim ? human(reclaimTotal) : reclaimBusy ? "统计中…" : "—"}
                {reclaimBusy ? <Loader2 className="size-4 animate-spin text-muted-foreground" /> : null}
              </span>
            </div>
          </CardHeader>
          <CardContent className="space-y-2">
            <div className="flex items-center justify-between gap-3 rounded-lg border px-3 py-2 text-sm">
              <span className="flex items-center gap-2">
                <Eraser className="size-4 text-muted-foreground" />
                Trae 侧可回收
              </span>
              <span className="flex items-center gap-2">
                <span className="tabular-nums">{reclaim ? human(reclaim.traeBytes) : "…"}</span>
                <Button asChild variant="ghost" size="sm" className="h-7 px-2 text-xs">
                  <Link to="/migrate?tab=cleanup-trae">去清理</Link>
                </Button>
              </span>
            </div>
            <div className="flex items-center justify-between gap-3 rounded-lg border px-3 py-2 text-sm">
              <span className="flex items-center gap-2">
                <Trash2 className="size-4 text-muted-foreground" />
                WorkBuddy 侧可回收
              </span>
              <span className="flex items-center gap-2">
                <span className="tabular-nums">{reclaim ? human(reclaim.wbBytes) : "…"}</span>
                <Button asChild variant="ghost" size="sm" className="h-7 px-2 text-xs">
                  <Link to="/migrate?tab=cleanup-wb">去清理</Link>
                </Button>
              </span>
            </div>
            <div className="flex items-center justify-between gap-3 rounded-lg border px-3 py-2 text-sm">
              <span className="flex items-center gap-2">
                <Trash2 className="size-4 text-muted-foreground" />
                Qoder 侧可回收
              </span>
              <span className="flex items-center gap-2">
                <span className="tabular-nums">{reclaim ? human(reclaim.qoderBytes ?? 0) : "…"}</span>
                <Button asChild variant="ghost" size="sm" className="h-7 px-2 text-xs">
                  <Link to="/migrate?tab=cleanup-qoder">去清理</Link>
                </Button>
              </span>
            </div>
            <p className="text-xs text-muted-foreground">
              清理默认移入本工具回收站（可勾选彻底删除），不会动登录态、网络配置与全局设置。
            </p>
          </CardContent>
        </Card>

        <Card>
          <CardHeader className="pb-3">
            <CardTitle className="flex items-center gap-2 text-base">
              <Sparkles className="size-4" />
              提示与快捷入口
            </CardTitle>
            <CardDescription>
              {ov?.notes?.length ? `${ov.notes.length} 条注意事项` : "一切正常"}
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-3">
            {(ov?.notes ?? []).length ? (
              <ul className="space-y-1.5 text-xs leading-5 text-amber-700">
                {(ov?.notes ?? []).map((n, i) => (
                  <li key={i} className="flex gap-1.5">
                    <KeyRound className="mt-0.5 size-3.5 shrink-0" />
                    <span>{n}</span>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="text-xs text-muted-foreground">
                没有需要提醒的事项。会话、账号与客户端状态都正常。
              </p>
            )}
            {/*
              跨工具迁移：**文案、分组名、图标三样都与侧栏「数据迁移」区域严格一致**。
              ⚠️ 同一个功能在首页叫「导入 / 导出」、在侧栏叫「A → B」，用户就得猜是不是
                 同一件事；这里统一到侧栏那套「谁 → 谁」的说法，页面标题也是这么写的。
            */}
            <div className="space-y-2 pt-1">
              <div className="flex items-center gap-2">
                <span className="text-[11px] font-medium tracking-wide text-muted-foreground/70">
                  数据迁移
                </span>
                <span className="h-px flex-1 bg-border" />
              </div>
              <p className="text-xs leading-5 text-muted-foreground">
                <span className="font-medium text-foreground/80">WorkBuddy → Trae</span> 把 WorkBuddy
                的明文会话转成 Trae 的库结构后加密写入指定账号；
                <span className="font-medium text-foreground/80"> Trae → WorkBuddy</span>{" "}
                把 Trae 的会话导出成本机 WorkBuddy 的明文记录。
              </p>
              <div className="flex flex-wrap gap-2">
                <Button asChild variant="outline" size="sm">
                  <Link to="/migrate?tab=import">
                    <HardDriveDownload className="size-3.5" />
                    WorkBuddy → Trae
                  </Link>
                </Button>
                <Button asChild variant="outline" size="sm">
                  <Link to="/migrate?tab=export">
                    <HardDriveUpload className="size-3.5" />
                    Trae → WorkBuddy
                  </Link>
                </Button>
              </div>
            </div>
          </CardContent>
        </Card>
      </div>
    </div>
  );
}
