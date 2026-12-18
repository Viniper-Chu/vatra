import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import type { ProjectIconKind } from "../../shared/protocol";
import { previewCheckpoint, restoreCheckpoint } from "../checkpoint-store";
import { exportSessionMarkdown, exportSessionPdf } from "../session-exporter";
import { cleanupSandboxWorktree, enableSandbox, inspectSandbox, resolveSandbox } from "../worktree-sandbox";
import type { RpcHandlerTable } from "./context";
import {
  pickDefaultSelection,
  resolveAllLocalStatuses,
  resolveValidatedModelSelection,
} from "./model-selection";

export const sessionHandlers = {
  "projects.create": (ctx, p) => {
    const name = p.name?.trim();
    if (!name) throw new Error("项目名称不能为空。");
    const folderPath = p.folderPath?.trim() ? p.folderPath.trim() : null;
    return ctx.db.createProject({
      id: `proj_${randomUUID().slice(0, 8)}`,
      name,
      folderPath,
      customInstructions: p.customInstructions ?? "",
      iconKind: p.iconKind,
    });
  },

  "projects.update": (ctx, p) => {
    const patch: {
      name?: string;
      folderPath?: string | null;
      collapsed?: boolean;
      customInstructions?: string;
      iconKind?: ProjectIconKind;
    } = {};
    if (p.name !== undefined) {
      const trimmed = p.name.trim();
      if (!trimmed) throw new Error("项目名称不能为空。");
      patch.name = trimmed;
    }
    if (p.folderPath !== undefined) {
      patch.folderPath = p.folderPath?.trim() ? p.folderPath.trim() : null;
    }
    if (p.collapsed !== undefined) {
      patch.collapsed = p.collapsed;
    }
    if (p.customInstructions !== undefined) {
      patch.customInstructions = p.customInstructions;
    }
    if (p.iconKind !== undefined) {
      patch.iconKind = p.iconKind;
    }
    const updated = ctx.db.updateProject(p.projectId, patch);
    if (!updated) throw new Error("项目不存在。");
    return updated;
  },

  "projects.delete": (ctx, p) => {
    const runningIds = ctx.runs.runningSessionIds();
    ctx.db.deleteProject(p.projectId);
    return {
      deletedId: p.projectId,
      sessions: ctx.db.listSessions(runningIds),
    };
  },

  "projects.reorder": (ctx, p) => {
    return ctx.db.reorderProjects(p.projectIds ?? []);
  },

  "sessions.create": async (ctx, p) => {
    const settings = ctx.db.getSettings();
    const connections = ctx.db.listConnections();
    const statuses = await resolveAllLocalStatuses(connections);
    const fallback = pickDefaultSelection(connections, statuses);
    const single = resolveValidatedModelSelection(ctx, p.connectionId, p.modelId, p.reasoningEffort, fallback);
    const planner = resolveValidatedModelSelection(
      ctx,
      p.plannerConnectionId ?? settings.defaultPlannerConnectionId,
      p.plannerModelId ?? settings.defaultPlannerModelId,
      p.plannerReasoningEffort ?? settings.defaultPlannerEffort,
      {
        ...single,
        reasoningEffort: "high",
      },
    );
    const executor = resolveValidatedModelSelection(
      ctx,
      p.executorConnectionId ?? settings.defaultExecutorConnectionId,
      p.executorModelId ?? settings.defaultExecutorModelId,
      p.executorReasoningEffort ?? settings.defaultExecutorEffort,
      single,
    );

    const validProjectId = p.projectId && ctx.db.getProject(p.projectId) ? p.projectId : null;
    const targetComboId =
      p.comboId !== undefined ? p.comboId : settings.defaultComboId;
    const activeCombo = targetComboId ? ctx.db.getModelCombo(targetComboId) : undefined;
    const summary = ctx.db.createSession({
      id: `sess_${randomUUID()}`,
      title: "新对话",
      connectionId: single.connectionId,
      modelId: single.modelId,
      reasoningEffort: single.reasoningEffort,
      dualModelEnabled: activeCombo ? true : (p.dualModelEnabled ?? settings.defaultDualModelEnabled),
      comboId: activeCombo ? activeCombo.id : null,
      plannerConnectionId: activeCombo ? activeCombo.plannerConnectionId : planner.connectionId,
      plannerModelId: activeCombo ? activeCombo.plannerModelId : planner.modelId,
      plannerReasoningEffort: activeCombo ? activeCombo.plannerEffort : planner.reasoningEffort,
      executorConnectionId: activeCombo ? activeCombo.executorConnectionId : executor.connectionId,
      executorModelId: activeCombo ? activeCombo.executorModelId : executor.modelId,
      executorReasoningEffort: activeCombo ? activeCombo.executorEffort : executor.reasoningEffort,
      projectId: validProjectId,
      permissionMode: p.permissionMode,
      workspaceDir: p.workspaceDir ?? null,
    });
    return {
      summary,
      messages: [],
      allMessages: [],
      queuedMessages: [],
      checkpoints: [],
      artifacts: [],
      pendingApproval: null,
      pendingQuestion: null,
    };
  },

  "sessions.get": (ctx, p) => {
    const runningIds = ctx.runs.runningSessionIds();
    const detail = ctx.db.getSessionDetail(p.sessionId, runningIds);
    if (!detail) throw new Error("会话不存在或已被删除。");
    detail.pendingApproval = ctx.runs.getPendingApproval(p.sessionId);
    detail.pendingQuestion = ctx.runs.getPendingQuestion(p.sessionId);
    return detail;
  },

  "sessions.rename": (ctx, p) => {
    const runningIds = ctx.runs.runningSessionIds();
    const title = p.title.trim();
    if (!title) throw new Error("会话名称不能为空。");
    const summary = ctx.db.renameSession(p.sessionId, title, runningIds);
    if (!summary) throw new Error("会话不存在。");
    return summary;
  },

  "sessions.delete": async (ctx, p) => {
    const runningIds = ctx.runs.runningSessionIds();
    if (ctx.runs.isRunning(p.sessionId)) {
      throw new Error("当前会话仍在运行，请先停止生成后再删除。");
    }
    const existing = ctx.db.getSessionSummary(p.sessionId, runningIds);
    if (existing?.sandboxPath) {
      await cleanupSandboxWorktree({
        sandboxPath: existing.sandboxPath,
        sandboxBaseDir: existing.sandboxBaseDir,
        sandboxBranch: existing.sandboxBranch,
        dataDir: ctx.db.dataDir,
        sessionId: existing.id,
      }).catch(() => undefined);
    }
    ctx.db.deleteSession(p.sessionId);
    return { deletedId: p.sessionId };
  },

  "sessions.updateModel": (ctx, p) => {
    const runningIds = ctx.runs.runningSessionIds();
    const existing = ctx.db.getSessionSummary(p.sessionId, runningIds);
    if (!existing) throw new Error("会话不存在。");

    const patch: Parameters<typeof ctx.db.updateSessionModel>[1] = {};
    if (p.comboId !== undefined) {
      if (p.comboId === null) {
        patch.comboId = null;
        if (p.dualModelEnabled === undefined) patch.dualModelEnabled = false;
      } else {
        const combo = ctx.db.getModelCombo(p.comboId);
        if (!combo) throw new Error("所选模型组合不存在或已被删除。");
        patch.comboId = combo.id;
        patch.dualModelEnabled = true;
        patch.plannerConnectionId = combo.plannerConnectionId;
        patch.plannerModelId = combo.plannerModelId;
        patch.plannerReasoningEffort = combo.plannerEffort;
        patch.executorConnectionId = combo.executorConnectionId;
        patch.executorModelId = combo.executorModelId;
        patch.executorReasoningEffort = combo.executorEffort;
      }
    }
    if (p.dualModelEnabled !== undefined) {
      patch.dualModelEnabled = p.dualModelEnabled;
    }
    if (p.connectionId !== undefined || p.modelId !== undefined || p.reasoningEffort !== undefined) {
      const nextSingle = resolveValidatedModelSelection(
        ctx,
        p.connectionId,
        p.modelId,
        p.reasoningEffort,
        {
          connectionId: existing.connectionId,
          modelId: existing.modelId,
          reasoningEffort: existing.reasoningEffort,
        },
        true,
      );
      patch.connectionId = nextSingle.connectionId;
      patch.modelId = nextSingle.modelId;
      patch.reasoningEffort = nextSingle.reasoningEffort;
    }
    if (
      p.plannerConnectionId !== undefined ||
      p.plannerModelId !== undefined ||
      p.plannerReasoningEffort !== undefined
    ) {
      const nextPlanner = resolveValidatedModelSelection(
        ctx,
        p.plannerConnectionId,
        p.plannerModelId,
        p.plannerReasoningEffort,
        {
          connectionId: existing.plannerConnectionId,
          modelId: existing.plannerModelId,
          reasoningEffort: existing.plannerReasoningEffort,
        },
        true,
      );
      patch.plannerConnectionId = nextPlanner.connectionId;
      patch.plannerModelId = nextPlanner.modelId;
      patch.plannerReasoningEffort = nextPlanner.reasoningEffort;
    }
    if (
      p.executorConnectionId !== undefined ||
      p.executorModelId !== undefined ||
      p.executorReasoningEffort !== undefined
    ) {
      const nextExecutor = resolveValidatedModelSelection(
        ctx,
        p.executorConnectionId,
        p.executorModelId,
        p.executorReasoningEffort,
        {
          connectionId: existing.executorConnectionId,
          modelId: existing.executorModelId,
          reasoningEffort: existing.executorReasoningEffort,
        },
        true,
      );
      patch.executorConnectionId = nextExecutor.connectionId;
      patch.executorModelId = nextExecutor.modelId;
      patch.executorReasoningEffort = nextExecutor.reasoningEffort;
    }

    const summary = ctx.db.updateSessionModel(p.sessionId, patch, runningIds);
    if (!summary) throw new Error("会话不存在。");
    return summary;
  },

  "sessions.updateAccess": (ctx, p) => {
    const runningIds = ctx.runs.runningSessionIds();
    const current = ctx.db.getSessionSummary(p.sessionId, runningIds);
    if (!current) throw new Error("会话不存在。");
    if (p.workspaceDir !== undefined && current.sandboxPath) {
      throw new Error("当前会话正处于安全副本沙盒中，请先同步或丢弃副本后再更换目录。");
    }
    if (p.workspaceDir && !existsSync(p.workspaceDir)) {
      throw new Error("指定的本地目录不存在，请重新选择。");
    }
    const updated = ctx.db.updateSessionAccess(
      p.sessionId,
      { permissionMode: p.permissionMode, workspaceDir: p.workspaceDir },
      runningIds,
    );
    if (!updated) throw new Error("会话不存在。");
    if (current.permissionMode !== updated.permissionMode || current.effectiveWorkspaceDir !== updated.effectiveWorkspaceDir) {
      ctx.runs.resetToolApprovals(p.sessionId);
    }
    return updated;
  },

  "sessions.updateWorkflow": (ctx, p) => {
    const runningIds = ctx.runs.runningSessionIds();
    const updated = ctx.db.updateSessionWorkflow(
      p.sessionId,
      { workflowMode: p.workflowMode, clearGoal: p.clearGoal },
      runningIds,
    );
    if (!updated) throw new Error("会话不存在。");
    ctx.runs.emit({
      type: "goal.updated",
      sessionId: updated.id,
      goalState: updated.goalState,
      workflowMode: updated.workflowMode,
    });
    return updated;
  },

  "sessions.organize": (ctx, p) => {
    const runningIds = ctx.runs.runningSessionIds();
    return ctx.db.organizeSessions(p, runningIds);
  },

  "sessions.saveDraft": (ctx, p) => {
    ctx.db.saveDraft(p.sessionId ?? null, p.draftText ?? "");
    return { ok: true };
  },

  "checkpoints.preview": (ctx, p) => {
    return previewCheckpoint(ctx.db, p.checkpointId);
  },

  "checkpoints.restore": (ctx, p) => {
    return restoreCheckpoint(ctx.db, p.checkpointId);
  },

  "artifacts.save": (ctx, p) => {
    const runningIds = ctx.runs.runningSessionIds();
    const existingSession = ctx.db.getSessionSummary(p.sessionId, runningIds);
    if (!existingSession) throw new Error("会话不存在。");
    const artifact = ctx.db.upsertArtifact({
      id: p.id,
      sessionId: p.sessionId,
      messageId: p.messageId,
      kind: p.kind,
      title: p.title,
      content: p.content,
      meta: p.meta,
    });
    ctx.runs.emit({
      type: "artifact.upserted",
      sessionId: p.sessionId,
      messageId: artifact.messageId,
      artifact,
    });
    const artifacts = ctx.db.listArtifacts(p.sessionId);
    const summary = ctx.db.getSessionSummary(p.sessionId, runningIds)!;
    return { artifact, artifacts, summary };
  },

  "artifacts.delete": (ctx, p) => {
    const runningIds = ctx.runs.runningSessionIds();
    const existingSession = ctx.db.getSessionSummary(p.sessionId, runningIds);
    if (!existingSession) throw new Error("会话不存在。");
    ctx.db.deleteArtifact(p.sessionId, p.artifactId);
    const artifacts = ctx.db.listArtifacts(p.sessionId);
    const summary = ctx.db.getSessionSummary(p.sessionId, runningIds)!;
    return { deletedId: p.artifactId, artifacts, summary };
  },

  "sandbox.enable": async (ctx, p) => {
    const runningIds = ctx.runs.runningSessionIds();
    if (ctx.runs.isRunning(p.sessionId)) {
      throw new Error("当前会话正在生成中，请先停止后再开启安全副本沙盒。");
    }
    const session = ctx.db.getSessionSummary(p.sessionId, runningIds);
    if (!session) throw new Error("会话不存在。");
    if (session.sandboxPath) {
      throw new Error("当前会话已处于安全副本沙盒中。");
    }
    if (!session.effectiveWorkspaceDir) {
      throw new Error("请先为当前对话绑定本地文件夹，再开启安全副本沙盒。");
    }
    const created = await enableSandbox({
      baseDir: session.effectiveWorkspaceDir,
      dataDir: ctx.db.dataDir,
      sessionId: session.id,
    });
    const updated = ctx.db.updateSessionSandbox(p.sessionId, created, runningIds)!;
    ctx.runs.resetToolApprovals(p.sessionId);
    const sandbox = await inspectSandbox({
      sandboxPath: updated.sandboxPath,
      baseDir: updated.sandboxBaseDir,
      branch: updated.sandboxBranch,
    });
    return { summary: updated, sandbox };
  },

  "sandbox.inspect": async (ctx, p) => {
    const runningIds = ctx.runs.runningSessionIds();
    const session = ctx.db.getSessionSummary(p.sessionId, runningIds);
    if (!session) throw new Error("会话不存在。");
    return (await inspectSandbox({
      sandboxPath: session.sandboxPath,
      baseDir: session.sandboxBaseDir,
      branch: session.sandboxBranch,
    }));
  },

  "sandbox.resolve": async (ctx, p) => {
    const runningIds = ctx.runs.runningSessionIds();
    if (ctx.runs.isRunning(p.sessionId)) {
      throw new Error("当前会话正在生成中，请先停止后再同步或丢弃副本。");
    }
    const session = ctx.db.getSessionSummary(p.sessionId, runningIds);
    if (!session) throw new Error("会话不存在。");
    const resolved = await resolveSandbox({
      action: p.action,
      session,
      dataDir: ctx.db.dataDir,
      db: ctx.db,
      runningIds,
    });
    ctx.runs.resetToolApprovals(p.sessionId);
    return resolved;
  },

  "sessions.search": (ctx, p) => {
    return { hits: ctx.db.searchSessions(p.query ?? "", p.limit) };
  },

  "sessions.exportMarkdown": (ctx, p) => {
    return exportSessionMarkdown(ctx, p.sessionId);
  },

  "sessions.exportPdf": async (ctx, p) => {
    return (await exportSessionPdf(ctx, p.sessionId));
  },
} satisfies Partial<RpcHandlerTable>;
