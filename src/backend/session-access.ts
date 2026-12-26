import { existsSync } from "node:fs";
import type { PermissionMode, SessionSummary } from "../shared/protocol";
import type { VatraDatabase } from "./db";
import { expandHomePath } from "./workspace-tools";

/**
 * 修改会话权限 / 工作目录的唯一入口（界面 RPC 与跨会话 MCP 共用）：
 * 沙盒副本期间禁止换目录、目标目录必须存在；权限或生效目录变化时清空已授予的工具批准。
 */
export function updateSessionAccessChecked(
  deps: { db: VatraDatabase; resetToolApprovals(sessionId: string): void },
  current: SessionSummary,
  patch: { permissionMode?: PermissionMode; workspaceDir?: string | null },
  runningIds: ReadonlySet<string>,
): SessionSummary | undefined {
  if (patch.workspaceDir !== undefined && current.sandboxPath) {
    throw new Error("当前会话正处于安全副本沙盒中，请先同步或丢弃副本后再更换目录。");
  }
  const expandedDir = typeof patch.workspaceDir === "string" ? expandHomePath(patch.workspaceDir.trim()) : patch.workspaceDir;
  if (expandedDir && !existsSync(expandedDir)) {
    throw new Error("指定的本地目录不存在，请重新选择。");
  }
  const updated = deps.db.updateSessionAccess(
    current.id,
    patch.workspaceDir !== undefined ? { ...patch, workspaceDir: expandedDir } : patch,
    runningIds,
  );
  if (
    updated &&
    (current.permissionMode !== updated.permissionMode || current.effectiveWorkspaceDir !== updated.effectiveWorkspaceDir)
  ) {
    deps.resetToolApprovals(current.id);
  }
  return updated;
}
