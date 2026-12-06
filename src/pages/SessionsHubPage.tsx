import { SessionsSummaryCard } from "@/components/sessions-summary-card";

/**
 * 「会话管理」分组首页。
 *
 * 与「账号管理」分开：这里只放**本地会话**相关内容。三个产品的会话页入口
 * 原本是三张快捷卡片，但侧栏分组里已有同样的链接（用户 2026-12-06 要求移除，
 * 免得同一入口出现两份），现在本页只保留概要卡。
 */
export default function SessionsHubPage() {
  return (
    <div className="page-shell mx-auto flex min-h-full w-full max-w-6xl flex-col gap-5 px-4 py-6">
      <div>
        <h1 className="text-xl font-semibold tracking-tight">会话管理</h1>
        <p className="mt-1 text-sm text-muted-foreground">
          Trae / WorkBuddy / Qoder 的本地会话：搜索标题与空间、看归属工作空间、按空间分类，
          以及编辑与删除。账号切换在「账号管理」里。
        </p>
      </div>

      <SessionsSummaryCard />
    </div>
  );
}
