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
  "### 修复",
  "- 在设置中切换默认模型组合后，对话会真正改用新组合的模型运行，不再只是界面显示已切换。",
  "- 右侧工作台可以拖宽到窗口的六成，不再停在 620 像素。",
  "- 设置与扩展页的开关样式统一，滑块不再超出轨道。",
  "- 文件名含 `#` 或 `?` 的图片和网页可以正常预览。",
  "- MCP 服务探测出错时会显示原因。",
  "",
  "### 稳定性",
  "- 修改设置、保存模型组合和删除对话时，相关数据一起保存或一起撤销，中途出错不会留下半截改动。",
  "- 精简内部重复实现，并新增自动检查防止问题重现。",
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
