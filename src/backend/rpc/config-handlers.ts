import { randomUUID } from "node:crypto";
import { assertAllowedConnectionModels, connectionKeyIssue } from "../../shared/model-presets";
import type { ConnectionConfig } from "../../shared/protocol";
import { sameKeyTarget, saveConnectionWithKey } from "../connection-credentials";
import {
  mergeLocalPolicyIntoConnection,
  probeConnectionStatus,
  resolveLocalPolicy,
} from "../local-qwen-probe";
import { isLocalConnectionEndpoint } from "../net-policy";
import { getProtocolAdapter } from "../providers";
import { checkAppUpdate, installAppUpdate } from "../updater";
import type { RpcHandlerTable } from "./context";
import {
  pickDefaultSelection,
  resolveAllLocalStatuses,
  resolveValidatedModelSelection,
} from "./model-selection";

export const configHandlers = {
  "bootstrap.load": async (ctx, p) => {
    const runningIds = ctx.runs.runningSessionIds();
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
    };
  },

  "settings.update": (ctx, p) => {
    const updated = ctx.db.updateSettings(p);
    if (p.themeMode) {
      ctx.onThemeChange?.(updated.themeMode);
    }
    return updated;
  },

  "usage.query": (ctx, p) => {
    return ctx.db.queryUsageAnalytics(p?.range ?? "7d");
  },

  "combos.save": (ctx, p) => {
    const runningIds = ctx.runs.runningSessionIds();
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
    };
  },

  "combos.delete": (ctx, p) => {
    const runningIds = ctx.runs.runningSessionIds();
    ctx.db.deleteModelCombo(p.id);
    return {
      deletedId: p.id,
      combos: ctx.db.listModelCombos(),
      settings: ctx.db.getSettings(),
      sessions: ctx.db.listSessions(runningIds),
    };
  },

  "connections.save": async (ctx, p) => {
    if (!p.name?.trim() || !p.baseUrl?.trim() || !Array.isArray(p.models) || p.models.length === 0) {
      throw new Error("请完整填写连接名称、接口地址与至少一个可用模型。");
    }
    assertAllowedConnectionModels(
      p.presetId,
      p.baseUrl,
      [...p.models.map((m) => m.id), p.defaultModelId ?? ""].filter(Boolean),
    );
    const id = p.id?.trim() || `conn-${randomUUID().slice(0, 8)}`;
    const existing = ctx.db.getConnection(id);
    const isLocal = isLocalConnectionEndpoint({ baseUrl: p.baseUrl, requiresApiKey: p.requiresApiKey });
    const saved = await saveConnectionWithKey(ctx.db, ctx.secrets, id, existing, p, isLocal);
    const modelStatus = await probeConnectionStatus(saved);
    return {
      connection: mergeLocalPolicyIntoConnection(saved, modelStatus),
      modelStatus,
    };
  },

  "connections.delete": async (ctx, p) => {
    const runningIds = ctx.runs.runningSessionIds();
    for (const sid of runningIds) {
      const s = ctx.db.getSessionSummary(sid, runningIds);
      if (
        s &&
        (s.connectionId === p.id ||
          s.plannerConnectionId === p.id ||
          s.executorConnectionId === p.id)
      ) {
        throw new Error(`会话「${s.title}」正在使用该模型连接运行中，请先停止后再删除。`);
      }
    }
    const all = ctx.db.listConnections();
    if (all.length <= 1) {
      throw new Error("至少需保留一条模型连接。");
    }
    await ctx.secrets.delete(p.id);
    ctx.db.deleteConnection(p.id);
    return {
      deletedId: p.id,
      nextConnections: ctx.db.listConnections(),
    };
  },

  "connections.test": async (ctx, p) => {
    let conn: ConnectionConfig | undefined;
    let apiKey: string | undefined;

    if (p.draft) {
      assertAllowedConnectionModels(
        p.draft.presetId,
        p.draft.baseUrl,
        [...(p.draft.models ?? []).map((m) => m.id), p.draft.defaultModelId ?? ""].filter(Boolean),
      );
      const isLocal = isLocalConnectionEndpoint({ baseUrl: p.draft.baseUrl, requiresApiKey: p.draft.requiresApiKey });
      const existingId = p.draft.id ?? p.id;
      const saved = existingId ? ctx.db.getConnection(existingId) : undefined;
      if (p.draft.requiresApiKey && !p.draft.clearApiKey) {
        apiKey = p.draft.apiKey?.trim() ||
          (saved && sameKeyTarget(saved, p.draft) ? await ctx.secrets.get(saved.id) : undefined);
      }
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

    const issue = connectionKeyIssue(conn.baseUrl, apiKey) ||
      (conn.requiresApiKey && !apiKey ? "请为此接口填写 API Key 后再测试。" : undefined);
    if (issue) return { ok: false, latencyMs: 0, message: issue };
    const adapter = getProtocolAdapter(conn.protocol);
    const result = await adapter.testConnection(conn, apiKey);
    if (conn.isLocal) {
      const policy = resolveLocalPolicy(conn);
      if (policy) {
        result.detectedWindowTokens = policy.contextTokens;
        if (!result.detectedModel) result.detectedModel = policy.modelDisplay;
      }
    }
    return result;
  },

  "models.probeStatus": async (ctx, p) => {
    if (p.connectionId) {
      const conn = ctx.db.getConnection(p.connectionId);
      if (!conn) return {};
      return { [conn.id]: await probeConnectionStatus(conn) };
    }
    return (await resolveAllLocalStatuses(ctx.db.listConnections()));
  },

  "app.checkUpdate": async (ctx, params) => {
    const p = params ?? {};
    const repo = ctx.db.getSettings().updateRepo;
    return (await checkAppUpdate({
      repo,
      apiBaseUrl: p.apiBaseUrl,
    }));
  },

  "app.installUpdate": async (_ctx, p) => {
    return (await installAppUpdate({
      downloadUrl: p.downloadUrl,
      targetVersion: p.targetVersion,
      dryRun: p.dryRun,
    }));
  },

  "telemetry.record": (ctx, p) => {
    return ctx.db.recordInteractionTelemetry(p);
  },

  "telemetry.summary": (ctx, params) => {
    const p = params ?? {};
    return ctx.db.queryInteractionTelemetrySummary(p.rangeDays);
  },
} satisfies Partial<RpcHandlerTable>;
