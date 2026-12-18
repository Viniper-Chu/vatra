import { join } from "node:path";

/** 测试临时数据唯一根目录（AGENTS.md：统一放在 `开发维护/运行残留/`，已被 .gitignore 排除）。 */
export const SCRATCH_ROOT = join(process.cwd(), "开发维护", "运行残留");

/** 本次运行独占的临时目录路径（仅拼路径，不创建）。 */
export function scratchPath(name: string): string {
  return join(SCRATCH_ROOT, `${name}-${Date.now()}`);
}
