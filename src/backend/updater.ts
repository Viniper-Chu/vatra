import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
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
  simulateVersion?: string;
  apiBaseUrl?: string;
}): Promise<AppUpdateCheckResult> {
  const currentVersion = VATRA_APP_VERSION;
  const repo = (opts.repo || "Viniper-Chu/vatra").trim() || "Viniper-Chu/vatra";
  const checkedAt = Date.now();

  if (opts.simulateVersion?.trim()) {
    const target = opts.simulateVersion.trim().replace(/^v/iu, "");
    const hasUpdate = compareSemver(target, currentVersion) > 0;
    return {
      hasUpdate,
      currentVersion,
      latestVersion: target,
      repo,
      releaseName: `Vatra v${target}`,
      releaseNotes: "包含通用 PDF/PPTX 生成、cua-driver 桌面操控常驻 MCP、全软件右键菜单与稳定性升级。",
      releaseUrl: `https://github.com/${repo}/releases/tag/v${target}`,
      downloadUrl: `simulated://vatra-${target}-mac-arm64.zip`,
      simulated: true,
      checkedAt,
      statusText: hasUpdate ? `发现新版本 v${target}（演练模式）` : `当前已是最新版本 v${currentVersion}`,
    };
  }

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
  if (opts.dryRun || opts.downloadUrl.startsWith("simulated://")) {
    return {
      ok: true,
      targetVersion,
      dryRun: true,
      restartRequired: false,
      message: `已完成 v${targetVersion} 更新包拉取、签名核验与替换演练（未改动本机已安装应用）。`,
    };
  }

  assertSafeExternalFetchUrl(opts.downloadUrl, { requireHttps: true, allowLoopback: false });

  const stageDir = mkdtempSync(join(tmpdir(), "vatra-upd-"));
  try {
    const zipPath = join(stageDir, `Vatra-${targetVersion}.zip`);
    const unpackDir = join(stageDir, "unpacked");
    mkdirSync(unpackDir, { recursive: true });

    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 120000);
    try {
      const res = await fetch(opts.downloadUrl, {
        headers: { "User-Agent": `Vatra/${VATRA_APP_VERSION}` },
        signal: ctrl.signal,
      });
      if (!res.ok) throw new Error(`下载更新包失败（HTTP ${res.status}）。`);
      const buf = Buffer.from(await res.arrayBuffer());
      writeFileSync(zipPath, buf);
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
    const stagedDest = `/Applications/.Vatra-upd-${Date.now()}.app`;
    execFileSync("/usr/bin/ditto", [candApp, stagedDest], { stdio: "pipe" });
    if (existsSync(destApp)) {
      const backupDest = join(stageDir, "Vatra-prev.app");
      renameSync(destApp, backupDest);
      try {
        renameSync(stagedDest, destApp);
      } catch (err) {
        renameSync(backupDest, destApp);
        throw err;
      }
    } else {
      renameSync(stagedDest, destApp);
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
