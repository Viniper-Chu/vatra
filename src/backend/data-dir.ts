import { homedir } from "node:os";
import { join } from "node:path";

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
 * 运行时数据目录的唯一解析：显式 `VATRA_DATA_DIR` 优先；Electron 主进程传入 userData；
 * 其余进程按 Electron 同一规则推导。
 */
export function resolveDataDir(
  electronUserData?: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string {
  return env.VATRA_DATA_DIR?.trim() || electronUserData || join(electronAppDataDir(env, platform), VATRA_APP_NAME);
}
