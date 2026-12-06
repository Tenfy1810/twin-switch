import { useSearchParams } from "react-router-dom";

import { PillTabs } from "@/components/pill-tabs";
import WorkbuddyImportPage from "@/pages/WorkbuddyImportPage";
import WorkbuddyExportPage from "@/pages/WorkbuddyExportPage";
import WorkbuddyCleanupPage from "@/pages/WorkbuddyCleanupPage";
import TraeCleanupPage from "@/pages/TraeCleanupPage";
import QoderCleanupPage from "@/pages/QoderCleanupPage";

/**
 * 「数据迁移及维护」页：两个迁移方向 + 三家清理。
 *
 * 原来是「分组 + 5 个子菜单路由」的 hub 卡片页（用户 2026-12-06 要求）：侧栏只留
 * 分组名一个入口，5 个功能降为**页内 tab**，不再各占一个路由。老路径
 * （/workbuddy-import 等）在 App.tsx 里重定向到 /migrate，旧链接不失效。
 */
const MAINTENANCE_TABS = [
  { id: "import", label: "WorkBuddy → Trae" },
  { id: "export", label: "Trae → WorkBuddy" },
  { id: "cleanup-wb", label: "WorkBuddy 清理" },
  { id: "cleanup-trae", label: "Trae 清理" },
  { id: "cleanup-qoder", label: "Qoder 清理" },
] as const;

type MaintenanceTab = (typeof MAINTENANCE_TABS)[number]["id"];

/** tab 与 `?tab=` 查询参数双向同步：外部链接（首页「去清理」等）可以直达指定分区。 */
function isMaintenanceTab(v: string | null): v is MaintenanceTab {
  return MAINTENANCE_TABS.some((t) => t.id === v);
}

export default function MaintenanceHubPage() {
  const [params, setParams] = useSearchParams();
  const raw = params.get("tab");
  const tab: MaintenanceTab = isMaintenanceTab(raw) ? raw : "import";
  return (
    <div className="page-shell mx-auto flex min-h-full w-full max-w-6xl flex-col gap-4 px-4 py-6">
      <div>
        <h1 className="text-xl font-semibold tracking-tight">数据迁移及维护</h1>
        <p className="mt-1 text-sm text-muted-foreground">
          在 Trae 与 WorkBuddy 之间搬会话，以及清理三个产品的本机数据（缓存、备份、回收站）。
        </p>
      </div>

      <PillTabs
        items={MAINTENANCE_TABS}
        value={tab}
        onChange={(id) => setParams({ tab: id }, { replace: true })}
        ariaLabel="数据迁移及维护分区"
      />

      {/* 各功能页保留自己的标题与说明，tab 只负责切换（对应原 5 个路由页的内容） */}
      <div className="min-w-0">
        {tab === "import" && <WorkbuddyImportPage />}
        {tab === "export" && <WorkbuddyExportPage />}
        {tab === "cleanup-wb" && <WorkbuddyCleanupPage />}
        {tab === "cleanup-trae" && <TraeCleanupPage />}
        {tab === "cleanup-qoder" && <QoderCleanupPage />}
      </div>
    </div>
  );
}
