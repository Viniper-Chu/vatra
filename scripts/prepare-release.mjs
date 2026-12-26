import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { macosPackagePaths, PRODUCT_NAME } from "./lib/macos-meta.mjs";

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
// 版本号唯一来源：package.json；此处只校验协议常量与之一致
const expectedVersion = String(pkg.version);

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

const { releaseDir, manifestPath } = macosPackagePaths(rootDir);
const zipName = `${PRODUCT_NAME}-${expectedVersion}-mac-arm64.zip`;
const zipPath = join(releaseDir, zipName);
const releaseNotesPath = join(releaseDir, `RELEASE_NOTES_v${expectedVersion}.md`);

if (dryRun) {
  console.log(
    JSON.stringify(
      {
        ok: true,
        dryRun: true,
        version: expectedVersion,
        privacyScanFiles:
          scanFiles(join(rootDir, "src")).length +
          scanFiles(join(rootDir, "scripts")).length +
          scanFiles(join(rootDir, "skills")).length,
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
  "### 对话与图片",
  "- 修复输出过程中图片反复闪烁：正文改为增量更新，已显示的图片不再重建。",
  "- 图片单独成组显示，加载前预留位置；悬停按钮改为图标，不再叠影；点击放大后可再点查看原始大小。",
  "- 回答输出完之后才列出产物文件并展开工作台，方案除外。",
  "- 修复图片加载后停止自动跟随的问题，新增「回到最新」按钮。",
  "",
  "### 内置浏览器",
  "- 右侧工作台新增「浏览器」：点击对话中的网页链接、HTML 文件或 HTML 代码块的运行按钮，即可在应用内打开并操作。",
  "- 支持前进、后退、刷新、地址栏搜索，以及把当前页面引用到对话；按住 ⌘ 点击链接则用系统浏览器打开。",
  "- 网页运行在独立沙盒中，不能访问应用数据、摄像头、麦克风和定位。",
  "- 工作台可拖宽至窗口的六成。",
  "",
  "### 界面",
  "- 「新对话」改为「新建对话」，侧栏图标统一重绘并对齐。",
  "- 左侧对话导轨改为圆点样式，悬停预览该轮问答，轮次多时可滚动。",
  "",
  "### 工作准则",
  "- 内置 Vatra 的 `AGENT.md`，对所有对话生效；可用 `~/.vatra/AGENT.md` 或项目内的 `AGENT.md` 覆盖。",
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
