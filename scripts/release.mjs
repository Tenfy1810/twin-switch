#!/usr/bin/env node
/**
 * 发布新版：**带签名构建 → 生成 updater 清单 latest.json → 发布 Gitee Release 并上传资产**
 * （GitHub 过渡期仅同步清单）。
 *
 * 一条命令覆盖整条链路：
 *
 *   node scripts/release.mjs                # 构建 + 发布
 *   node scripts/release.mjs --no-build     # 复用已有产物，只生成清单并发布
 *   node scripts/release.mjs --no-publish   # 只构建 + 生成 latest.json（不碰远端）
 *   node scripts/release.mjs --notes "..."  # 给 Release 加一句说明
 *
 * ## 签名私钥（构建阶段必需）
 *
 * Tauri 的 updater 要求每个更新包都有 minisign 签名；客户端只认 `tauri.conf.json`
 * 里那把 `plugins.updater.pubkey`。所以：
 *
 * - 私钥放 `$TWIN_SWITCH_KEY_DIR`（默认 `~/.twin-switch-keys/`），**绝不进仓库**；
 * - 私钥丢了 = 以后签不出能被老客户端接受的包，只能让用户手动重装。
 *
 * ## Gitee 令牌（发布阶段必需）
 *
 * 优先读 `GITEE_TOKEN`；没有就用 `git credential fill` 从系统凭据管理器取
 * （本机 Git Credential Manager 里存着的那把私人令牌）。**不会写进任何文件。**
 * 令牌需要在 Gitee 上勾选 `projects` 权限（读写 Release / 附件）。
 *
 * ## 发布拓扑（GitHub → Gitee 迁移后的过渡形态）
 *
 * - **Gitee 是唯一真相源**：安装包 + `.sig` + `latest.json` 全部发在 Gitee Release，
 *   `latest.json` 里的下载地址指向 Gitee 附件；
 * - **GitHub 过渡期 best-effort**：只把 `latest.json` 同步到 GitHub Release，
 *   老客户端仍会去 GitHub 查清单，但清单里的下载地址已指向 Gitee —— 下载不依赖
 *   GitHub 的网络可达性。同步失败只警告、不中断发布；
 * - `latest.json` 同时提交到 `main` 分支并 push 双 remote：Gitee 客户端的主端点
 *   走 raw 文件（`/raw/main/latest.json`），不吃 API 配额。
 *
 * ## 更新说明（notes）从哪来
 *
 * 优先级：`--notes "..."` 参数 > `CHANGELOG.md` 里当前版本的章节 > 空串。
 * 日常发版**不要**用 --notes 敲长文本，改在 CHANGELOG.md 顶部维护新版本章节：
 *
 *   ## v0.4.28
 *   1.【新增】……
 *   2.【优化】……
 *
 * 脚本按 `## <版本号>` 抓章节正文，整段写进 latest.json 的 notes 和 Gitee Release
 * 的说明。格式约定：每条以 `序号.【类型】` 开头（类型：新增/优化/修复），这样
 * 更新弹窗里能一眼看出每条改动的性质。
 */

import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, copyFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
// Gitee 是主发布源；GitHub 仅在过渡期同步清单。
const GITEE_OWNER = "jianghuzhen";
const GITEE_REPO = "twin-switch";
const GH_OWNER = "Tenfy1810";
const GH_REPO = "twin-switch";

const argv = process.argv.slice(2);
const hasFlag = (name) => argv.includes(`--${name}`);
const flagValue = (name) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 ? argv[i + 1] : undefined;
};

const doBuild = !hasFlag("no-build");
const doPublish = !hasFlag("no-publish");
// notes 延迟到 main() 里解析（要先知道版本号才能查 CHANGELOG.md 章节）。
const flagNotes = flagValue("notes");
let notes = "";

const log = (...args) => console.log("[release]", ...args);
const warn = (...args) => console.warn("[release] 警告：", ...args);
const die = (message) => {
  console.error("[release] 失败：" + message);
  process.exit(1);
};

// ---------------------------------------------------------------------------
// 版本号：以 src-tauri/Cargo.toml 为唯一来源（与 tauri.conf.json 手动保持一致）
// ---------------------------------------------------------------------------

function readVersion() {
  const text = readFileSync(join(ROOT, "src-tauri", "Cargo.toml"), "utf8");
  const m = text.match(/^version\s*=\s*"([^"]+)"/m);
  if (!m) die("读不到 src-tauri/Cargo.toml 里的 version");
  return m[1];
}

/** 交叉核对各处版本号，避免「发出去的包和仓库里的版本对不上」。 */
function assertVersionsAgree(version) {
  // 前端只剩一个兜底串，住在侧栏更新入口里（原来的 `App.tsx` 版本行已经改成组件）。
  const fallbackFile = join(ROOT, "src", "components", "update-entry.tsx");
  const fallback = existsSync(fallbackFile) ? readFileSync(fallbackFile, "utf8") : "";
  const checks = [
    ["package.json", JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")).version],
    [
      "src-tauri/tauri.conf.json",
      JSON.parse(readFileSync(join(ROOT, "src-tauri", "tauri.conf.json"), "utf8")).version,
    ],
    [
      "crates/wb-switch-core/Cargo.toml",
      readFileSync(join(ROOT, "crates", "wb-switch-core", "Cargo.toml"), "utf8").match(
        /^version\s*=\s*"([^"]+)"/m,
      )?.[1],
    ],
    ["src/components/update-entry.tsx", fallback.includes(`"${version}"`) ? version : null],
  ];
  const bad = checks.filter(([, got]) => got !== version);
  if (bad.length) {
    die(`版本号不一致（Cargo.toml = ${version}）：` + bad.map(([f, v]) => `${f}=${v}`).join(", "));
  }
  log(`版本号四处一致：${version}（第五处 Cargo.lock 由 cargo 自动跟上）`);
}

// ---------------------------------------------------------------------------
// 签名密钥
// ---------------------------------------------------------------------------

function resolveSigningKey() {
  if (process.env.TAURI_SIGNING_PRIVATE_KEY) {
    log("沿用已设置的 TAURI_SIGNING_PRIVATE_KEY");
    return;
  }
  const dir = process.env.TWIN_SWITCH_KEY_DIR ?? join(homedir(), ".twin-switch-keys");
  const key = join(dir, "twin-switch-updater.key");
  if (!existsSync(key)) {
    die(
      `找不到签名私钥：${key}\n` +
        "  用 `npx tauri signer generate -w <路径> -p <口令>` 生成；\n" +
        "  也可以用 TWIN_SWITCH_KEY_DIR 指定目录。",
    );
  }
  // ⚠️ 必须是**密钥内容**，不是路径。
  // Tauri CLI 认的是 `TAURI_SIGNING_PRIVATE_KEY`（内容或路径），
  // 而 `tauri signer generate` 在提示里列出的 `TAURI_SIGNING_PRIVATE_KEY_PATH`
  // 只有 `signer` 子命令吃 —— 用那个变量跑 `tauri build` 会在打包最后一步报
  // 「A public key has been found, but no private key」，白等一整轮编译。
  process.env.TAURI_SIGNING_PRIVATE_KEY = readFileSync(key, "utf8").trim();
  const pwFile = join(dir, "twin-switch-updater.password");
  if (!process.env.TAURI_SIGNING_PRIVATE_KEY_PASSWORD && existsSync(pwFile)) {
    process.env.TAURI_SIGNING_PRIVATE_KEY_PASSWORD = readFileSync(pwFile, "utf8").trim();
  }
  log(`签名私钥：${key}`);
}

// ---------------------------------------------------------------------------
// 构建
// ---------------------------------------------------------------------------

function build() {
  log("开始构建（npm run tauri build）—— release 编译通常要几分钟");
  const npm = process.platform === "win32" ? "npm.cmd" : "npm";
  const r = spawnSync(npm, ["run", "tauri", "build"], {
    cwd: ROOT,
    stdio: "inherit",
    env: process.env,
    shell: process.platform === "win32",
  });
  if (r.status !== 0) die(`构建失败（退出码 ${r.status}）`);
  log("构建完成");
}

/** 定位安装包与签名；缺签名说明 `createUpdaterArtifacts` 没生效或没带密钥构建。 */
function locateArtifacts(version) {
  const bundle = join(ROOT, "target", "release", "bundle");
  const setup = join(bundle, "nsis", `TwinSwitch_${version}_x64-setup.exe`);
  const sig = `${setup}.sig`;
  const msi = join(bundle, "msi", `TwinSwitch_${version}_x64_en-US.msi`);
  if (!existsSync(setup)) die(`找不到安装包：${setup}`);
  if (!existsSync(sig)) {
    die(
      `找不到签名文件：${sig}\n` +
        "  说明这次构建没带签名密钥，或者 tauri.conf.json 少了 bundle.createUpdaterArtifacts。\n" +
        "  没有签名的包推送上去，客户端会直接拒绝安装。",
    );
  }
  return { setup, sig, msi: existsSync(msi) ? msi : null };
}

// ---------------------------------------------------------------------------
// 更新说明：CHANGELOG.md 按版本章节读取（--notes 优先级更高）
// ---------------------------------------------------------------------------

/**
 * 从 CHANGELOG.md 抓当前版本的章节正文。
 * 章节头兼容 `## v0.4.27` / `## 0.4.27` / `## [v0.4.27]`；
 * 正文 = 章节头之后到下一个 `#` 标题行（或文件尾）。
 * ⚠️ 不能用前瞻 `\s*$` 之类来定正文边界——它会把章节头后的空行当成正文结束。
 */
function changelogNotes(version) {
  const file = join(ROOT, "CHANGELOG.md");
  if (!existsSync(file)) return "";
  const text = readFileSync(file, "utf8");
  const esc = version.replace(/\./g, "\\.");
  const head = new RegExp(`^#{1,3}\\s+\\[?v?${esc}\\]?[^\\n]*$`, "m").exec(text);
  if (!head) return "";
  const start = head.index + head[0].length;
  const next = text.indexOf("\n#", start);
  return text.slice(start, next === -1 ? text.length : next).trim();
}

/** 解析 notes 并打印来源，解析不到就提醒（notes 为空时更新弹窗里没有说明）。 */
function resolveNotes(version) {
  notes = flagNotes ?? changelogNotes(version);
  if (flagNotes) log("更新说明来源：--notes 参数");
  else if (notes) log("更新说明来源：CHANGELOG.md");
  else log("更新说明：CHANGELOG.md 里没有本版本章节且未传 --notes，latest.json 的 notes 将为空");
  return notes;
}

// ---------------------------------------------------------------------------
// latest.json
// ---------------------------------------------------------------------------

/**
 * 生成 updater 清单。
 *
 * ⚠️ `signature` 用的是 `.sig` 文件的**完整原文**（两行：`untrusted comment` + base64），
 * 所以必须交给 JSON.stringify 转义 —— 用 shell heredoc 直接插值会写出带裸换行的
 * 非法 JSON，客户端的清单解析会整份失败（而且失败得很安静：只报「清单解析失败」）。
 */
function writeManifest(version, artifacts, downloadUrlBase) {
  const signature = readFileSync(artifacts.sig, "utf8");
  const archive = `TwinSwitch_${version}_x64-setup.exe`;
  const url = `${downloadUrlBase}/${archive}`;
  const manifest = {
    version,
    notes,
    pub_date: new Date().toISOString().replace(/\.\d+Z$/, "Z"),
    platforms: {
      "windows-x86_64-nsis": { signature, url },
      "windows-x86_64": { signature, url },
    },
  };
  const out = join(dirname(artifacts.setup), "latest.json");
  writeFileSync(out, JSON.stringify(manifest, null, 2) + "\n", "utf8");
  // 自检：写出来的必须是合法 JSON，且 signature 里的换行确实被转义了。
  JSON.parse(readFileSync(out, "utf8"));
  log(`已生成 ${out}`);
  return { manifestPath: out, archive, setup: artifacts.setup };
}

// ---------------------------------------------------------------------------
// 令牌
// ---------------------------------------------------------------------------

/** 从环境变量或系统凭据管理器取令牌。`dieOnMissing=false` 时返回 null（best-effort 用）。 */
function resolveToken(envName, host, label, dieOnMissing) {
  if (process.env[envName]) return process.env[envName].trim();
  try {
    // ⚠️ 两个必须的护栏：
    // `GIT_TERMINAL_PROMPT=0` —— 当前 git 没配 credential helper 时，`credential fill`
    //   会转头去终端要账号密码，无人值守的脚本就会**永久挂住**；
    // `timeout` —— 万一还是卡住，宁可报错也别把整条发布流水线吊死。
    const out = execFileSync("git", ["credential", "fill"], {
      input: `protocol=https\nhost=${host}\n\n`,
      cwd: ROOT,
      encoding: "utf8",
      timeout: 15_000,
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
    });
    const token = out
      .split("\n")
      .find((l) => l.startsWith("password="))
      ?.slice("password=".length)
      .trim();
    if (token) {
      log(`已从系统凭据管理器取到 ${label} 令牌`);
      return token;
    }
  } catch {
    // 落到下面的处理
  }
  if (dieOnMissing) {
    die(
      `没有可用的 ${label} 令牌。\n` +
        `  ① 推荐：设环境变量 ${envName}=<你的私人令牌>；\n` +
        `  ② 或者先让当前 PATH 上的 git 记住 ${host} 的凭据` +
        "（`git config --global credential.helper manager` 后手动 push 一次）。\n" +
        "  注意：脚本只读凭据、不写任何文件；`git credential fill` 已禁交互且有 15 秒超时。",
    );
  }
  return null;
}

// ---------------------------------------------------------------------------
// Gitee 发布（API v5）
// ---------------------------------------------------------------------------

async function giteeApi(token, path, init = {}) {
  // Gitee v5 用 `access_token` 查询参数鉴权（对 GET/POST/multipart 都生效）。
  const sep = path.includes("?") ? "&" : "?";
  const res = await fetch(`https://gitee.com/api/v5${path}${sep}access_token=${encodeURIComponent(token)}`, init);
  const text = await res.text();
  const body = text ? JSON.parse(text) : null;
  return { status: res.status, body };
}

/** 上传一个附件（multipart，字段名必须是 `file`）。返回附件下载地址。 */
async function giteeUploadFile(token, releaseId, name, path) {
  const form = new FormData();
  form.append("file", new Blob([readFileSync(path)], { type: "application/octet-stream" }), name);
  const res = await fetch(
    `https://gitee.com/api/v5/repos/${GITEE_OWNER}/${GITEE_REPO}/releases/${releaseId}/attach_files?access_token=${encodeURIComponent(token)}`,
    { method: "POST", body: form },
  );
  const text = await res.text();
  if (!res.ok) die(`上传 ${name} 失败：${res.status} ${text}`);
  const body = text ? JSON.parse(text) : {};
  const url = body.browser_download_url ?? `https://gitee.com/${GITEE_OWNER}/${GITEE_REPO}/releases/download/${body.tag_name ?? ""}/${name}`;
  const size = statSync(path).size;
  log(`已上传 ${name}（${(size / 1048576).toFixed(2)} MB）`);
  return url;
}

/** 发布到 Gitee：确保 Release 存在 → 删同名旧附件 → 传新附件。返回下载地址前缀。 */
async function publishToGitee(version, { setup, sig }) {
  const token = resolveToken("GITEE_TOKEN", "gitee.com", "Gitee", true);
  const tag = `v${version}`;
  const repoPath = `/repos/${GITEE_OWNER}/${GITEE_REPO}`;

  let { status, body: release } = await giteeApi(token, `${repoPath}/releases/tags/${tag}`);
  // ⚠️ Gitee 实测怪癖：tag 存在但还没有 Release 时，GET `/releases/tags/<tag>` 返回
  // 200 + 空体（body=null）而不是 404。所以「不存在」的判定必须同时看 body.id。
  if (status === 404 || !release?.id) {
    const created = await giteeApi(token, `${repoPath}/releases`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        tag_name: tag,
        // ⚠️ Gitee v5 必填：不传报 400 target_commitish is missing。
        // tag 已存在时这个值只是关联目标，填 main 即可。
        target_commitish: "main",
        name: tag,
        body: notes || `TwinSwitch ${tag}`,
        prerelease: false,
      }),
    });
    if (created.status >= 300 || !created.body?.id) {
      die(`创建 Gitee Release 失败：${created.status} ${JSON.stringify(created.body)}`);
    }
    release = created.body;
    log(`已创建 Gitee Release ${tag}`);
  } else if (status >= 300) {
    die(`查询 Gitee Release 失败：${status} ${JSON.stringify(release)}`);
  } else {
    log(`Gitee Release ${tag} 已存在，复用并替换附件`);
  }

  // 同名旧附件必须先删再传（Gitee 不允许覆盖）。
  const listed = await giteeApi(token, `${repoPath}/releases/${release.id}/attach_files`);
  const existing = Array.isArray(listed.body) ? listed.body : release.assets ?? [];
  const names = new Set([`TwinSwitch_${version}_x64-setup.exe`, `${`TwinSwitch_${version}_x64-setup.exe`}.sig`, "latest.json"]);
  for (const asset of existing) {
    if (!names.has(asset.name)) continue;
    const del = await giteeApi(token, `${repoPath}/releases/${release.id}/attach_files/${asset.id}`, { method: "DELETE" });
    if (del.status >= 300) warn(`删除旧附件 ${asset.name} 失败：${del.status}（可能影响覆盖发布）`);
    else log(`已删除旧附件 ${asset.name}`);
  }

  const urlSetup = await giteeUploadFile(token, release.id, `TwinSwitch_${version}_x64-setup.exe`, setup);
  await giteeUploadFile(token, release.id, `TwinSwitch_${version}_x64-setup.exe.sig`, `${setup}.sig`);

  // 上传响应里若带 browser_download_url 就用它（真实模式以实测为准），否则用约定 URL。
  const base = urlSetup.slice(0, urlSetup.lastIndexOf("/"));
  log(`发布完成（Gitee）：https://gitee.com/${GITEE_OWNER}/${GITEE_REPO}/releases/tag/${tag}`);
  return base;
}

/** 把 latest.json 也传到 Gitee Release。 */async function uploadGiteeManifest(token, version, manifestPath) {
  const tag = `v${version}`;
  const repoPath = `/repos/${GITEE_OWNER}/${GITEE_REPO}`;
  const rel = await giteeApi(token, `${repoPath}/releases/tags/${tag}`);
  if (rel.status >= 300 || !rel.body?.id) return warn(`回传 latest.json 失败：查 Release ${rel.status}（body=${JSON.stringify(rel.body).slice(0, 120)}）`);
  await giteeUploadFile(token, rel.body.id, "latest.json", manifestPath);
}

/** 上传后自检：HEAD 一下 latest.json 的下载地址，404 说明附件 URL 模式变了。 */
async function verifyDownloadUrl(url) {
  try {
    const res = await fetch(url, { method: "HEAD", redirect: "follow" });
    if (!res.ok) warn(`下载地址自检未通过（HTTP ${res.status}）：${url}\n  客户端可能拿不到包，请人工到 Gitee Release 页核对附件地址。`);
    else log(`下载地址自检通过：${url}`);
  } catch (e) {
    warn(`下载地址自检请求失败（忽略）：${e?.message ?? e}`);
  }
}

// ---------------------------------------------------------------------------
// GitHub 过渡期清单同步（best-effort，失败只警告）
// ---------------------------------------------------------------------------

async function syncGitHubManifest(version, manifestPath) {
  // ⚠️ 只认 GITHUB_TOKEN 环境变量，不走 git credential fill：
  // 本机没存 GitHub 凭据时，credential fill 会让 GCM 弹 GitHub 登录窗口，
  // 无人值守发版时莫名弹框很迷惑。没设环境变量就安静跳过（过渡期 best-effort）。
  const token = process.env.GITHUB_TOKEN?.trim();
  if (!token) {
    warn("没有 GITHUB_TOKEN 环境变量，跳过 GitHub 清单同步（老客户端将暂时看不到新版，仅影响过渡期）");
    return;
  }
  const tag = `v${version}`;
  try {
    let { status, body: release } = await api(token, `/repos/${GH_OWNER}/${GH_REPO}/releases/tags/${tag}`);
    if (status === 404) {
      const created = await api(token, `/repos/${GH_OWNER}/${GH_REPO}/releases`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ tag_name: tag, name: tag, body: `TwinSwitch ${tag}（见 Gitee）` }),
      });
      if (created.status >= 300) throw new Error(`创建 Release ${created.status}`);
      release = created.body;
    } else if (status >= 300) {
      throw new Error(`查询 Release ${status}`);
    }
    const existing = (release.assets ?? []).find((a) => a.name === "latest.json");
    if (existing) {
      const del = await api(token, `/repos/${GH_OWNER}/${GH_REPO}/releases/assets/${existing.id}`, { method: "DELETE" });
      if (del.status >= 300) throw new Error(`删除旧 latest.json ${del.status}`);
    }
    const url = `https://uploads.github.com/repos/${GH_OWNER}/${GH_REPO}/releases/${release.id}/assets?name=latest.json`;
    const res = await fetch(url, {
      method: "POST",
      headers: { Authorization: `token ${token}`, "Content-Type": "application/json" },
      body: readFileSync(manifestPath),
    });
    if (!res.ok) throw new Error(`上传 latest.json ${res.status} ${await res.text()}`);
    log(`已同步 latest.json 到 GitHub Release ${tag}（下载地址指向 Gitee）`);
  } catch (e) {
    warn(`GitHub 清单同步失败（忽略，不影响 Gitee 发布）：${e?.message ?? e}`);
  }
}

async function api(token, path, init = {}) {
  const res = await fetch(`https://api.github.com${path}`, {
    ...init,
    headers: {
      Authorization: `token ${token}`,
      Accept: "application/vnd.github+json",
      ...(init.headers ?? {}),
    },
  });
  const text = await res.text();
  const body = text ? JSON.parse(text) : null;
  return { status: res.status, body };
}

// ---------------------------------------------------------------------------
// latest.json 落库：提交到 main 并 push 双 remote（Gitee raw 主端点依赖它）
// ---------------------------------------------------------------------------

function gitSyncManifest(version, manifestPath) {
  const target = join(ROOT, "latest.json");
  copyFileSync(manifestPath, target);
  const git = (args, opts = {}) =>
    execFileSync("git", args, { cwd: ROOT, encoding: "utf8", env: process.env, ...opts });
  // latest.json 在 .gitignore 里（防止开发期误提交产物清单），发布落库必须 -f 强制加回。
  git(["add", "-f", "latest.json"]);
  const staged = git(["status", "--porcelain", "latest.json"]).trim();
  if (staged) {
    git(["commit", "-m", `chore: update latest.json to v${version}`]);
    log(`已提交 latest.json（v${version}）`);
  } else {
    log("latest.json 无变化，跳过提交");
  }
  git(["push", "origin", "main"]);
  log("已 push origin（gitee）main");
  try {
    git(["push", "github", "main"]);
    log("已 push github main");
  } catch (e) {
    warn(`push github 失败（忽略）：${e?.message ?? e}`);
  }
  // tag 存在就一起推到 Gitee（Release API 创建 Release 不一定建 tag）。
  try {
    execFileSync("git", ["rev-parse", "--verify", "--quiet", `refs/tags/v${version}`], { cwd: ROOT, stdio: "pipe" });
    git(["push", "origin", `v${version}`]);
    log(`已 push origin 标签 v${version}`);
  } catch {
    warn(`本地没有标签 v${version}，记得手动打标签并 push`);
  }
}

// ---------------------------------------------------------------------------

async function main() {
  const version = readVersion();
  assertVersionsAgree(version);
  resolveNotes(version);
  mkdirSync(join(ROOT, "target"), { recursive: true });

  if (doBuild) {
    resolveSigningKey();
    build();
  } else {
    log("跳过构建（--no-build）");
  }

  const artifacts = locateArtifacts(version);

  if (!doPublish) {
    writeManifest(version, artifacts, `https://gitee.com/${GITEE_OWNER}/${GITEE_REPO}/releases/download/v${version}`);
    log("跳过发布（--no-publish）；latest.json 已就绪");
    return;
  }

  // 1) Gitee：发安装包 + 签名，拿到真实下载地址前缀。
  const base = await publishToGitee(version, artifacts);

  // 2) 用真实地址生成清单，回传 Gitee Release，并自检地址可达。
  const manifest = writeManifest(version, artifacts, base);
  const giteeToken = resolveToken("GITEE_TOKEN", "gitee.com", "Gitee", true);
  await uploadGiteeManifest(giteeToken, version, manifest.manifestPath);
  await verifyDownloadUrl(`${base}/${manifest.archive}`);

  // 3) GitHub 过渡期只同步清单（老客户端查 GitHub、下载走 Gitee）。
  await syncGitHubManifest(version, manifest.manifestPath);

  // 4) latest.json 提交 main 并 push 双 remote（Gitee raw 主端点）。
  gitSyncManifest(version, manifest.manifestPath);

  // 清理：bundle 目录里的 latest.json 是发布产物，不该留在工作区被误提交。
  rmSync(manifest.manifestPath, { force: true });
}

main().catch((error) => die(error?.stack ?? String(error)));
