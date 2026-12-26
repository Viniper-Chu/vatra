import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_APP_SETTINGS,
  VATRA_APP_VERSION,
  type AppUpdateCheckResult,
  type AppUpdateInstallResult,
} from "../shared/protocol";
import { assertSafeExternalFetchUrl } from "./net-policy";

export function compareSemver(a: string, b: string): number {
  const parse = (raw: string) => {
    const clean = raw.trim().replace(/^v/iu, "").split("-")[0] ?? "0.0.0";
    const parts = clean.split(".").map((n) => Math.max(0, Number.parseInt(n, 10) || 0));
    return [parts[0] ?? 0, parts[1] ?? 0, parts[2] ?? 0] as const;
  };
  const pa = parse(a);
  const pb = parse(b);
  for (let i = 0; i < 3; i += 1) {
    if (pa[i]! > pb[i]!) return 1;
    if (pa[i]! < pb[i]!) return -1;
  }
  return 0;
}

export async function checkAppUpdate(opts: {
  repo: string;
  apiBaseUrl?: string;
}): Promise<AppUpdateCheckResult> {
  const currentVersion = VATRA_APP_VERSION;
  const repo = (opts.repo ?? "").trim() || DEFAULT_APP_SETTINGS.updateRepo;
  const checkedAt = Date.now();

  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/u.test(repo)) {
    return {
      hasUpdate: false,
      currentVersion,
      latestVersion: currentVersion,
      repo,
      checkedAt,
      statusText: `当前版本 v${currentVersion}（仓库格式应为 owner/repo）`,
    };
  }

  const base = (opts.apiBaseUrl?.trim() || "https://api.github.com").replace(/\/+$/u, "");
  assertSafeExternalFetchUrl(base, {
    requireHttps: !opts.apiBaseUrl?.trim(),
    allowLoopback: Boolean(opts.apiBaseUrl?.trim()),
  });
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 6000);
  try {
    const res = await fetch(`${base}/repos/${repo}/releases/latest`, {
      method: "GET",
      headers: {
        Accept: "application/vnd.github+json",
        "User-Agent": `Vatra/${currentVersion}`,
      },
      signal: ctrl.signal,
    });
    if (res.status === 404) {
      return {
        hasUpdate: false,
        currentVersion,
        latestVersion: currentVersion,
        repo,
        checkedAt,
        statusText: `当前已是最新版本 v${currentVersion}（远端尚未发布 Release）`,
      };
    }
    if (!res.ok) {
      return {
        hasUpdate: false,
        currentVersion,
        latestVersion: currentVersion,
        repo,
        checkedAt,
        statusText: `当前版本 v${currentVersion}（远端检测返回 HTTP ${res.status}）`,
      };
    }

    const payload = (await res.json()) as {
      tag_name?: string;
      name?: string;
      body?: string;
      html_url?: string;
      assets?: Array<{ name?: string; browser_download_url?: string }>;
    };
    const latestVersion = String(payload.tag_name ?? currentVersion).trim().replace(/^v/iu, "") || currentVersion;
    const assets = Array.isArray(payload.assets) ? payload.assets : [];
    const zipAsset =
      assets.find((a) => typeof a.name === "string" && /mac|arm64|darwin/iu.test(a.name) && a.name.endsWith(".zip")) ??
      assets.find((a) => typeof a.name === "string" && a.name.endsWith(".zip"));
    const hasUpdate = compareSemver(latestVersion, currentVersion) > 0;

    return {
      hasUpdate,
      currentVersion,
      latestVersion,
      repo,
      ...(payload.name ? { releaseName: payload.name } : {}),
      ...(payload.body ? { releaseNotes: payload.body } : {}),
      ...(payload.html_url ? { releaseUrl: payload.html_url } : {}),
      ...(zipAsset?.browser_download_url ? { downloadUrl: zipAsset.browser_download_url } : {}),
      checkedAt,
      statusText: hasUpdate
        ? `发现新版本 v${latestVersion}（当前 v${currentVersion}）`
        : `当前已是最新版本 v${currentVersion}`,
    };
  } catch {
    return {
      hasUpdate: false,
      currentVersion,
      latestVersion: currentVersion,
      repo,
      checkedAt,
      statusText: `当前版本 v${currentVersion}（暂未连接到 GitHub 更新源）`,
    };
  } finally {
    clearTimeout(timer);
  }
}

export async function installAppUpdate(opts: {
  downloadUrl: string;
  targetVersion: string;
  dryRun?: boolean;
}): Promise<AppUpdateInstallResult> {
  const targetVersion = opts.targetVersion.trim().replace(/^v/iu, "") || VATRA_APP_VERSION;
  if (opts.dryRun) {
    return {
      ok: true,
      targetVersion,
      dryRun: true,
      restartRequired: false,
      message: `已完成 v${targetVersion} 更新参数演练（未下载或安装）。`,
    };
  }

  assertSafeExternalFetchUrl(opts.downloadUrl, { requireHttps: true, allowLoopback: false });

  const stageDir = mkdtempSync(join(tmpdir(), "vatra-upd-"));
  try {
    const zipPath = join(stageDir, `Vatra-${targetVersion}.zip`);
    const unpackDir = join(stageDir, "unpacked");
    mkdirSync(unpackDir, { recursive: true });

    const MAX_UPDATE_BYTES = 350 * 1024 * 1024;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 120000);
    try {
      let currentUrl = opts.downloadUrl;
      let res: Response | null = null;
      for (let hop = 0; hop < 6; hop += 1) {
        assertSafeExternalFetchUrl(currentUrl, { requireHttps: true, allowLoopback: false });
        const attempt = await fetch(currentUrl, {
          headers: { "User-Agent": `Vatra/${VATRA_APP_VERSION}` },
          redirect: "manual",
          signal: ctrl.signal,
        });
        if (attempt.status >= 300 && attempt.status < 400) {
          const loc = attempt.headers.get("location");
          await attempt.body?.cancel().catch(() => undefined);
          if (!loc) throw new Error("更新包重定向缺少 Location 头。");
          currentUrl = new URL(loc, currentUrl).toString();
          continue;
        }
        res = attempt;
        break;
      }
      if (!res) throw new Error("更新包重定向次数过多。");
      if (!res.ok) throw new Error(`下载更新包失败（HTTP ${res.status}）。`);
      const declaredLen = Number(res.headers.get("content-length") ?? "0");
      if (Number.isFinite(declaredLen) && declaredLen > MAX_UPDATE_BYTES) {
        throw new Error("更新包体积超出安全上限（350 MB）。");
      }
      const reader = res.body?.getReader();
      if (!reader) {
        const buf = Buffer.from(await res.arrayBuffer());
        if (buf.byteLength > MAX_UPDATE_BYTES) throw new Error("更新包体积超出安全上限（350 MB）。");
        writeFileSync(zipPath, buf);
      } else {
        const chunks: Uint8Array[] = [];
        let total = 0;
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (!value) continue;
          total += value.byteLength;
          if (total > MAX_UPDATE_BYTES) {
            await reader.cancel().catch(() => undefined);
            throw new Error("更新包体积超出安全上限（350 MB）。");
          }
          chunks.push(value);
        }
        writeFileSync(zipPath, Buffer.concat(chunks));
      }
    } finally {
      clearTimeout(timer);
    }

    execFileSync("/usr/bin/ditto", ["-x", "-k", zipPath, unpackDir], { stdio: "pipe" });
    const candApp = join(unpackDir, "Vatra.app");
    if (!existsSync(join(candApp, "Contents", "MacOS", "Vatra"))) {
      throw new Error("更新压缩包内未找到有效的 Vatra.app。");
    }

    const bundleId = execFileSync(
      "/usr/libexec/PlistBuddy",
      ["-c", "Print :CFBundleIdentifier", join(candApp, "Contents", "Info.plist")],
      { encoding: "utf8" },
    ).trim();
    if (bundleId !== "app.vatra.desktop") {
      throw new Error(`更新包 Bundle ID (${bundleId}) 与 Vatra 不匹配，已中止替换。`);
    }
    execFileSync("/usr/bin/codesign", ["--verify", "--deep", "--strict", candApp], { stdio: "pipe" });

    const destApp = "/Applications/Vatra.app";
    const readTeamId = (appPath: string): string => {
      try {
        const res = spawnSync("/usr/bin/codesign", ["-dv", "--verbose=2", appPath], {
          encoding: "utf8",
          stdio: ["ignore", "pipe", "pipe"],
        });
        const combined = `${res.stderr ?? ""}\n${res.stdout ?? ""}`;
        return /^TeamIdentifier=(.+)$/mu.exec(combined)?.[1]?.trim() ?? "";
      } catch {
        return "";
      }
    };
    if (existsSync(destApp)) {
      const oldTeam = readTeamId(destApp);
      const newTeam = readTeamId(candApp);
      if (oldTeam && oldTeam !== "not set" && oldTeam !== newTeam) {
        throw new Error(`更新包签名团队（${newTeam || "未签名"}）与现行应用（${oldTeam}）不一致，已中止替换。`);
      }
    }

    const stagedDest = `/Applications/.Vatra-upd-${Date.now()}.app`;
    execFileSync("/usr/bin/ditto", [candApp, stagedDest], { stdio: "pipe" });
    try {
      if (existsSync(destApp)) {
        const backupDest = `/Applications/.Vatra-prev-${Date.now()}.app`;
        try {
          renameSync(destApp, backupDest);
        } catch {
          cpSync(destApp, backupDest, { recursive: true, verbatimSymlinks: true });
          rmSync(destApp, { recursive: true, force: true });
        }
        try {
          renameSync(stagedDest, destApp);
          rmSync(backupDest, { recursive: true, force: true });
        } catch (err) {
          renameSync(backupDest, destApp);
          throw err;
        }
      } else {
        renameSync(stagedDest, destApp);
      }
    } finally {
      if (existsSync(stagedDest)) rmSync(stagedDest, { recursive: true, force: true });
    }

    return {
      ok: true,
      targetVersion,
      dryRun: false,
      restartRequired: true,
      message: `已将 Vatra v${targetVersion} 安装到 /Applications/Vatra.app，请重新打开应用以切换新版本。`,
    };
  } finally {
    rmSync(stageDir, { recursive: true, force: true });
  }
}
