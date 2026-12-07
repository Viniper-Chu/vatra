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
const expectedVersion = "0.0.3";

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
  "- **模型适配自愈与防死循环守护（Model-Harness Self-Healing）**：新增工具参数 JSON 自动修复与截断拦截诊断、`</tool_call>` XML 兜底提取、云端瞬断重试（`408/429/5xx` 自动退避），以及 `ToolLoopGuard`（重复或连错自动注射自愈提示、拦截原样死循环，写入成功后自动解锁复读），并在 Anthropic/Gemini 补齐 `toolChoice: \"none\"` 硬收尾约束。",
  "- **超长链路续航、三级容错编辑与 macOS 沙箱命令执行**：将单轮步数预算提升至 `64`（规划 `16`、`/goal` 核验 `5` 轮、子智能体 `12` 步），在 ReAct、`/goal` 与双模型执行链路统一启用滚动微压缩（保留最近 4 步全文）与并发防环路保护；新增行尾空格/CRLF 与块缩进重对齐三级 `edit_file` + 最接近行号提示，Shell 升级头尾截取（6KB+10KB）、进程组超时查杀与可选 `sandbox-exec` 工作区写隔离（`sandbox: true`）。",
  "- **深层代码智能 `code_intelligence` 与内置无头 Chrome CDP 引擎 `browser_automate`**：支持并发只读工具安全批量执行（单轮上限 6 路）、文件路径字典序互斥锁；新增单次大纲定位（`outline`）、并发切片读取（`batch_read`）、并发多路检索（`batch_search`）与失败整批零落盘回滚的原子跨文件编辑（`multi_edit`）；内置无头 Chrome DevTools 协议控制（页面导航、带 `ref` 编号快照、点击、输入、按键、脚本求值、控制台报错捕获与全页截图预览）。",
  "- **流式输出与时间线细节打磨**：统一 `/goal` 与双模型多步空文本换行防重复拼接；在 `InterleavedTurnStream` 与 `ToolCallsTimeline` 补全 `code_intelligence`（含行级 `+N -M` 变更展开）、`browser_automate`（截图直击预览）与 `job_list`/`job_output` 图标与归类渲染。",
  "- **暖棉白底干蜡笔 V 品牌图标热修**：桌面超椭圆图标（Vatra.icns）与界面徽标同步升级为暖棉白底、深靛松青至陶橙奶油黄渐变带单缕余韵飞白的干油画棒手绘风格。",
  "- **Ghost 工具流界面、单轮中途自动压缩与防卡死看门狗热修**：工具轨迹流隐藏内部编排工具与原始枚举名，`read_file` 点击直跳右侧预览不再把带行号全文或绝对路径错误倾倒进对话画布，`list_files` 折叠展示相对路径摘要；终端命令与探索组改为悬浮/展开时才显框并移除已完成命令逐条耗时胶囊；支持长任务单轮中途（>=75% 窗口或 `finish_reason=length`）及双消息重度会话自动上下文压缩并实时同步右下角上下文环；新增 SSE 流空闲超时、HTTP 响应头超时、子进程后台句柄排空及非流式残留 `in_progress` 状态自愈。",
  "",
  "### 安装说明（Apple Silicon macOS）",
  `下载 \`${zipName}\` 解压后将 \`Vatra.app\` 拖入 \`/Applications\` 即可使用；支持本机 \`Qwen4 35B A3B\`（\`127.0.0.1:18080\`）及 DeepSeek / OpenAI / Anthropic / Gemini / 火山方舟。`,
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
