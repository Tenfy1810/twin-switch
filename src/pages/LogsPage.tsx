import { useEffect, useRef, useState } from "react";
import { ArrowDownToLine, Trash2 } from "lucide-react";
import { gatewayConsoleLogs } from "@/lib/api";
import { cn } from "@/lib/utils";

/**
 * 实时日志页（侧栏「实时日志」，设置上方）：
 * 每秒增量拉取应用全部运行时日志的环形缓冲（核心层 + 壳层，最近 5000 行）——
 * 网关选号、三家额度对账、签到、更新检查、备份/回滚都在这里。
 *
 * 为什么必须有：这些行原本只 `eprintln!` 到 stderr，dev 终端能看，
 * 打包版用户没有终端（2026-12-06 用户要求）。轮询在本页打开时进行，
 * 离开页面自动停止。
 */
export default function LogsPage() {
  const [lines, setLines] = useState<string[]>([]);
  const [follow, setFollow] = useState(true);
  // 增量游标：只拉上次之后的新行；离开再回来接着走，不重拉历史。
  const nextRef = useRef(0);
  const boxRef = useRef<HTMLPreElement | null>(null);

  useEffect(() => {
    let stop = false;
    const tick = async () => {
      try {
        const { lines: fresh, next } = await gatewayConsoleLogs(nextRef.current);
        if (stop) return;
        if (fresh.length) {
          nextRef.current = next;
          // 页面自身与核心缓冲同容量（5000 行），不额外丢行。
          setLines((prev) => [...prev.slice(-5000), ...fresh]);
        }
      } catch {
        // 单轮失败不中断，下一秒重试
      }
    };
    void tick();
    const id = setInterval(tick, 1000);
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
            应用全部运行时日志（内存环形缓冲，最近 5000 行，按秒增量刷新）。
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
            onClick={() => setLines([])}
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
