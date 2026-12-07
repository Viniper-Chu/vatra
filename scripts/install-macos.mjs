import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readFile, rename, rm, utimes } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const productName = "Vatra";
const expectedAppId = "app.vatra.desktop";

if (process.platform !== "darwin" || process.arch !== "arm64") {
  throw new Error("Vatra macOS 安装脚本目前仅支持 Apple Silicon (darwin arm64)。");
}

function run(command, args, options = {}) {
  const res = spawnSync(command, args, {
    cwd: rootDir,
    encoding: "utf8",
    timeout: 120000,
    ...options,
  });
  if (res.status !== 0) {
    throw new Error(`${command} 失败：${res.stderr || res.stdout || res.error?.message || res.status}`);
  }
  return res.stdout.trim();
}

const packageOutRoot = join(rootDir, "开发维护", "工作输出", "macos-package");
const manifestPath = join(packageOutRoot, "latest-macos-package.json");
const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
const sourceApp = resolve(String(manifest.appPath ?? ""));

if (
  manifest.appId !== expectedAppId ||
  !sourceApp.startsWith(`${packageOutRoot}/`) ||
  !existsSync(join(sourceApp, "Contents", "MacOS", productName))
) {
  throw new Error("未找到有效的本地 Vatra.app 打包产物，请先运行 npm run package:macos。");
}

run("/usr/bin/codesign", ["--verify", "--deep", "--strict", sourceApp]);

const destinationApp = join("/Applications", `${productName}.app`);
const replaceRunning = process.argv.includes("--replace-running");
const listRunningBundlePids = () => {
  const psOut = run("/bin/ps", ["-axo", "pid=,comm="]);
  const pids = [];
  for (const line of psOut.split(/\r?\n/u)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const match = /^(\d+)\s+(.+)$/u.exec(trimmed);
    if (!match) continue;
    const pid = Number(match[1]);
    const comm = match[2];
    if (pid !== process.pid && comm.startsWith(`${destinationApp}/`)) {
      pids.push(pid);
    }
  }
  return pids;
};

const runningPids = listRunningBundlePids();
if (runningPids.length > 0) {
  if (!replaceRunning) {
    throw new Error("/Applications/Vatra.app 正在运行；请先退出或追加 --replace-running 再安装。");
  }
  for (const pid of runningPids) {
    try {
      process.kill(pid, "SIGTERM");
    } catch {
      // ignore already exited
    }
  }
  const deadline = Date.now() + 4000;
  while (Date.now() < deadline && listRunningBundlePids().length > 0) {
    await new Promise((r) => setTimeout(r, 150));
  }
  for (const pid of listRunningBundlePids()) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // ignore
    }
  }
}

const stamp = new Date().toISOString().replace(/[:.]/gu, "-");
const stagedDestination = join("/Applications", `.Vatra-install-${stamp}.app`);
const backupRoot = join(rootDir, "开发维护", "工作输出", "macos-install-backups", stamp);
let backupApp = null;

await rm(stagedDestination, { recursive: true, force: true });
run("/usr/bin/ditto", [sourceApp, stagedDestination]);
run("/usr/bin/codesign", ["--verify", "--deep", "--strict", stagedDestination]);

try {
  if (existsSync(destinationApp)) {
    const prevId = run("/usr/libexec/PlistBuddy", [
      "-c",
      "Print :CFBundleIdentifier",
      join(destinationApp, "Contents", "Info.plist"),
    ]);
    if (prevId !== expectedAppId) {
      throw new Error(`目标路径 ${destinationApp} 的 Bundle ID 为 ${prevId}，安全中止覆盖。`);
    }
    await mkdir(backupRoot, { recursive: true });
    backupApp = join(backupRoot, `${productName}.app`);
    await rename(destinationApp, backupApp);
  }
  await rename(stagedDestination, destinationApp);
} catch (err) {
  await rm(stagedDestination, { recursive: true, force: true }).catch(() => undefined);
  if (backupApp && existsSync(backupApp) && !existsSync(destinationApp)) {
    await rename(backupApp, destinationApp).catch(() => undefined);
  }
  throw err;
}

if (backupApp && existsSync(backupApp)) {
  await rm(backupRoot, { recursive: true, force: true }).catch(() => undefined);
}

const now = new Date();
await utimes(destinationApp, now, now);
const icnsDest = join(destinationApp, "Contents", "Resources", "Vatra.icns");
if (existsSync(icnsDest)) {
  await utimes(icnsDest, now, now).catch(() => undefined);
}
spawnSync("/usr/bin/xattr", ["-dr", "com.apple.quarantine", destinationApp], {
  cwd: rootDir,
  encoding: "utf8",
});
run(
  "/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister",
  ["-f", "-R", "-trusted", destinationApp],
  { timeout: 15000 },
);
run("/usr/bin/codesign", ["--verify", "--deep", "--strict", destinationApp]);

const result = {
  status: "VATRA_MACOS_INSTALLED",
  application: destinationApp,
  appId: expectedAppId,
  version: manifest.version,
  signing: manifest.signing,
  installedAt: now.toISOString(),
};
process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
