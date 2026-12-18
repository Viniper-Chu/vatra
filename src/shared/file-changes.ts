import { safeJsonParseObj } from "./path-utils";
import type { ToolCallRecord, WorkspaceCheckpoint } from "./protocol";
import { FILE_MUTATE_TOOLS } from "./tool-taxonomy";

/**
 * 「本轮 / 本会话改了哪些文件」的唯一推导实现。
 * 数据源两路：工作区检查点（权威，含逐文件增删行）与已完成的文件改写类工具调用（检查点未覆盖时兜底）。
 */
export interface ChangedFileSummary {
  path: string;
  action: "created" | "modified" | "deleted";
  added: number;
  removed: number;
  diffPatch?: string;
}

/** 已完成的文件改写类工具调用所写入的路径；非此类调用或无路径时返回 null。 */
export function mutatedFilePath(tc: ToolCallRecord): string | null {
  if (tc.status !== "completed" || !FILE_MUTATE_TOOLS.has(tc.name)) return null;
  const args = safeJsonParseObj(tc.argsJson);
  const raw = tc.filePath || (typeof args.path === "string" ? args.path : "");
  return raw.trim() || null;
}

/** 文件改写类工具调用的动作：优先后端回填的 fileActionKind，否则 write_file 视为新建。 */
export function mutationAction(tc: ToolCallRecord): "created" | "modified" {
  return tc.fileActionKind ?? (tc.name === "write_file" ? "created" : "modified");
}

/**
 * 合并检查点与工具调用得到按路径去重的变更清单（保持首次出现顺序）。
 * - 同一路径多个检查点：增删行累加，曾为 created 则保持 created；
 * - 工具调用只补充检查点未覆盖的路径（取首次调用的 diffStat），已有路径仅更新为最新 diffPatch。
 */
export function collectChangedFiles(
  checkpoints: readonly WorkspaceCheckpoint[],
  toolCalls: Iterable<ToolCallRecord>,
): ChangedFileSummary[] {
  const byPath = new Map<string, ChangedFileSummary>();
  for (const cp of checkpoints) {
    for (const f of cp.files) {
      const prev = byPath.get(f.relativePath);
      byPath.set(f.relativePath, {
        path: f.relativePath,
        action: prev?.action === "created" ? "created" : f.action,
        added: (prev?.added ?? 0) + f.addedLines,
        removed: (prev?.removed ?? 0) + f.removedLines,
        diffPatch: prev?.diffPatch,
      });
    }
  }
  for (const tc of toolCalls) {
    const path = mutatedFilePath(tc);
    if (!path) continue;
    const existing = byPath.get(path);
    if (existing) {
      if (tc.diffPatch) byPath.set(path, { ...existing, diffPatch: tc.diffPatch });
      continue;
    }
    byPath.set(path, {
      path,
      action: mutationAction(tc),
      added: tc.diffStat?.added ?? 0,
      removed: tc.diffStat?.removed ?? 0,
      diffPatch: tc.diffPatch,
    });
  }
  return [...byPath.values()];
}
