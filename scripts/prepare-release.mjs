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
const expectedVersion = "0.0.10";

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
  "### 核心交互与排版引擎升级",
  "- **输出过程对齐 Claude 桌面版**：中间叙述正文全宽直排于画布，运行抬头与折叠后的思考/工具轨迹保持无前缀图标的扁平细线列表与自然语言摘要，并缩短交付路径显示。",
  "- **右侧工作台对齐 Claude 悬浮「进度」卡**：常驻进度视角以独立悬浮圆角卡呈现（隐藏多余 Tab 栏与进度条），采用连续竖线轨道搭配珊瑚橙进行中节点，下方「本次会话中已使用」统一三段式列表。",
  "- **数学矢量绘图与试卷排版全面修复**：升级 `solid_3d` 自动补全多面体面棱、非退化投影角择优、射线遮挡虚实判定及真矢量化虚线 PDF 输出；在 XeLaTeX 内按实际选项排版宽度自动切换四列 / 双行 / 四行并修复向量粗斜体、页眉、填空测宽与中英文句号/子问序号规范。",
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
