import { existsSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";

/** 用户级 Python 的 bin 目录（优先于系统 Python；见任务池 P-1/P-3 待决）。 */
export function userPythonBinDirs(): string[] {
  const home = homedir();
  if (!home) return [];
  return [join(home, ".local", "share", "python-default-3.14", "bin"), join(home, ".local", "bin")];
}

/** 用户级 TeX Live（~/.local/share/texlive/<年份>）的 bin 目录，新年份优先；目录不存在或不可读时为空。 */
export function userTexliveBinDirs(): string[] {
  const home = homedir();
  if (!home) return [];
  const texliveRoot = join(home, ".local", "share", "texlive");
  if (!existsSync(texliveRoot)) return [];
  try {
    const years = readdirSync(texliveRoot)
      .filter((d) => /^\d{4}$/u.test(d))
      .sort()
      .reverse();
    return years.flatMap((yr) => [
      join(texliveRoot, yr, "bin", "universal-darwin"),
      join(texliveRoot, yr, "bin", "aarch64-darwin"),
    ]);
  } catch {
    return [];
  }
}

/**
 * 在 macOS Finder / Dock GUI 拉起应用时，系统默认仅提供极简 PATH（缺少 Homebrew、TeXLive 与本地 Python）。
 * 动态检测常用工具目录并将存在且尚未包含的目录前置到 PATH（零硬编码私人用户名目录）。
 */
export function hydrateMacGuiPath(baseEnv: NodeJS.ProcessEnv = process.env): string {
  const currentRaw = String(baseEnv.PATH ?? "");
  if (process.platform !== "darwin") {
    return currentRaw;
  }

  const home = homedir();
  const candidates: string[] = [];

  if (home) {
    candidates.push(...userPythonBinDirs());
    candidates.push(...userTexliveBinDirs());
  }

  candidates.push(
    "/opt/homebrew/bin",
    "/opt/homebrew/sbin",
    "/usr/local/bin",
    "/Library/TeX/texbin",
    "/usr/bin",
    "/bin",
    "/usr/sbin",
    "/sbin",
  );

  const existingParts = currentRaw
    .split(delimiter)
    .map((p) => p.trim())
    .filter(Boolean);
  const seen = new Set<string>(existingParts);
  const prepended: string[] = [];

  for (const dir of candidates) {
    if (seen.has(dir)) continue;
    if (existsSync(dir)) {
      seen.add(dir);
      prepended.push(dir);
    }
  }

  return [...prepended, ...existingParts].join(delimiter);
}

/** 检测本机是否安装 cua-driver CLI 可执行文件（用于预置 MCP 条目与无障碍自动化）。 */
export function resolveLocalCuaDriverBinary(): string | null {
  const candidates: string[] = [];
  const home = homedir();
  if (home) {
    candidates.push(join(home, ".local", "bin", "cua-driver"));
  }
  candidates.push("/Applications/CuaDriver.app/Contents/MacOS/cua-driver");
  for (const dir of (process.env.PATH ?? "").split(":").filter(Boolean)) {
    candidates.push(join(dir, "cua-driver"));
  }
  for (const cand of candidates) {
    try {
      if (cand && existsSync(cand) && statSync(cand).isFile()) {
        return cand;
      }
    } catch {
      // ignore
    }
  }
  return null;
}
