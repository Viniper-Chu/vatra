import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, extname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { resolveBranchView, resolveLatestDescendantLeafId } from "../shared/branch-tree";
import { VENDOR_PRESETS, type ReasoningEffort } from "../shared/model-presets";
import type {
  ConnectionConfig,
  LocalModelStatus,
  ProjectIconKind,
  RpcMethod,
  VatreRpcMap,
} from "../shared/protocol";
import { ingestAttachment, previewWorkspaceOrLocalFile } from "./attachment-parser";
import { previewCheckpoint, restoreCheckpoint } from "./checkpoint-store";
import type { VatreDatabase } from "./db";
import { readWorkspaceRuleFile, saveWorkspaceRuleOrSkill, scanDiscoveredSkills } from "./extensions-store";
import { commitGitChanges, inspectGitFileDiff, inspectGitStatus } from "./git-ops";
import type { SecretStore } from "./keychain";
import { probeConnectionStatus, resolveLocalPolicy } from "./local-qwen-probe";
import { isLoopbackUrl } from "./net-policy";
import { closeStdioMcpSession, probeMcpServer } from "./mcp-client";
import {
  deleteMemoryEntry,
  discoverContextRuleFiles,
  listMemoryEntriesForScope,
  resolveMemoryScopeDir,
  saveMemoryEntry,
} from "./memory-store";
import { getProtocolAdapter } from "./providers";
import { searchLocalQuestionBank } from "./question-bank";
import type { RunManager } from "./run-manager";
import { exportSessionMarkdown, exportSessionPdf } from "./session-exporter";
import { applyShuyanqiaoRepair, normalizeWithShuyanqiao } from "./shuyanqiao-bridge";
import {
  deleteCustomSlashCommand,
  saveCustomSlashCommand,
  scanCustomSlashCommands,
} from "./slash-commands-store";
import { checkAppUpdate, installAppUpdate } from "./updater";
import { transcribeOfflineWavBase64 } from "./voice-transcribe";
import {
  ensureDefaultAgentWorkspace,
  isCredentialSecretPath,
  isSensitivePath,
  resolveWorkspaceTarget,
  searchWorkspaceFiles,
} from "./workspace-tools";
import { cleanupSandboxWorktree, enableSandbox, inspectSandbox, resolveSandbox } from "./worktree-sandbox";

export interface RpcContext {
  db: VatreDatabase;
  secrets: SecretStore;
  runs: RunManager;
  onThemeChange?: (mode: "light" | "dark" | "system") => void;
}

async function resolveAllLocalStatuses(connections: ConnectionConfig[]): Promise<Record<string, LocalModelStatus>> {
  const entries = await Promise.all(
    connections.map(async (conn) => [conn.id, await probeConnectionStatus(conn)] as const),
  );
  return Object.fromEntries(entries);
}

function mergeLocalPolicyIntoConnection(conn: ConnectionConfig, status?: LocalModelStatus): ConnectionConfig {
  if (!conn.isLocal) return conn;
  const policy = resolveLocalPolicy(conn);
  if (!policy) return conn;
  return {
    ...conn,
    models: conn.models.map((m) =>
      m.id === policy.apiModel || conn.models.length === 1
        ? {
            ...m,
            supportedEfforts: status?.supportedEfforts ?? policy.supportedEfforts,
            contextTokens: status?.contextTokens ?? policy.contextTokens,
            maxOutputTokens: status?.outputLimit ?? policy.outputLimit,
          }
        : m,
    ),
  };
}

function pickDefaultSelection(
  connections: ConnectionConfig[],
  modelStatuses: Record<string, LocalModelStatus>,
): {
  connectionId: string;
  modelId: string;
  reasoningEffort: ReasoningEffort;
} {
  const first = connections.find((c) => c.enabled) ?? connections[0];
  if (!first) {
    const preset = VENDOR_PRESETS["local-qwen4"];
    return {
      connectionId: "conn-local-qwen4",
      modelId: preset.defaultModelId,
      reasoningEffort: preset.defaultEffort,
    };
  }
  const merged = mergeLocalPolicyIntoConnection(first, modelStatuses[first.id]);
  const model = merged.models.find((m) => m.id === merged.defaultModelId) ?? merged.models[0];
  const efforts = model?.supportedEfforts ?? ["low"];
  const effort: ReasoningEffort = efforts.includes("low") ? "low" : efforts[0];
  return {
    connectionId: merged.id,
    modelId: model?.id ?? merged.defaultModelId,
    reasoningEffort: effort,
  };
}

function resolveValidatedModelSelection(
  ctx: RpcContext,
  connectionId: string | undefined,
  modelId: string | undefined,
  effort: ReasoningEffort | undefined,
  fallback: { connectionId: string; modelId: string; reasoningEffort: ReasoningEffort },
  strict = false,
): { connectionId: string; modelId: string; reasoningEffort: ReasoningEffort } {
  const connId = connectionId ?? fallback.connectionId;
  const conn = ctx.db.getConnection(connId) ?? (strict ? undefined : ctx.db.listConnections()[0]);
  if (!conn) throw new Error("所选模型连接不存在。");
  const merged = mergeLocalPolicyIntoConnection(conn);
  const chosenModelId = modelId ?? (conn.id === fallback.connectionId ? fallback.modelId : merged.defaultModelId);
  const modelMeta = merged.models.find((m) => m.id === chosenModelId) ?? (strict ? undefined : merged.models[0]);
  if (!modelMeta) throw new Error("所选模型未在连接中登记。");
  const desiredEffort = effort ?? fallback.reasoningEffort;
  const validEffort = modelMeta.supportedEfforts.includes(desiredEffort)
    ? desiredEffort
    : modelMeta.supportedEfforts[0];
  return {
    connectionId: merged.id,
    modelId: modelMeta.id,
    reasoningEffort: validEffort,
  };
}

export async function dispatchRpc<M extends RpcMethod>(
  ctx: RpcContext,
  method: M,
  params: VatreRpcMap[M]["params"],
): Promise<VatreRpcMap[M]["result"]> {
  const runningIds = ctx.runs.runningSessionIds();

  switch (method) {
    case "bootstrap.load": {
      const p = params as VatreRpcMap["bootstrap.load"]["params"];
      const settings = ctx.db.getSettings();
      const rawConnections = ctx.db.listConnections();
      const modelStatuses = await resolveAllLocalStatuses(rawConnections);
      const connections = rawConnections.map((c) => mergeLocalPolicyIntoConnection(c, modelStatuses[c.id]));
      const modelCombos = ctx.db.listModelCombos();
      const automations = ctx.db.listAutomations();
      const automationRuns = ctx.db.listAutomationRuns();
      const backgroundJobs = ctx.runs.jobs.listJobs();
      const projects = ctx.db.listProjects();
      const sessions = ctx.db.listSessions(runningIds);
      const targetSessionId =
        p.activeSessionId && sessions.some((s) => s.id === p.activeSessionId)
          ? p.activeSessionId
          : sessions[0]?.id;
      const activeSession = targetSessionId
        ? (ctx.db.getSessionDetail(targetSessionId, runningIds) ?? null)
        : null;
      if (activeSession) {
        activeSession.pendingApproval = ctx.runs.getPendingApproval(activeSession.summary.id);
        activeSession.pendingQuestion = ctx.runs.getPendingQuestion(activeSession.summary.id);
      }
      return {
        settings,
        connections,
        modelCombos,
        automations,
        automationRuns,
        backgroundJobs,
        projects,
        sessions,
        activeSession,
        modelStatuses,
      } as VatreRpcMap[M]["result"];
    }

    case "settings.update": {
      const p = params as VatreRpcMap["settings.update"]["params"];
      const updated = ctx.db.updateSettings(p);
      if (p.themeMode) {
        ctx.onThemeChange?.(updated.themeMode);
      }
      return updated as VatreRpcMap[M]["result"];
    }

    case "usage.query": {
      const p = params as VatreRpcMap["usage.query"]["params"];
      return ctx.db.queryUsageAnalytics(p?.range ?? "7d") as VatreRpcMap[M]["result"];
    }

    case "combos.save": {
      const p = params as VatreRpcMap["combos.save"]["params"];
      const comboName = p.name?.trim();
      if (!comboName) throw new Error("请输入自定义组合名称。");
      const fallback = pickDefaultSelection(
        ctx.db.listConnections(),
        {},
      );
      const planner = resolveValidatedModelSelection(
        ctx,
        p.plannerConnectionId,
        p.plannerModelId,
        p.plannerEffort,
        { ...fallback, reasoningEffort: "high" },
      );
      const executor = resolveValidatedModelSelection(
        ctx,
        p.executorConnectionId,
        p.executorModelId,
        p.executorEffort,
        fallback,
      );
      const id = p.id?.trim() || `combo_${randomUUID().slice(0, 8)}`;
      const combo = ctx.db.upsertModelCombo({
        id,
        name: comboName,
        plannerConnectionId: planner.connectionId,
        plannerModelId: planner.modelId,
        plannerEffort: planner.reasoningEffort,
        executorConnectionId: executor.connectionId,
        executorModelId: executor.modelId,
        executorEffort: executor.reasoningEffort,
        setAsDefault: p.setAsDefault,
      });
      return {
        combo,
        combos: ctx.db.listModelCombos(),
        settings: ctx.db.getSettings(),
        sessions: ctx.db.listSessions(runningIds),
      } as VatreRpcMap[M]["result"];
    }

    case "combos.delete": {
      const p = params as VatreRpcMap["combos.delete"]["params"];
      ctx.db.deleteModelCombo(p.id);
      return {
        deletedId: p.id,
        combos: ctx.db.listModelCombos(),
        settings: ctx.db.getSettings(),
        sessions: ctx.db.listSessions(runningIds),
      } as VatreRpcMap[M]["result"];
    }

    case "automations.save": {
      const p = params as VatreRpcMap["automations.save"]["params"];
      const autoName = p.name?.trim();
      const autoPrompt = p.prompt?.trim();
      if (!autoName || !autoPrompt) {
        throw new Error("请完整填写自动化任务名称与执行指令。");
      }
      const id = p.id?.trim() || `auto_${randomUUID().slice(0, 8)}`;
      const automation = ctx.db.upsertAutomation({
        id,
        name: autoName,
        prompt: autoPrompt,
        frequency: p.frequency,
        scheduleText: p.scheduleText?.trim() || "每天 09:00",
        projectId: p.projectId && ctx.db.getProject(p.projectId) ? p.projectId : null,
        enabled: p.enabled ?? true,
      });
      return {
        automation,
        automations: ctx.db.listAutomations(),
      } as VatreRpcMap[M]["result"];
    }

    case "automations.delete": {
      const p = params as VatreRpcMap["automations.delete"]["params"];
      ctx.db.deleteAutomation(p.id);
      return {
        deletedId: p.id,
        automations: ctx.db.listAutomations(),
      } as VatreRpcMap[M]["result"];
    }

    case "extensions.list": {
      const p = params as VatreRpcMap["extensions.list"]["params"];
      return {
        skills: scanDiscoveredSkills(ctx.db, p?.workspaceDir ?? null),
        mcpServers: ctx.db.listMcpServers(),
      } as VatreRpcMap[M]["result"];
    }

    case "extensions.toggleSkill": {
      const p = params as VatreRpcMap["extensions.toggleSkill"]["params"];
      ctx.db.setSkillEnabled(p.skillPath, p.enabled);
      return {
        skills: scanDiscoveredSkills(ctx.db, p.workspaceDir ?? null),
      } as VatreRpcMap[M]["result"];
    }

    case "extensions.readRule": {
      const p = params as VatreRpcMap["extensions.readRule"]["params"];
      return readWorkspaceRuleFile(p.workspaceDir) as VatreRpcMap[M]["result"];
    }

    case "extensions.saveRuleOrSkill": {
      const p = params as VatreRpcMap["extensions.saveRuleOrSkill"]["params"];
      return saveWorkspaceRuleOrSkill({
        db: ctx.db,
        targetKind: p.targetKind,
        workspaceDir: p.workspaceDir,
        name: p.name,
        description: p.description,
        content: p.content,
      }) as VatreRpcMap[M]["result"];
    }

    case "mcp.save": {
      const p = params as VatreRpcMap["mcp.save"]["params"];
      const name = p.name?.trim();
      if (!name) throw new Error("请填写 MCP 服务名称。");
      const id = p.id?.trim() || `mcp_${randomUUID().slice(0, 8)}`;
      const existing = ctx.db.getMcpServer(id);
      if (existing) {
        closeStdioMcpSession(id);
      }
      const server = ctx.db.upsertMcpServer({
        id,
        name,
        description: p.description?.trim() ?? existing?.description ?? "",
        transport: existing?.transport ?? p.transport,
        ...(p.command !== undefined ? { command: p.command.trim() } : {}),
        ...(p.args !== undefined ? { args: p.args } : {}),
        ...(p.url !== undefined ? { url: p.url.trim() } : {}),
        enabled: p.enabled,
      });
      return {
        server,
        mcpServers: ctx.db.listMcpServers(),
      } as VatreRpcMap[M]["result"];
    }

    case "mcp.delete": {
      const p = params as VatreRpcMap["mcp.delete"]["params"];
      closeStdioMcpSession(p.id);
      const deleted = ctx.db.deleteMcpServer(p.id);
      if (!deleted) throw new Error("无法删除内置 MCP 服务或目标不存在。");
      return {
        deletedId: p.id,
        mcpServers: ctx.db.listMcpServers(),
      } as VatreRpcMap[M]["result"];
    }

    case "mcp.probe": {
      const p = params as VatreRpcMap["mcp.probe"]["params"];
      const target = ctx.db.getMcpServer(p.id);
      if (!target) throw new Error("目标 MCP 服务不存在。");
      const probe = await probeMcpServer(target, {
        workspaceDir: p.workspaceDir ?? null,
        questionBankDirs: ctx.db.getSettings().questionBankDirs,
      });
      const updated = ctx.db.upsertMcpServer({
        id: target.id,
        name: target.name,
        description: target.description,
        transport: target.transport,
        builtinId: target.builtinId,
        command: target.command,
        args: target.args,
        url: target.url,
        enabled: target.enabled,
        toolNames: probe.toolNames,
        lastStatus: probe.ok ? "ready" : "error",
        lastMessage: probe.message,
      });
      return {
        ok: probe.ok,
        server: updated,
        mcpServers: ctx.db.listMcpServers(),
      } as VatreRpcMap[M]["result"];
    }

    case "attachments.ingest": {
      const p = params as VatreRpcMap["attachments.ingest"]["params"];
      return (await ingestAttachment(ctx.db.dataDir, p)) as VatreRpcMap[M]["result"];
    }

    case "questionBank.search": {
      const p = params as VatreRpcMap["questionBank.search"]["params"];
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
      }) as VatreRpcMap[M]["result"];
    }

    case "connections.save": {
      const p = params as VatreRpcMap["connections.save"]["params"];
      if (!p.name?.trim() || !p.baseUrl?.trim() || !Array.isArray(p.models) || p.models.length === 0) {
        throw new Error("请完整填写连接名称、接口地址与至少一个可用模型。");
      }
      const id = p.id?.trim() || `conn-${randomUUID().slice(0, 8)}`;
      const existing = ctx.db.getConnection(id);
      const isLocal = !p.requiresApiKey && isLoopbackUrl(p.baseUrl);
      let hasApiKey = existing?.hasApiKey ?? false;

      if (p.clearApiKey) {
        await ctx.secrets.delete(id);
        hasApiKey = false;
      } else if (typeof p.apiKey === "string" && p.apiKey.trim()) {
        await ctx.secrets.set(id, p.apiKey.trim());
        hasApiKey = true;
      }

      const saved = ctx.db.upsertConnection(
        {
          ...p,
          name: p.name.trim(),
          baseUrl: p.baseUrl.trim(),
          defaultModelId: p.defaultModelId || p.models[0].id,
        },
        id,
        isLocal,
        hasApiKey,
      );
      const modelStatus = await probeConnectionStatus(saved);
      return {
        connection: mergeLocalPolicyIntoConnection(saved, modelStatus),
        modelStatus,
      } as VatreRpcMap[M]["result"];
    }

    case "connections.delete": {
      const p = params as VatreRpcMap["connections.delete"]["params"];
      const all = ctx.db.listConnections();
      if (all.length <= 1) {
        throw new Error("至少需保留一条模型连接。");
      }
      await ctx.secrets.delete(p.id);
      ctx.db.deleteConnection(p.id);
      return {
        deletedId: p.id,
        nextConnections: ctx.db.listConnections(),
      } as VatreRpcMap[M]["result"];
    }

    case "connections.test": {
      const p = params as VatreRpcMap["connections.test"]["params"];
      let conn: ConnectionConfig | undefined;
      let apiKey: string | undefined;

      if (p.draft) {
        const isLocal = !p.draft.requiresApiKey && isLoopbackUrl(p.draft.baseUrl);
        const existingId = p.draft.id ?? p.id;
        apiKey = p.draft.apiKey?.trim() || (existingId ? await ctx.secrets.get(existingId) : undefined);
        conn = {
          id: existingId || "draft-test",
          name: p.draft.name || "测试连接",
          presetId: p.draft.presetId,
          protocol: p.draft.protocol,
          baseUrl: p.draft.baseUrl,
          models: p.draft.models,
          defaultModelId: p.draft.defaultModelId,
          requiresApiKey: p.draft.requiresApiKey,
          hasApiKey: Boolean(apiKey),
          isLocal,
          enabled: true,
          createdAt: 0,
          updatedAt: 0,
        };
      } else if (p.id) {
        conn = ctx.db.getConnection(p.id);
        if (!conn) throw new Error("未找到要测试的连接。");
        apiKey = conn.requiresApiKey ? await ctx.secrets.get(conn.id) : undefined;
      } else {
        throw new Error("缺少连接测试参数。");
      }

      const adapter = getProtocolAdapter(conn.protocol);
      const result = await adapter.testConnection(conn, apiKey);
      if (conn.isLocal) {
        const policy = resolveLocalPolicy(conn);
        if (policy) {
          result.detectedWindowTokens = policy.contextTokens;
          if (!result.detectedModel) result.detectedModel = policy.modelDisplay;
        }
      }
      return result as VatreRpcMap[M]["result"];
    }

    case "models.probeStatus": {
      const p = params as VatreRpcMap["models.probeStatus"]["params"];
      if (p.connectionId) {
        const conn = ctx.db.getConnection(p.connectionId);
        if (!conn) return {} as VatreRpcMap[M]["result"];
        return { [conn.id]: await probeConnectionStatus(conn) } as VatreRpcMap[M]["result"];
      }
      return (await resolveAllLocalStatuses(ctx.db.listConnections())) as VatreRpcMap[M]["result"];
    }

    case "projects.create": {
      const p = params as VatreRpcMap["projects.create"]["params"];
      const name = p.name?.trim();
      if (!name) throw new Error("项目名称不能为空。");
      const folderPath = p.folderPath?.trim() ? p.folderPath.trim() : null;
      return ctx.db.createProject({
        id: `proj_${randomUUID().slice(0, 8)}`,
        name,
        folderPath,
        customInstructions: p.customInstructions ?? "",
        iconKind: p.iconKind,
      }) as VatreRpcMap[M]["result"];
    }

    case "projects.update": {
      const p = params as VatreRpcMap["projects.update"]["params"];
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
      return updated as VatreRpcMap[M]["result"];
    }

    case "projects.delete": {
      const p = params as VatreRpcMap["projects.delete"]["params"];
      ctx.db.deleteProject(p.projectId);
      return {
        deletedId: p.projectId,
        sessions: ctx.db.listSessions(runningIds),
      } as VatreRpcMap[M]["result"];
    }

    case "projects.reorder": {
      const p = params as VatreRpcMap["projects.reorder"]["params"];
      return ctx.db.reorderProjects(p.projectIds ?? []) as VatreRpcMap[M]["result"];
    }

    case "sessions.create": {
      const p = params as VatreRpcMap["sessions.create"]["params"];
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
      } as VatreRpcMap[M]["result"];
    }

    case "sessions.get": {
      const p = params as VatreRpcMap["sessions.get"]["params"];
      const detail = ctx.db.getSessionDetail(p.sessionId, runningIds);
      if (!detail) throw new Error("会话不存在或已被删除。");
      detail.pendingApproval = ctx.runs.getPendingApproval(p.sessionId);
      detail.pendingQuestion = ctx.runs.getPendingQuestion(p.sessionId);
      return detail as VatreRpcMap[M]["result"];
    }

    case "sessions.rename": {
      const p = params as VatreRpcMap["sessions.rename"]["params"];
      const title = p.title.trim();
      if (!title) throw new Error("会话名称不能为空。");
      const summary = ctx.db.renameSession(p.sessionId, title, runningIds);
      if (!summary) throw new Error("会话不存在。");
      return summary as VatreRpcMap[M]["result"];
    }

    case "sessions.delete": {
      const p = params as VatreRpcMap["sessions.delete"]["params"];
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
      return { deletedId: p.sessionId } as VatreRpcMap[M]["result"];
    }

    case "sessions.updateModel": {
      const p = params as VatreRpcMap["sessions.updateModel"]["params"];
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
      return summary as VatreRpcMap[M]["result"];
    }

    case "sessions.updateAccess": {
      const p = params as VatreRpcMap["sessions.updateAccess"]["params"];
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
      return updated as VatreRpcMap[M]["result"];
    }

    case "sessions.updateWorkflow": {
      const p = params as VatreRpcMap["sessions.updateWorkflow"]["params"];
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
      return updated as VatreRpcMap[M]["result"];
    }

    case "sessions.organize": {
      const p = params as VatreRpcMap["sessions.organize"]["params"];
      return ctx.db.organizeSessions(p, runningIds) as VatreRpcMap[M]["result"];
    }

    case "sessions.saveDraft": {
      const p = params as VatreRpcMap["sessions.saveDraft"]["params"];
      ctx.db.saveDraft(p.sessionId ?? null, p.draftText ?? "");
      return { ok: true } as VatreRpcMap[M]["result"];
    }

    case "workspace.searchFiles": {
      const p = params as VatreRpcMap["workspace.searchFiles"]["params"];
      let workspaceRoot: string | null = null;
      if (p.sessionId) {
        workspaceRoot = ctx.db.getSessionSummary(p.sessionId, runningIds)?.effectiveWorkspaceDir ?? null;
      } else if (p.projectId) {
        workspaceRoot = ctx.db.getProject(p.projectId)?.folderPath ?? null;
      }
      const files = workspaceRoot
        ? searchWorkspaceFiles(workspaceRoot, p.query ?? "", p.limit ?? 24)
        : [];
      return { workspaceRoot, files } as VatreRpcMap[M]["result"];
    }

    case "workspace.fileAction": {
      const p = params as VatreRpcMap["workspace.fileAction"]["params"];
      const summary = p.sessionId ? ctx.db.getSessionSummary(p.sessionId, runningIds) : undefined;
      const boundWorkspaceRoot =
        summary?.effectiveWorkspaceDir && existsSync(summary.effectiveWorkspaceDir)
          ? summary.effectiveWorkspaceDir
          : null;
      const workspaceRoot = boundWorkspaceRoot ?? (p.sessionId ? ensureDefaultAgentWorkspace(ctx.db.dataDir) : null);
      const rawInput = (p.filePath ?? "").trim().replace(/^@/u, "");
      if (!rawInput) {
        throw new Error("文件路径不能为空。");
      }

      let candidate = rawInput;
      if (candidate === "~") {
        candidate = homedir();
      } else if (candidate.startsWith("~/")) {
        candidate = join(homedir(), candidate.slice(2));
      } else if (rawInput.startsWith("file://")) {
        try {
          candidate = fileURLToPath(rawInput);
        } catch {
          throw new Error(`无效的文件链接：${rawInput}`);
        }
      }

      let absPath: string;
      if (isAbsolute(candidate)) {
        absPath = resolve(candidate);
        if (workspaceRoot && existsSync(workspaceRoot)) {
          const check = resolveWorkspaceTarget(workspaceRoot, absPath);
          if (check.insideWorkspace && isSensitivePath(check.relativePath, true)) {
            throw new Error(`出于安全策略，已拦截敏感路径访问：${check.relativePath}`);
          }
          absPath = check.absPath;
        }
      } else {
        if (!workspaceRoot || !existsSync(workspaceRoot)) {
          throw new Error(`当前对话尚未绑定本地工作目录，无法解析相对路径：${candidate}`);
        }
        const check = resolveWorkspaceTarget(workspaceRoot, candidate);
        if (!check.insideWorkspace) {
          throw new Error(`目标路径超出当前工作区边界，已拦截访问：${candidate}`);
        }
        if (isSensitivePath(check.relativePath, true)) {
          throw new Error(`出于安全策略，已拦截敏感路径访问：${check.relativePath}`);
        }
        absPath = check.absPath;
      }

      if (
        isCredentialSecretPath(absPath) ||
        /^\/(?:etc|private\/etc|System\/Library\/Keychains|Library\/Keychains)(?:\/|$)/iu.test(absPath)
      ) {
        throw new Error(`出于安全策略，已拦截敏感文件访问：${basename(absPath)}`);
      }
      if (!existsSync(absPath)) {
        throw new Error(`找不到目标文件：${candidate}`);
      }
      const st = statSync(absPath);
      if (p.action === "preview" && !st.isFile()) {
        throw new Error(`目标路径不是普通文件：${basename(absPath)}`);
      }
      if (!st.isFile() && !st.isDirectory()) {
        throw new Error(`不支持的路径类型：${basename(absPath)}`);
      }

      if (p.action === "reveal") {
        spawn("/usr/bin/open", ["-R", absPath], { detached: true, stdio: "ignore" }).unref();
        return {
          ok: true,
          absPath,
          name: basename(absPath),
          ext: extname(absPath).toLowerCase(),
          sizeBytes: st.size,
          fileKind: "binary",
        } as VatreRpcMap[M]["result"];
      }
      if (p.action === "open") {
        spawn("/usr/bin/open", [absPath], { detached: true, stdio: "ignore" }).unref();
        return {
          ok: true,
          absPath,
          name: basename(absPath),
          ext: extname(absPath).toLowerCase(),
          sizeBytes: st.size,
          fileKind: "binary",
        } as VatreRpcMap[M]["result"];
      }

      const preview = await previewWorkspaceOrLocalFile(absPath);
      return {
        ok: true,
        absPath,
        ...preview,
      } as VatreRpcMap[M]["result"];
    }

    case "tools.respondApproval": {
      const p = params as VatreRpcMap["tools.respondApproval"]["params"];
      ctx.runs.respondApproval(p.sessionId, p.approvalId, p.decision);
      return { ok: true } as VatreRpcMap[M]["result"];
    }

    case "questions.respond": {
      const p = params as VatreRpcMap["questions.respond"]["params"];
      const record = ctx.runs.respondQuestion(p.sessionId, p.questionRequestId, p.answers, Boolean(p.skipped));
      return { ok: true, record } as VatreRpcMap[M]["result"];
    }

    case "checkpoints.preview": {
      const p = params as VatreRpcMap["checkpoints.preview"]["params"];
      return previewCheckpoint(ctx.db, p.checkpointId) as VatreRpcMap[M]["result"];
    }

    case "checkpoints.restore": {
      const p = params as VatreRpcMap["checkpoints.restore"]["params"];
      return restoreCheckpoint(ctx.db, p.checkpointId) as VatreRpcMap[M]["result"];
    }

    case "artifacts.save": {
      const p = params as VatreRpcMap["artifacts.save"]["params"];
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
      return { artifact, artifacts, summary } as VatreRpcMap[M]["result"];
    }

    case "artifacts.delete": {
      const p = params as VatreRpcMap["artifacts.delete"]["params"];
      const existingSession = ctx.db.getSessionSummary(p.sessionId, runningIds);
      if (!existingSession) throw new Error("会话不存在。");
      ctx.db.deleteArtifact(p.sessionId, p.artifactId);
      const artifacts = ctx.db.listArtifacts(p.sessionId);
      const summary = ctx.db.getSessionSummary(p.sessionId, runningIds)!;
      return { deletedId: p.artifactId, artifacts, summary } as VatreRpcMap[M]["result"];
    }

    case "plans.approve": {
      const p = params as VatreRpcMap["plans.approve"]["params"];
      return (await ctx.runs.approvePlan(p.sessionId, p.artifactId, p.note)) as VatreRpcMap[M]["result"];
    }

    case "sandbox.enable": {
      const p = params as VatreRpcMap["sandbox.enable"]["params"];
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
      const sandbox = await inspectSandbox({
        sandboxPath: updated.sandboxPath,
        baseDir: updated.sandboxBaseDir,
        branch: updated.sandboxBranch,
      });
      return { summary: updated, sandbox } as VatreRpcMap[M]["result"];
    }

    case "sandbox.inspect": {
      const p = params as VatreRpcMap["sandbox.inspect"]["params"];
      const session = ctx.db.getSessionSummary(p.sessionId, runningIds);
      if (!session) throw new Error("会话不存在。");
      return (await inspectSandbox({
        sandboxPath: session.sandboxPath,
        baseDir: session.sandboxBaseDir,
        branch: session.sandboxBranch,
      })) as VatreRpcMap[M]["result"];
    }

    case "sandbox.resolve": {
      const p = params as VatreRpcMap["sandbox.resolve"]["params"];
      if (ctx.runs.isRunning(p.sessionId)) {
        throw new Error("当前会话正在生成中，请先停止后再同步或丢弃副本。");
      }
      const session = ctx.db.getSessionSummary(p.sessionId, runningIds);
      if (!session) throw new Error("会话不存在。");
      return (await resolveSandbox({
        action: p.action,
        session,
        dataDir: ctx.db.dataDir,
        db: ctx.db,
        runningIds,
      })) as VatreRpcMap[M]["result"];
    }

    case "chat.send": {
      const p = params as VatreRpcMap["chat.send"]["params"];
      return (await ctx.runs.startRun(p.sessionId, p.content, {
        quotedText: p.quotedText,
        workflowMode: p.workflowMode,
        attachments: p.attachments,
      })) as VatreRpcMap[M]["result"];
    }

    case "chat.stop": {
      const p = params as VatreRpcMap["chat.stop"]["params"];
      return ctx.runs.stopRun(p.sessionId) as VatreRpcMap[M]["result"];
    }

    case "chat.enqueue": {
      const p = params as VatreRpcMap["chat.enqueue"]["params"];
      return (await ctx.runs.enqueue(p.sessionId, p.content)) as VatreRpcMap[M]["result"];
    }

    case "chat.updateQueue": {
      const p = params as VatreRpcMap["chat.updateQueue"]["params"];
      return ctx.runs.updateQueue(p.sessionId, p.action, p.queueItemId) as VatreRpcMap[M]["result"];
    }

    case "chat.steer": {
      const p = params as VatreRpcMap["chat.steer"]["params"];
      return (await ctx.runs.steer(p.sessionId, {
        content: p.content,
        queueItemId: p.queueItemId,
        quotedText: p.quotedText,
        workflowMode: p.workflowMode,
        attachments: p.attachments,
      })) as VatreRpcMap[M]["result"];
    }

    case "chat.regenerate": {
      const p = params as VatreRpcMap["chat.regenerate"]["params"];
      return (await ctx.runs.regenerate(p.sessionId, p.assistantMessageId)) as VatreRpcMap[M]["result"];
    }

    case "chat.editAndResend": {
      const p = params as VatreRpcMap["chat.editAndResend"]["params"];
      return (await ctx.runs.editAndResend(p.sessionId, p.userMessageId, p.content)) as VatreRpcMap[M]["result"];
    }

    case "chat.switchBranch": {
      const p = params as VatreRpcMap["chat.switchBranch"]["params"];
      const allMessages = ctx.db.listMessages(p.sessionId);
      const leafId = resolveLatestDescendantLeafId(allMessages, p.targetMessageId);
      ctx.db.setActiveLeaf(p.sessionId, leafId);
      const detail = ctx.db.getSessionDetail(p.sessionId, runningIds);
      if (!detail) throw new Error("会话不存在。");
      detail.pendingApproval = ctx.runs.getPendingApproval(p.sessionId);
      detail.pendingQuestion = ctx.runs.getPendingQuestion(p.sessionId);
      return detail as VatreRpcMap[M]["result"];
    }

    case "chat.resumeInterrupted": {
      const p = params as VatreRpcMap["chat.resumeInterrupted"]["params"];
      return (await ctx.runs.resumeInterrupted(p.sessionId, p.assistantMessageId)) as VatreRpcMap[M]["result"];
    }

    case "memory.list": {
      const p = params as VatreRpcMap["memory.list"]["params"];
      const wsDir =
        p.workspaceDir && existsSync(p.workspaceDir) ? p.workspaceDir : null;
      return {
        globalEntries: listMemoryEntriesForScope({ dataDir: ctx.db.dataDir, scope: "global" }),
        projectEntries: listMemoryEntriesForScope({
          dataDir: ctx.db.dataDir,
          scope: "project",
          workspaceDir: wsDir,
          projectId: p.projectId,
        }),
        ruleFiles: discoverContextRuleFiles(wsDir),
        memoryRootDir: resolveMemoryScopeDir({ dataDir: ctx.db.dataDir, scope: "global" })!,
        projectMemoryDir: resolveMemoryScopeDir({
          dataDir: ctx.db.dataDir,
          scope: "project",
          workspaceDir: wsDir,
          projectId: p.projectId,
        }),
      } as VatreRpcMap[M]["result"];
    }

    case "memory.save": {
      const p = params as VatreRpcMap["memory.save"]["params"];
      const wsDir =
        p.workspaceDir && existsSync(p.workspaceDir) ? p.workspaceDir : null;
      const entry = saveMemoryEntry({
        dataDir: ctx.db.dataDir,
        scope: p.scope,
        workspaceDir: wsDir,
        projectId: p.projectId,
        slug: p.slug,
        type: p.type,
        name: p.name,
        description: p.description,
        content: p.content,
      });
      return {
        entry,
        globalEntries: listMemoryEntriesForScope({ dataDir: ctx.db.dataDir, scope: "global" }),
        projectEntries: listMemoryEntriesForScope({
          dataDir: ctx.db.dataDir,
          scope: "project",
          workspaceDir: wsDir,
          projectId: p.projectId,
        }),
      } as VatreRpcMap[M]["result"];
    }

    case "memory.delete": {
      const p = params as VatreRpcMap["memory.delete"]["params"];
      const wsDir =
        p.workspaceDir && existsSync(p.workspaceDir) ? p.workspaceDir : null;
      deleteMemoryEntry({
        dataDir: ctx.db.dataDir,
        scope: p.scope,
        slug: p.slug,
        workspaceDir: wsDir,
        projectId: p.projectId,
      });
      return {
        deletedSlug: p.slug,
        globalEntries: listMemoryEntriesForScope({ dataDir: ctx.db.dataDir, scope: "global" }),
        projectEntries: listMemoryEntriesForScope({
          dataDir: ctx.db.dataDir,
          scope: "project",
          workspaceDir: wsDir,
          projectId: p.projectId,
        }),
      } as VatreRpcMap[M]["result"];
    }

    case "chat.blindVerify": {
      const p = params as VatreRpcMap["chat.blindVerify"]["params"];
      return (await ctx.runs.blindVerify(p.sessionId, p.assistantMessageId)) as VatreRpcMap[M]["result"];
    }

    case "chat.compact": {
      const p = params as VatreRpcMap["chat.compact"]["params"];
      return (await ctx.runs.compactSession(p.sessionId, p.focusHint)) as VatreRpcMap[M]["result"];
    }

    case "shuyanqiao.normalize": {
      const p = params as VatreRpcMap["shuyanqiao.normalize"]["params"];
      const shuyan = ctx.db.listMcpServers().find((s) => s.builtinId === "vatre-shuyanqiao");
      return (await normalizeWithShuyanqiao({
        text: p.text,
        mode: p.mode,
        endpointUrl: p.endpointUrl ?? shuyan?.url,
      })) as VatreRpcMap[M]["result"];
    }

    case "shuyanqiao.applyRepair": {
      const p = params as VatreRpcMap["shuyanqiao.applyRepair"]["params"];
      return (await applyShuyanqiaoRepair({
        db: ctx.db,
        sessionId: p.sessionId,
        artifactId: p.artifactId,
        repairedText: p.repairedText,
        targetWriteback: p.targetWriteback,
      })) as VatreRpcMap[M]["result"];
    }

    case "jobs.list": {
      const p = params as VatreRpcMap["jobs.list"]["params"];
      return {
        jobs: ctx.runs.jobs.listJobs(p?.sessionId ?? null),
      } as VatreRpcMap[M]["result"];
    }

    case "jobs.kill": {
      const p = params as VatreRpcMap["jobs.kill"]["params"];
      const killed = await ctx.runs.jobs.killJob(p.jobId);
      return {
        ok: killed.ok,
        jobs: ctx.runs.jobs.listJobs(null),
      } as VatreRpcMap[M]["result"];
    }

    case "automations.runNow": {
      const p = params as VatreRpcMap["automations.runNow"]["params"];
      const triggered = await ctx.runs.triggerAutomationNow(p.id, { scheduled: false });
      if (!triggered) {
        throw new Error("当前无法执行该自动化任务。");
      }
      return triggered as VatreRpcMap[M]["result"];
    }

    case "automations.markRead": {
      const p = params as VatreRpcMap["automations.markRead"]["params"];
      const automationRuns = ctx.db.markAutomationRunsRead({
        runId: p?.runId,
        all: p?.all,
      });
      ctx.runs.emitAutomationState();
      return { automationRuns } as VatreRpcMap[M]["result"];
    }

    case "automations.deleteRun": {
      const p = params as VatreRpcMap["automations.deleteRun"]["params"];
      ctx.db.deleteAutomationRun(p.runId);
      ctx.runs.emitAutomationState();
      return {
        deletedId: p.runId,
        automationRuns: ctx.db.listAutomationRuns(),
      } as VatreRpcMap[M]["result"];
    }

    case "sessions.search": {
      const p = params as VatreRpcMap["sessions.search"]["params"];
      return { hits: ctx.db.searchSessions(p.query ?? "", p.limit) } as VatreRpcMap[M]["result"];
    }

    case "sessions.exportMarkdown": {
      const p = params as VatreRpcMap["sessions.exportMarkdown"]["params"];
      return exportSessionMarkdown(ctx, p.sessionId) as VatreRpcMap[M]["result"];
    }

    case "sessions.exportPdf": {
      const p = params as VatreRpcMap["sessions.exportPdf"]["params"];
      return (await exportSessionPdf(ctx, p.sessionId)) as VatreRpcMap[M]["result"];
    }

    case "commands.list": {
      const p = (params ?? {}) as VatreRpcMap["commands.list"]["params"];
      return { commands: scanCustomSlashCommands(p.workspaceDir) } as VatreRpcMap[M]["result"];
    }

    case "commands.save": {
      const p = params as VatreRpcMap["commands.save"]["params"];
      return saveCustomSlashCommand(p) as VatreRpcMap[M]["result"];
    }

    case "commands.delete": {
      const p = params as VatreRpcMap["commands.delete"]["params"];
      return deleteCustomSlashCommand(p) as VatreRpcMap[M]["result"];
    }

    case "voice.transcribe": {
      const p = params as VatreRpcMap["voice.transcribe"]["params"];
      return (await transcribeOfflineWavBase64(p.wavBase64)) as VatreRpcMap[M]["result"];
    }

    case "git.status": {
      const p = (params ?? {}) as VatreRpcMap["git.status"]["params"];
      const sessDir = p.sessionId ? ctx.db.getSessionSummary(p.sessionId, runningIds)?.effectiveWorkspaceDir : null;
      return inspectGitStatus(sessDir ?? p.workspaceDir ?? null) as VatreRpcMap[M]["result"];
    }

    case "git.diff": {
      const p = params as VatreRpcMap["git.diff"]["params"];
      const sessDir = p.sessionId ? ctx.db.getSessionSummary(p.sessionId, runningIds)?.effectiveWorkspaceDir : null;
      const root = sessDir ?? p.workspaceDir;
      if (!root) throw new Error("当前会话尚未绑定本地 Git 目录。");
      return inspectGitFileDiff(root, p.relativePath) as VatreRpcMap[M]["result"];
    }

    case "git.commit": {
      const p = params as VatreRpcMap["git.commit"]["params"];
      const sessDir = p.sessionId ? ctx.db.getSessionSummary(p.sessionId, runningIds)?.effectiveWorkspaceDir : null;
      const root = sessDir ?? p.workspaceDir;
      if (!root) throw new Error("当前会话尚未绑定本地 Git 目录。");
      return commitGitChanges({ workspaceRoot: root, message: p.message, paths: p.paths }) as VatreRpcMap[M]["result"];
    }

    case "app.checkUpdate": {
      const p = (params ?? {}) as VatreRpcMap["app.checkUpdate"]["params"];
      const repo = ctx.db.getSettings().updateRepo;
      return (await checkAppUpdate({
        repo,
        simulateVersion: p.simulateVersion,
        apiBaseUrl: p.apiBaseUrl,
      })) as VatreRpcMap[M]["result"];
    }

    case "app.installUpdate": {
      const p = params as VatreRpcMap["app.installUpdate"]["params"];
      return (await installAppUpdate({
        downloadUrl: p.downloadUrl,
        targetVersion: p.targetVersion,
        dryRun: p.dryRun,
      })) as VatreRpcMap[M]["result"];
    }

    default: {
      const exhaustive: never = method;
      throw new Error(`未知 RPC 方法: ${String(exhaustive)}`);
    }
  }
}
