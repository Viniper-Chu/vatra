import { ingestAttachment } from "../attachment-parser";
import { commitGitChanges, inspectGitFileDiff, inspectGitStatus } from "../git-ops";
import { searchLocalQuestionBank } from "../question-bank";
import { applyShuyanqiaoRepair, normalizeWithShuyanqiao } from "../shuyanqiao-bridge";
import { transcribeOfflineWavBase64 } from "../voice-transcribe";
import { handleWorkspaceFileAction, handleWorkspaceSearchFiles } from "../workspace-file-ops";
import type { RpcContext, RpcHandlerTable } from "./context";

/** Git 操作根目录：优先会话生效的工作区，其次调用方显式传入的目录。 */
function gitRootFor(ctx: RpcContext, p: { sessionId?: string | null; workspaceDir?: string | null }): string | null | undefined {
  const sessDir = p.sessionId
    ? ctx.db.getSessionSummary(p.sessionId, ctx.runs.runningSessionIds())?.effectiveWorkspaceDir
    : null;
  return sessDir ?? p.workspaceDir;
}

export const workspaceHandlers = {
  "attachments.ingest": async (ctx, p) => {
    return (await ingestAttachment(ctx.db.dataDir, p));
  },

  "questionBank.search": (ctx, p) => {
    const runningIds = ctx.runs.runningSessionIds();
    const session = p.sessionId ? ctx.db.getSessionSummary(p.sessionId, runningIds) : undefined;
    const wsDir = p.workspaceDir ?? session?.effectiveWorkspaceDir ?? null;
    const dirs = [
      ...ctx.db.getSettings().questionBankDirs,
      ...(wsDir ? [wsDir] : []),
    ];
    return searchLocalQuestionBank({
      query: p.query,
      dirs,
      limit: p.limit,
    });
  },

  "workspace.searchFiles": (ctx, p) => {
    const runningIds = ctx.runs.runningSessionIds();
    return handleWorkspaceSearchFiles(ctx.db, runningIds, p);
  },

  "workspace.fileAction": async (ctx, p) => {
    const runningIds = ctx.runs.runningSessionIds();
    return (await handleWorkspaceFileAction(ctx.db, runningIds, p));
  },

  "shuyanqiao.normalize": async (ctx, p) => {
    const shuyan = ctx.db.listMcpServers().find((s) => s.builtinId === "vatra-shuyanqiao");
    return (await normalizeWithShuyanqiao({
      text: p.text,
      mode: p.mode,
      endpointUrl: p.endpointUrl ?? shuyan?.url,
    }));
  },

  "shuyanqiao.applyRepair": async (ctx, p) => {
    return (await applyShuyanqiaoRepair({
      db: ctx.db,
      sessionId: p.sessionId,
      artifactId: p.artifactId,
      repairedText: p.repairedText,
      targetWriteback: p.targetWriteback,
    }));
  },

  "voice.transcribe": async (_ctx, p) => {
    return (await transcribeOfflineWavBase64(p.wavBase64));
  },

  "git.status": (ctx, params) => {
    const p = params ?? {};
    return inspectGitStatus(gitRootFor(ctx, p) ?? null);
  },

  "git.diff": (ctx, p) => {
    const root = gitRootFor(ctx, p);
    if (!root) throw new Error("当前会话尚未绑定本地 Git 目录。");
    return inspectGitFileDiff(root, p.relativePath);
  },

  "git.commit": (ctx, p) => {
    const root = gitRootFor(ctx, p);
    if (!root) throw new Error("当前会话尚未绑定本地 Git 目录。");
    return commitGitChanges({ workspaceRoot: root, message: p.message, paths: p.paths });
  },
} satisfies Partial<RpcHandlerTable>;
