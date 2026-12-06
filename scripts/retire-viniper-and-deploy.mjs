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
const oldAppSupportDir = join(home, "Library", "Application Support", "Viniper workstation");
const vatreApp = "/Applications/Vatre.app";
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
  preservedUserDataDir: oldAppSupportDir,
  preservedUserDataExists: existsSync(oldAppSupportDir),
  currentVatreInstalled: existsSync(vatreApp),
  backupTargetForOldApp: existsSync(oldViniperApp) ? join(backupDir, "Viniper.app") : null,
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

// 1. 仅退出旧版 Viniper.app 进程，绝对保留旧版 Application Support 用户数据与凭据
if (preflight.oldViniperRunningPids.length > 0) {
  for (const pid of preflight.oldViniperRunningPids) {
    try {
      process.kill(pid, "SIGTERM");
    } catch {
      // ignore
    }
  }
  const deadline = Date.now() + 4500;
  while (Date.now() < deadline && findRunningPids(oldViniperApp).length > 0) {
    await new Promise((r) => setTimeout(r, 150));
  }
  for (const pid of findRunningPids(oldViniperApp)) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // ignore
    }
  }
}

// 2. 以可恢复方式移出旧版 /Applications/Viniper.app（不误删用户数据与工作区）
let archivedViniperApp = null;
if (existsSync(oldViniperApp)) {
  await mkdir(backupDir, { recursive: true });
  archivedViniperApp = join(backupDir, "Viniper.app");
  await rename(oldViniperApp, archivedViniperApp);
}

// 3. 重新打包并安装签名版 /Applications/Vatre.app (v0.0.1)
const pkgRes = spawnSync(process.execPath, [join(rootDir, "scripts", "package-macos.mjs"), "--build"], {
  cwd: rootDir,
  stdio: "inherit",
});
if (pkgRes.status !== 0) {
  throw new Error(`打包 Vatre 失败，退出码 ${pkgRes.status}`);
}

const instRes = spawnSync(process.execPath, [join(rootDir, "scripts", "install-macos.mjs"), "--replace-running"], {
  cwd: rootDir,
  stdio: "inherit",
});
if (instRes.status !== 0) {
  throw new Error(`安装 /Applications/Vatre.app 失败，退出码 ${instRes.status}`);
}

console.log(
  JSON.stringify(
    {
      mode: "retired-and-deployed",
      archivedViniperApp,
      preservedUserDataDir: oldAppSupportDir,
      deployedApp: vatreApp,
    },
    null,
    2,
  ),
);
