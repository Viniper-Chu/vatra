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
const expectedVersion = "0.0.8";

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
  "### 核心前端与交互重构（对齐 Claude Desktop 静谧体验）",
  "- **对话过程流与时间线（ADR-009 / v0.0.8）**：实时运行抬头升级为 Claude 珊瑚红五点脉冲徽章；过程明细收敛为圆角横向发丝线卡片，思考过程按执行时序穿插呈现并在完成后折叠为「思考了 N 秒」单行摘要；用户气泡元信息与复制/编辑操作统一收口至 `.v-msg-user-meta`。",
  "- **双级级联模型选择与权限气泡**：模型选单拆出独立浮层组件，支持「思考强度 / 更多模型」自适应左右或窄屏内联展开，配合悬停过渡区与清晰角标；「权限模式」采用宽松两行说明排版（「完全访问」仅保留红字提示）。",
  "- **左侧栏与右侧工作台增强**：左侧主导航新增「搜索（⌘K）」命令面板入口；右侧工作台「计划」标签升级为「进度」，置顶「进度」步骤轨道卡与「本次会话中已使用」工作区/工件/快照速览。",
  "- **全新设置中心与二级页收敛**：设置左栏加入「搜索设置…」实时筛选与双组导航分隔；「通用 / 外观 / 记忆」统一为无框横向分割行；外观页新增**三图标主题切换器**、**回复字体**（默认 / 衬线）、**对话记录宽度**（标准 / 宽屏）、**字号与缩放**与**辅助功能动效**开关，并持久化至 SQLite；「自动化」与「能力扩展中心」头部及次级按钮统一样式密度。",
  "",
  "### 模型联动韧性与流式稳定性（ADR-009）",
  "- **推理签名完整回放**：支持 Anthropic `thinking` / `redacted_thinking` 签名与 Gemini 3 `thoughtSignature` 在同协议+同模型工具循环中原样回传，并分配跨步唯一 Gemini 工具调用 ID。",
  "- **流内错误识别与断流重试**：显式捕获厂商 200 SSE 响应体中的过载/限流错误帧；本步零产出断流支持 1.5s / 4s 退避重试（主回合与子智能体一致）；Anthropic 滚动缓存断点（≤ 4 个）及 400 参数自动降级链。",
  "- **工具调用即时播报与静态基座提示词**：支持 `tool.preparing` 提前播报正在写入文件；系统提示词保持分节静态结构，更好配合本地/云端 KV 前缀缓存。",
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
