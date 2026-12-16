import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const dryRun = process.argv.includes("--dry-run");

const HARD_PATH_RE = new RegExp(`/${"U"}sers/[A-Za-z0-9_.-]+`, "u");
const SECRET_RE = new RegExp(`(${"s"}k-[A-Za-z0-9_-]{24,}|${"g"}hp_[A-Za-z0-9]{20,}|BEGIN (?:RSA|EC|OPENSSH) PRIVATE KEY)`, "u");
const TEXT_EXTS = new Set([".ts", ".tsx", ".mjs", ".js", ".json", ".css", ".md", ".html"]);

function scanFiles(dir, out = []) {
  if (!existsSync(dir)) return out;
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name === ".git" || name === "dist") continue;
    const full = join(dir, name);
    const st = statSync(full);
    if (st.isDirectory()) {
      scanFiles(full, out);
    } else {
      const dot = name.lastIndexOf(".");
      if (dot >= 0 && TEXT_EXTS.has(name.slice(dot))) {
        out.push(full);
      }
    }
  }
  return out;
}

function runOrThrow(command, args) {
  const res = spawnSync(command, args, {
    cwd: rootDir,
    encoding: "utf8",
    timeout: 300000,
  });
  if (res.status !== 0) {
    throw new Error(`${command} 失败：${res.stderr || res.stdout || res.status}`);
  }
  return res.stdout.trim();
}

const pkg = JSON.parse(await readFile(join(rootDir, "package.json"), "utf8"));
const protocolSrc = existsSync(join(rootDir, "src", "shared", "protocol", "domain-types.ts"))
  ? readFileSync(join(rootDir, "src", "shared", "protocol", "domain-types.ts"), "utf8")
  : readFileSync(join(rootDir, "src", "shared", "protocol.ts"), "utf8");
const verMatch = /VATRA_APP_VERSION\s*=\s*"([^"]+)"/u.exec(protocolSrc);
const expectedVersion = "0.0.9";

if (String(pkg.version) !== expectedVersion || !verMatch || verMatch[1] !== expectedVersion) {
  throw new Error(
    `版本号不一致：package.json=${pkg.version}, VATRA_APP_VERSION=${verMatch?.[1] ?? "missing"}，预期 ${expectedVersion}`,
  );
}

const leaks = [];
for (const scope of ["src", "scripts", "skills"]) {
  for (const file of scanFiles(join(rootDir, scope))) {
    const rel = relative(rootDir, file);
    const content = readFileSync(file, "utf8");
    if (HARD_PATH_RE.test(content)) {
      leaks.push({ file: rel, reason: "hardcoded personal path" });
    }
    if (SECRET_RE.test(content)) {
      leaks.push({ file: rel, reason: "suspected secret token" });
    }
  }
}

if (leaks.length > 0) {
  throw new Error(`发布前隐私与路径安全扫描失败：\n${JSON.stringify(leaks, null, 2)}`);
}

const releaseDir = join(rootDir, "开发维护", "工作输出", "release");
const zipName = `Vatra-${expectedVersion}-mac-arm64.zip`;
const zipPath = join(releaseDir, zipName);
const releaseNotesPath = join(releaseDir, `RELEASE_NOTES_v${expectedVersion}.md`);

if (dryRun) {
  console.log(
    JSON.stringify(
      {
        ok: true,
        dryRun: true,
        version: expectedVersion,
        privacyScanFiles: scanFiles(join(rootDir, "src")).length + scanFiles(join(rootDir, "scripts")).length,
        leaksFound: 0,
        plannedArchive: zipPath,
      },
      null,
      2,
    ),
  );
  process.exit(0);
}

runOrThrow(process.execPath, [join(rootDir, "scripts", "package-macos.mjs"), "--build"]);

const manifestPath = join(rootDir, "开发维护", "工作输出", "macos-package", "latest-macos-package.json");
const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
if (!existsSync(manifest.appPath)) {
  throw new Error(`打包输出缺失：${manifest.appPath}`);
}

runOrThrow("/usr/bin/codesign", ["--verify", "--deep", "--strict", manifest.appPath]);
await mkdir(releaseDir, { recursive: true });
await rm(zipPath, { force: true });
runOrThrow("/usr/bin/ditto", ["-c", "-k", "--keepParent", manifest.appPath, zipPath]);

const releaseNotes = [
  `# Vatra v${expectedVersion}`,
  "",
  "### 核心交互与视觉体验升级",
  "- **`/compact` 命令交互与执行闭环修复**：点击 `/compact` 补全项（及左下角 `+` 菜单快捷入口）将直接填入 `/compact ` 至输入框并聚焦；支持直接回车或发送执行上下文压缩（含自定义聚焦提示词），即使仅单轮对话或离线环境也可完成压缩并呈现清晰的执行进度与结果提示。",
  "- **文件名悬浮平滑滚动展示**：全界面文件胶囊、过程时间线文件、产出文档、审查差异列表与工作区标题不再使用 `...` 截断，鼠标悬浮时平滑横向滚动显示完整名称（模仿 Codex 体验）。",
  "- **全新动态艺术思考无穷标（`∞`）**：重构 `AsymmetricInfinityMark` 为不对称莫比乌斯双环与蓝/青/珊瑚/琥珀四色渐变流动光带，并接入思考行实时态、首包等待态与过程抬头，兼顾「减弱动效」无障碍设定。",
  "- **设置中心支持自定义头像**：在「通用 → 个人形象」支持上传本地图片（自动居中裁切缩放持久化存储）或点选 5 款极简艺术预设头像，左栏底部与用户气泡同步更新。",
  "- **融合 Claude + Antigravity 右侧「进度」工作台**：顶部工具栏新增「进度」快捷胶囊入口，支持步骤进度条、智能动作阶段提炼、「本次会话中已使用」工作区/变更文件/工件速览及多步任务自动展开。",
  "",
  "### 安装说明（Apple Silicon Mac）",
  `下载 \`${zipName}\`，解压后将 \`Vatra.app\` 拖入「应用程序」文件夹。应用使用本机临时签名，未经 Apple 公证。`,
  "",
].join("\n");

await writeFile(releaseNotesPath, releaseNotes, "utf8");

console.log(
  JSON.stringify(
    {
      ok: true,
      dryRun: false,
      version: expectedVersion,
      appPath: manifest.appPath,
      zipPath,
      releaseNotesPath,
      nextCommands: [
        `gh release create v${expectedVersion} "${zipPath}" --title "Vatra v${expectedVersion}" --notes-file "${releaseNotesPath}"`,
      ],
    },
    null,
    2,
  ),
);
