import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, rename } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const confirmRetire = process.argv.includes("--confirm-retire");

if (process.platform !== "darwin" || process.arch !== "arm64") {
  throw new Error("retire-viniper-and-deploy 仅支持 Apple Silicon macOS (darwin arm64)。");
}

const home = homedir();
const oldViniperApp = "/Applications/Viniper.app";
const legacyVatreApp = "/Applications/Vatre.app";
const oldAppSupportDir = join(home, "Library", "Application Support", "Viniper workstation");
const vatraApp = "/Applications/Vatra.app";
const stamp = new Date().toISOString().replace(/[:.]/gu, "-");
const backupDir = join(rootDir, "开发维护", "归档备份", `retire-viniper-${stamp}`);

function findRunningPids(appBundlePath) {
  const res = spawnSync("/bin/ps", ["-axo", "pid=,comm="], { encoding: "utf8" });
  if (res.status !== 0) return [];
  const pids = [];
  for (const line of res.stdout.split(/\r?\n/u)) {
    const m = /^\s*(\d+)\s+(.+)$/u.exec(line);
    if (!m) continue;
    const pid = Number(m[1]);
    const comm = m[2];
    if (comm.startsWith(`${appBundlePath}/`) && pid !== process.pid) {
      pids.push(pid);
    }
  }
  return pids;
}

const preflight = {
  confirmRetire,
  oldViniperAppExists: existsSync(oldViniperApp),
  oldViniperRunningPids: findRunningPids(oldViniperApp),
  legacyVatreAppExists: existsSync(legacyVatreApp),
  legacyVatreRunningPids: findRunningPids(legacyVatreApp),
  preservedUserDataDir: oldAppSupportDir,
  preservedUserDataExists: existsSync(oldAppSupportDir),
  currentVatraInstalled: existsSync(vatraApp),
  backupTargetForOldApp: existsSync(oldViniperApp) ? join(backupDir, "Viniper.app") : null,
  backupTargetForLegacyVatre: existsSync(legacyVatreApp) ? join(backupDir, "Vatre.app") : null,
};

if (!confirmRetire) {
  console.log(
    JSON.stringify(
      {
        mode: "preflight-only",
        message: "当前为只读预检模式（未做任何删除或替换）。需用户明确确认后附加 --confirm-retire 执行正式割接。",
        preflight,
      },
      null,
      2,
    ),
  );
  process.exit(0);
}

const stopAndArchive = async (bundlePath, archiveName) => {
  const running = findRunningPids(bundlePath);
  for (const pid of running) {
    try {
      process.kill(pid, "SIGTERM");
    } catch {
      // ignore
    }
  }
  const deadline = Date.now() + 4500;
  while (Date.now() < deadline && findRunningPids(bundlePath).length > 0) {
    await new Promise((r) => setTimeout(r, 150));
  }
  for (const pid of findRunningPids(bundlePath)) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // ignore
    }
  }
  if (existsSync(bundlePath)) {
    await mkdir(backupDir, { recursive: true });
    const archived = join(backupDir, archiveName);
    await rename(bundlePath, archived);
    return archived;
  }
  return null;
};

// 1-2. 以可恢复方式移出旧版 /Applications/Viniper.app 与临时 /Applications/Vatre.app（保留用户数据与工作区）
const archivedViniperApp = await stopAndArchive(oldViniperApp, "Viniper.app");
const archivedLegacyVatreApp = await stopAndArchive(legacyVatreApp, "Vatre.app");

// 3. 重新打包并安装签名版 /Applications/Vatra.app (v0.0.1)
const pkgRes = spawnSync(process.execPath, [join(rootDir, "scripts", "package-macos.mjs"), "--build"], {
  cwd: rootDir,
  stdio: "inherit",
});
if (pkgRes.status !== 0) {
  throw new Error(`打包 Vatra 失败，退出码 ${pkgRes.status}`);
}

const instRes = spawnSync(process.execPath, [join(rootDir, "scripts", "install-macos.mjs"), "--replace-running"], {
  cwd: rootDir,
  stdio: "inherit",
});
if (instRes.status !== 0) {
  throw new Error(`安装 /Applications/Vatra.app 失败，退出码 ${instRes.status}`);
}

console.log(
  JSON.stringify(
    {
      mode: "retired-and-deployed",
      archivedViniperApp,
      archivedLegacyVatreApp,
      preservedUserDataDir: oldAppSupportDir,
      deployedApp: vatraApp,
    },
    null,
    2,
  ),
);
