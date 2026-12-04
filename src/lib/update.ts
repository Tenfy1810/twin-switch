/** 更新源常量与「打开发布页」。
 *
 * 这三个常量与 Rust 侧 `wb_switch_core::modules::update` 的 `GITEE_OWNER` /
 * `GITEE_REPO` **必须一致**（前端只用它们拼展示用的链接，真正的检查与下载都在 Rust）。
 */
export const GITEE_OWNER = "jianghuzhen";
export const GITEE_REPO = "twin-switch";
export const GITEE_REPOSITORY_URL = `https://gitee.com/${GITEE_OWNER}/${GITEE_REPO}`;
export const GITEE_RELEASE_URL = `${GITEE_REPOSITORY_URL}/releases/latest`;

/** 在桌面端走 Tauri opener 打开，在浏览器（web 预览）里开新标签页。 */
export async function openReleaseUrl(url: string = GITEE_RELEASE_URL): Promise<void> {
  const isWebPreview = typeof window !== "undefined" && !("__TAURI_INTERNALS__" in window);
  if (isWebPreview) {
    window.open(url, "_blank", "noopener,noreferrer");
    return;
  }
  const { openUrl } = await import("@tauri-apps/plugin-opener");
  await openUrl(url);
}
