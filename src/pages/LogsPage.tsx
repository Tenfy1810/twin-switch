import { useEffect, useRef, useState } from "react";
import { ArrowDownToLine, Trash2 } from "lucide-react";
import { gatewayConsoleLogs, settingsGet } from "@/lib/api";
import { cn } from "@/lib/utils";

/** 后端设置还没读到时的兜底（与设置默认值一致）。 */
const DEFAULT_LINES = 800;

/**
 * 清屏游标（模块级）：「清屏」后记录当时的最新序号，页面切走再切回来也
 * 不会把清屏之前的行重新拉出来 —— 否则清屏只对本页的本地 state 生效，
 * 重新挂载时 `nextRef` 归零又全量拉回历史，用户观感就是「清了又回来」。
 * 应用重启后自然清零（缓冲本身也是内存的）。
 */
let clearedSeq = 0;

/**
 * 实时日志页（侧栏「实时日志」，设置上方）：
 * 每秒增量拉取应用全部运行时日志的环形缓冲（核心层 + 壳层）——
 * 网关选号、三家额度对账、签到、更新检查、备份/回滚都在这里。
 *
 * 为什么必须有：这些行原本只 `eprintln!` 到 stderr，dev 终端能看，
 * 打包版用户没有终端（2026-12-06 用户要求）。轮询在本页打开时进行，
 * 离开页面自动停止。展示的最近行数在设置「通用」里配置（默认 800）。
 */
export default function LogsPage() {
  const [lines, setLines] = useState<string[]>([]);
  const [follow, setFollow] = useState(true);
  // 展示的最近行数（设置「通用」里配置，默认 800）。截断计算在 tick 的
  // 闭包里做，直接用 state 会闭包过期 —— 所以 ref 参与计算，state 仅用于
  // 页面标题显示生效值；两者总是同步更新。
  const keepRef = useRef<number>(DEFAULT_LINES);
  const [keep, setKeep] = useState<number>(DEFAULT_LINES);
  // 增量游标：只拉上次之后的新行。初始化为清屏游标 —— 清过屏就从清屏那一刻
  // 的序号接着拉，不再回放之前的行。
  const nextRef = useRef<number>(clearedSeq);
  // 清屏后置 true：下一轮 tick 只用返回的 `next` 推进游标、丢弃那一瞬间
  // 之前积压的行（清屏到下一秒之间新产生的行也不回放，观感更干净）。
  const skipOnceRef = useRef<boolean>(false);
  const boxRef = useRef<HTMLPreElement | null>(null);

  useEffect(() => {
    let stop = false;
    const tick = async () => {
      try {
        const { lines: fresh, next } = await gatewayConsoleLogs(nextRef.current);
        if (stop) return;
        if (skipOnceRef.current) {
          // 清屏后的第一轮：只推进游标，把结果整体丢弃。
          skipOnceRef.current = false;
          clearedSeq = next;
          nextRef.current = next;
          return;
        }
        if (fresh.length) {
          nextRef.current = next;
          // 与设置「实时日志最近行数」同容量截断（内核缓冲上限 5000 行）。
          setLines((prev) =>
            [...prev.slice(-(keepRef.current - 1)), ...fresh].slice(-keepRef.current),
          );
        }
      } catch {
        // 单轮失败不中断，下一秒重试
      }
    };
    // 先把设置读到手再开轮询：否则首次全量拉取会按默认 800 截断，
    // 用户刚在设置里改过的行数在这一屏上不生效（2026-12-08 用户反馈）。
    settingsGet()
      .then((s) => {
        const v = Math.max(1, s.consoleLogLines ?? DEFAULT_LINES);
        keepRef.current = v;
        setKeep(v);
      })
      .catch(() => {}) // 读失败就用默认 800，不阻塞日志
      .finally(() => {
        // 设置到手后再做首次全量拉取（行数已生效）；此后交给下面的 interval。
        if (!stop) void tick();
      });
    const id = setInterval(() => void tick(), 1000);
    return () => {
      stop = true;
      clearInterval(id);
    };
  }, []);

  // 「跟随」开着时自动滚到底；用户往上翻历史时先手动关跟随，不会被新行推走。
  useEffect(() => {
    const box = boxRef.current;
    if (box && follow) box.scrollTop = box.scrollHeight;
  }, [lines, follow]);

  return (
    <div className="page-shell mx-auto flex min-h-full w-full max-w-6xl flex-col gap-3 px-4 py-6">
      <div className="flex items-end justify-between gap-3">
        <div>
          <h1 className="text-xl font-semibold tracking-tight">实时日志</h1>
          <p className="mt-1 text-sm text-muted-foreground">
            应用全部运行时日志（内存环形缓冲，展示最近 {keep} 行 ——
            在设置「通用」里可调，按秒增量刷新）。
            离开本页即停止拉取，不产生后台请求。
          </p>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          <button
            type="button"
            onClick={() => setFollow((v) => !v)}
            className={cn(
              "flex items-center gap-1.5 rounded-md border border-border px-2.5 py-1.5 text-xs transition-colors",
              follow
                ? "bg-foreground/[0.06] text-foreground"
                : "text-muted-foreground hover:bg-foreground/[0.04] hover:text-foreground",
            )}
          >
            <ArrowDownToLine className="size-3.5" />
            跟随最新
          </button>
          <button
            type="button"
            onClick={() => {
              setLines([]);
              skipOnceRef.current = true;
            }}
            className="flex items-center gap-1.5 rounded-md border border-border px-2.5 py-1.5 text-xs text-muted-foreground transition-colors hover:bg-foreground/[0.04] hover:text-foreground"
          >
            <Trash2 className="size-3.5" />
            清屏
          </button>
        </div>
      </div>

      <pre
        ref={boxRef}
        className="min-h-0 flex-1 overflow-auto whitespace-pre-wrap break-all rounded-lg border border-border bg-muted/40 px-3 py-2 font-mono text-[11px] leading-4"
      >
        {lines.length
          ? lines.join("\n")
          : "暂无日志 —— 应用运行起来后，网关选号 / 额度对账 / 签到 / 更新检查等日志会出现在这里"}
      </pre>
    </div>
  );
}
