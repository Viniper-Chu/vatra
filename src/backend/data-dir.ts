import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

/** 应用名：Electron 主进程以 app.setName 设为同一值，userData 即 <appData>/Vatra。 */
export const VATRA_APP_NAME = "Vatra";

/**
 * Electron `app.getPath("appData")` 的同一规则（P-10 决定：以 Electron 为准）：
 * macOS ~/Library/Application Support，Windows %APPDATA%，其余 $XDG_CONFIG_HOME 或 ~/.config。
 * 独立后端与外部 stdio MCP 不经 Electron 启动时据此得到与应用相同的数据目录。
 */
function electronAppDataDir(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string {
  const home = env.HOME || homedir();
  if (platform === "darwin") return join(home, "Library", "Application Support");
  if (platform === "win32") return env.APPDATA || join(home, "AppData", "Roaming");
  return env.XDG_CONFIG_HOME?.trim() || join(home, ".config");
}

/**
 * 运行时数据目录的唯一解析（主进程、独立后端、stdio MCP 共用；主进程据此固定 Electron userData）：
 * 显式 `VATRA_DATA_DIR` 优先，否则 <appData>/Vatra。Electron 早期按 package.json 的小写包名建目录，
 * 大小写敏感卷上若只有旧的 <appData>/vatra，沿用它以免数据分叉。
 */
export function resolveDataDir(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): string {
  const explicit = env.VATRA_DATA_DIR?.trim();
  if (explicit) return explicit;
  const appData = electronAppDataDir(env, platform);
  const canonical = join(appData, VATRA_APP_NAME);
  const legacy = join(appData, VATRA_APP_NAME.toLowerCase());
  return !existsSync(canonical) && existsSync(legacy) ? legacy : canonical;
}

/**
 * 随应用分发的内置 skills/ 目录唯一解析（兼容源码态、dist/backend、打包态与 test-build/src/backend）。
 * 严禁回退信任任意外部 process.cwd()/skills，防止外部项目目录伪造内置准则或绕过只读白名单。
 */
export function resolveBundledSkillsDir(startDir: string = __dirname): string | null {
  let cur = resolve(startDir);
  for (let depth = 0; depth <= 6; depth++) {
    const pkgPath = join(cur, "package.json");
    const skillsDir = join(cur, "skills");
    if (existsSync(pkgPath) && existsSync(join(skillsDir, "AGENT.md"))) {
      try {
        const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as { name?: unknown };
        if (pkg?.name === "vatra") return skillsDir;
      } catch {
        // 忽略无效 package.json，继续向上探测
      }
    }
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return null;
}
