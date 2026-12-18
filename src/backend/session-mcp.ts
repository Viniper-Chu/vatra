import { randomUUID } from "node:crypto";
import { assertAllowedConnectionModels, REASONING_EFFORTS, VENDOR_PRESETS, type ReasoningEffort } from "../shared/model-presets";
import {
  VATRA_APP_VERSION,
  type ChatMessage,
  type ChatStreamEvent,
  type ConnectionConfig,
  type PermissionMode,
  type SessionSummary,
  type TurnUsage,
  type WorkflowMode,
} from "../shared/protocol";
import type { VatraDatabase } from "./db";
import type { SecretStore } from "./keychain";
import { resolveLocalPolicy, type ResolvedLocalPolicy } from "./local-qwen-probe";
import {
  MAX_CROSS_SESSION_DEPTH,
  SESSION_MCP_ALL_TOOL_DEFS,
  normalizeSessionMcpToolName,
} from "./session-mcp-defs";
import { errorMessage } from "../shared/errors";

export interface SelfSessionOverride {
  connection: ConnectionConfig;
  apiKey?: string;
  modelId: string;
  reasoningEffort: ReasoningEffort;
  localPolicy?: ResolvedLocalPolicy;
}

export interface SessionMcpHost {
  resetToolApprovals(sessionId: string): void;
  db: VatraDatabase;
  secrets: SecretStore;
  runningSessionIds(): ReadonlySet<string>;
  emit(event: ChatStreamEvent): void;
  isRunning(sessionId: string): boolean;
  waitForSessionIdle(sessionId: string, timeoutMs: number, signal?: AbortSignal): Promise<boolean>;
  enqueueMessage(sessionId: string, content: string): Promise<unknown>;
  steerRun(
    sessionId: string,
    content: string,
  ): Promise<{ runId: string; sessionId: string; assistantMessageId: string }>;
  dispatchSessionRun(
    sessionId: string,
    content: string,
    opts?: { workflowMode?: WorkflowMode; crossSessionDepth?: number },
  ): Promise<{
    runId: string;
    sessionId: string;
    assistantMessageId: string;
    donePromise: Promise<void>;
  }>;
  applySelfSessionOverride(sessionId: string, next: SelfSessionOverride): void;
}

function normalizeEffortInput(raw: unknown): ReasoningEffort | undefined {
  if (typeof raw !== "string") return undefined;
  const low = raw.trim().toLowerCase();
  if (!low) return undefined;
  if (low === "none") return "off";
  if ((REASONING_EFFORTS as readonly string[]).includes(low)) {
    return low as ReasoningEffort;
  }
  return undefined;
}

function pickNearestEffort(supported: ReasoningEffort[], desired: ReasoningEffort): ReasoningEffort {
  if (supported.length === 0) return "low";
  if (supported.includes(desired)) return desired;
  const idx = REASONING_EFFORTS.indexOf(desired);
  let best = supported[0]!;
  let bestDist = Infinity;
  for (const cand of supported) {
    const cIdx = REASONING_EFFORTS.indexOf(cand);
    const dist = Math.abs(cIdx - idx);
    if (dist < bestDist) {
      bestDist = dist;
      best = cand;
    }
  }
  return best;
}

function findMatchingConnection(
  db: VatraDatabase,
  connectionHint?: string,
  modelHint?: string,
): ConnectionConfig | undefined {
  const conns = db.listConnections();
  if (conns.length === 0) return undefined;

  if (connectionHint?.trim()) {
    const q = connectionHint.trim().toLowerCase();
    const exact = conns.find((c) => c.id.toLowerCase() === q);
    if (exact) return exact;
    const byName = conns.find(
      (c) => c.name.toLowerCase().includes(q) || c.id.toLowerCase().includes(q) || c.presetId.toLowerCase() === q,
    );
    if (byName) return byName;
    throw new Error(`未找到匹配「${connectionHint}」的模型连接。`);
  }

  if (modelHint?.trim()) {
    const mq = modelHint.trim().toLowerCase();
    const pool = [...conns.filter((c) => c.enabled), ...conns.filter((c) => !c.enabled)];
    const exactConn = pool.find((c) => c.models.some((m) => m.id.toLowerCase() === mq));
    if (exactConn) return exactConn;
    const fuzzyConn = pool.find((c) =>
      c.models.some((m) => m.id.toLowerCase().includes(mq) || m.label.toLowerCase().includes(mq)),
    );
    if (fuzzyConn) return fuzzyConn;
  }

  return conns.find((c) => c.enabled) ?? conns[0];
}

function resolveModelSelectionForSession(
  db: VatraDatabase,
  opts: {
    connectionId?: string;
    modelId?: string;
    reasoningEffort?: unknown;
    fallback: { connectionId: string; modelId: string; reasoningEffort: ReasoningEffort };
  },
): {
  connection: ConnectionConfig;
  modelId: string;
  reasoningEffort: ReasoningEffort;
  localPolicy?: ResolvedLocalPolicy;
  adjustedEffort: boolean;
} {
  const conn =
    opts.connectionId || opts.modelId
      ? findMatchingConnection(db, opts.connectionId, opts.modelId)
      : (db.getConnection(opts.fallback.connectionId) ?? findMatchingConnection(db));

  if (!conn) {
    throw new Error("未找到可用的模型连接。");
  }
  const localPolicy = resolveLocalPolicy(conn);
  const models = conn.models.map((m) =>
    conn.isLocal && localPolicy && (m.id === localPolicy.apiModel || conn.models.length === 1)
      ? { ...m, supportedEfforts: localPolicy.supportedEfforts }
      : m,
  );

  let chosenModel = models.find((m) => m.id === conn.defaultModelId) ?? models[0];
  if (opts.modelId?.trim()) {
    assertAllowedConnectionModels(conn.presetId, conn.baseUrl, [opts.modelId.trim()]);
    const mq = opts.modelId.trim().toLowerCase();
    const matched =
      models.find((m) => m.id.toLowerCase() === mq) ??
      models.find((m) => m.id.toLowerCase().includes(mq) || m.label.toLowerCase().includes(mq));
    if (!matched) {
      throw new Error(
        `连接「${conn.name}」中未找到模型「${opts.modelId}」，可选模型：${models.map((m) => m.id).join("、")}`,
      );
    }
    chosenModel = matched;
  } else if (!opts.connectionId && conn.id === opts.fallback.connectionId) {
    chosenModel = models.find((m) => m.id === opts.fallback.modelId) ?? chosenModel;
  }

  const supported =
    chosenModel?.supportedEfforts && chosenModel.supportedEfforts.length > 0
      ? chosenModel.supportedEfforts
      : (VENDOR_PRESETS[conn.presetId]?.defaultModels[0]?.supportedEfforts ?? ["low", "high"]);

  const parsedEffort = normalizeEffortInput(opts.reasoningEffort);
  if (opts.reasoningEffort !== undefined && !parsedEffort) {
    throw new Error(
      `无效的 reasoningEffort：${String(opts.reasoningEffort)}。合法值：${REASONING_EFFORTS.join(" / ")}`,
    );
  }
  const desiredEffort = parsedEffort ?? opts.reasoningEffort === undefined ? (parsedEffort ?? opts.fallback.reasoningEffort) : opts.fallback.reasoningEffort;
  const finalEffort = pickNearestEffort(supported, desiredEffort);

  return {
    connection: conn,
    modelId: chosenModel?.id ?? conn.defaultModelId,
    reasoningEffort: finalEffort,
    localPolicy,
    adjustedEffort: finalEffort !== desiredEffort,
  };
}

function formatSessionRow(s: SessionSummary, callerSessionId?: string) {
  return {
    id: s.id,
    title: s.title,
    isCurrentSession: callerSessionId ? s.id === callerSessionId : false,
    isRunning: s.isRunning,
    connectionId: s.connectionId,
    modelId: s.modelId,
    reasoningEffort: s.reasoningEffort,
    dualModelEnabled: s.dualModelEnabled,
    comboId: s.comboId,
    workflowMode: s.workflowMode,
    permissionMode: s.permissionMode,
    projectId: s.projectId,
    workspaceDir: s.effectiveWorkspaceDir ?? s.workspaceDir,
    queuedCount: s.queuedCount,
    updatedAt: s.updatedAt,
  };
}

function resolveTargetSessionId(
  rawSessionId: unknown,
  callerSessionId?: string,
): string {
  const sid = typeof rawSessionId === "string" ? rawSessionId.trim() : "";
  if (!sid || sid === "self" || sid === "current") {
    if (!callerSessionId) {
      throw new Error("未指定目标 sessionId，且当前调用不在会话上下文中。");
    }
    return callerSessionId;
  }
  return sid;
}

async function applySessionConfiguration(
  host: SessionMcpHost,
  opts: {
    targetSessionId: string;
    callerSessionId?: string;
    args: Record<string, unknown>;
  },
): Promise<{
  session: SessionSummary;
  adjustedEffort: boolean;
  appliedSelfOverride: boolean;
}> {
  const { targetSessionId, callerSessionId, args } = opts;
  const runningIds = host.runningSessionIds();
  let session = host.db.getSessionSummary(targetSessionId, runningIds);
  if (!session) {
    throw new Error(`找不到会话：${targetSessionId}`);
  }

  let adjustedEffort = false;
  let appliedSelfOverride = false;

  if (typeof args.title === "string" && args.title.trim()) {
    const renamed = host.db.renameSession(targetSessionId, args.title.trim(), runningIds);
    if (renamed) {
      session = renamed;
      host.emit({ type: "session.renamed", sessionId: targetSessionId, title: renamed.title });
    }
  }

  const wantsModelPatch =
    args.connectionId !== undefined ||
    args.modelId !== undefined ||
    args.reasoningEffort !== undefined ||
    args.dualModelEnabled !== undefined ||
    args.comboId !== undefined;

  if (wantsModelPatch) {
    const modelPatch: Parameters<VatraDatabase["updateSessionModel"]>[1] = {};
    let resolvedSingle:
      | ReturnType<typeof resolveModelSelectionForSession>
      | undefined;

    if (args.comboId !== undefined) {
      if (args.comboId === null || args.comboId === "") {
        modelPatch.comboId = null;
        if (args.dualModelEnabled === undefined) modelPatch.dualModelEnabled = false;
      } else {
        const comboQ = String(args.comboId).trim();
        const combo =
          host.db.getModelCombo(comboQ) ??
          host.db.listModelCombos().find((c) => c.name.toLowerCase().includes(comboQ.toLowerCase()));
        if (!combo) throw new Error(`未找到双模组合：${comboQ}`);
        modelPatch.comboId = combo.id;
        modelPatch.dualModelEnabled = true;
        modelPatch.plannerConnectionId = combo.plannerConnectionId;
        modelPatch.plannerModelId = combo.plannerModelId;
        modelPatch.plannerReasoningEffort = combo.plannerEffort;
        modelPatch.executorConnectionId = combo.executorConnectionId;
        modelPatch.executorModelId = combo.executorModelId;
        modelPatch.executorReasoningEffort = combo.executorEffort;
      }
    }

    if (typeof args.dualModelEnabled === "boolean") {
      modelPatch.dualModelEnabled = args.dualModelEnabled;
    }

    if (
      args.connectionId !== undefined ||
      args.modelId !== undefined ||
      args.reasoningEffort !== undefined
    ) {
      resolvedSingle = resolveModelSelectionForSession(host.db, {
        connectionId: typeof args.connectionId === "string" ? args.connectionId : undefined,
        modelId: typeof args.modelId === "string" ? args.modelId : undefined,
        reasoningEffort: args.reasoningEffort,
        fallback: {
          connectionId: session.connectionId,
          modelId: session.modelId,
          reasoningEffort: session.reasoningEffort,
        },
      });
      adjustedEffort = resolvedSingle.adjustedEffort;
      modelPatch.connectionId = resolvedSingle.connection.id;
      modelPatch.modelId = resolvedSingle.modelId;
      modelPatch.reasoningEffort = resolvedSingle.reasoningEffort;
      if (session.dualModelEnabled && args.comboId === undefined && args.dualModelEnabled === undefined) {
        modelPatch.executorConnectionId = resolvedSingle.connection.id;
        modelPatch.executorModelId = resolvedSingle.modelId;
        modelPatch.executorReasoningEffort = resolvedSingle.reasoningEffort;
      }
    }

    const updatedModelSession = host.db.updateSessionModel(targetSessionId, modelPatch, runningIds);
    if (updatedModelSession) session = updatedModelSession;

    if (callerSessionId && targetSessionId === callerSessionId && resolvedSingle) {
      const apiKey = resolvedSingle.connection.requiresApiKey
        ? await host.secrets.get(resolvedSingle.connection.id)
        : undefined;
      if (resolvedSingle.connection.requiresApiKey && !apiKey) {
        throw new Error(`连接「${resolvedSingle.connection.name}」尚未配置 API Key，无法切换到该模型。`);
      }
      host.applySelfSessionOverride(targetSessionId, {
        connection: resolvedSingle.connection,
        apiKey,
        modelId: resolvedSingle.modelId,
        reasoningEffort: resolvedSingle.reasoningEffort,
        localPolicy: resolvedSingle.localPolicy,
      });
      appliedSelfOverride = true;
    }
  }

  if (typeof args.workflowMode === "string") {
    const rawMode = args.workflowMode.trim();
    if (rawMode === "default" || rawMode === "plan" || rawMode === "goal" || rawMode === "grill") {
      const updatedWf = host.db.updateSessionWorkflow(
        targetSessionId,
        { workflowMode: rawMode },
        runningIds,
      );
      if (updatedWf) {
        session = updatedWf;
        host.emit({
          type: "goal.updated",
          sessionId: targetSessionId,
          goalState: updatedWf.goalState,
          workflowMode: updatedWf.workflowMode,
        });
      }
    }
  }

  if (args.workspaceDir !== undefined || args.permissionMode !== undefined) {
    let nextPerm: PermissionMode | undefined;
    if (typeof args.permissionMode === "string") {
      const cand = args.permissionMode.trim() as PermissionMode;
      if (cand === "full") {
        const callerPerm = callerSessionId
          ? host.db.getSessionSummary(callerSessionId, runningIds)?.permissionMode
          : undefined;
        if (callerSessionId && callerPerm !== "full") {
          throw new Error("安全策略禁止通过工具调用将目标会话提权为「完全访问（full）」。");
        }
      }
      if (cand === "ask" || cand === "sensitive" || cand === "auto" || cand === "full") {
        nextPerm = cand;
      }
    }
    const nextWs =
      args.workspaceDir === null
        ? null
        : typeof args.workspaceDir === "string"
          ? args.workspaceDir.trim() || null
          : undefined;
    const updatedAccess = host.db.updateSessionAccess(
      targetSessionId,
      {
        ...(nextPerm ? { permissionMode: nextPerm } : {}),
        ...(nextWs !== undefined ? { workspaceDir: nextWs } : {}),
      },
      runningIds,
    );
    if (updatedAccess) {
      if (session.permissionMode !== updatedAccess.permissionMode || session.effectiveWorkspaceDir !== updatedAccess.effectiveWorkspaceDir) {
        host.resetToolApprovals(targetSessionId);
      }
      session = updatedAccess;
    }
  }

  host.emit({ type: "session.upserted", sessionId: session.id, session });
  return { session, adjustedEffort, appliedSelfOverride };
}

function seedForkedMessages(
  db: VatraDatabase,
  sourceSessionId: string,
  targetSessionId: string,
): number {
  const sourceDetail = db.getSessionDetail(sourceSessionId, new Set());
  if (!sourceDetail) {
    throw new Error(`找不到用于分叉的源会话：${sourceSessionId}`);
  }
  const sourceMsgs = sourceDetail.messages.slice(-40);
  let prevId: string | null = null;
  const nowBase = Date.now();
  sourceMsgs.forEach((orig, idx) => {
    const clonedId = `msg_${randomUUID()}`;
    const cloned: ChatMessage = {
      ...orig,
      id: clonedId,
      sessionId: targetSessionId,
      parentId: prevId,
      artifactIds: [],
      blindVerifications: [],
      subagentRuns: [],
      status: orig.status === "streaming" ? "completed" : orig.status,
      createdAt: nowBase + idx,
      updatedAt: nowBase + idx,
    };
    db.insertMessage(cloned);
    prevId = clonedId;
  });
  if (prevId) {
    db.setActiveLeaf(targetSessionId, prevId);
  }
  return sourceMsgs.length;
}

async function dispatchAndOptionallyWait(
  host: SessionMcpHost,
  opts: {
    targetSessionId: string;
    callerSessionId?: string;
    callerDepth: number;
    messageText: string;
    workflowMode?: WorkflowMode;
    whenBusy?: string;
    wait: boolean;
    timeoutMs: number;
    signal?: AbortSignal;
  },
): Promise<{ output: string; isError?: boolean; targetSessionId: string }> {
  const {
    targetSessionId,
    callerSessionId,
    callerDepth,
    messageText,
    workflowMode,
    whenBusy,
    wait,
    timeoutMs,
    signal,
  } = opts;

  if (callerDepth >= MAX_CROSS_SESSION_DEPTH) {
    return {
      isError: true,
      targetSessionId,
      output: `跨会话调用深度已达上限（${MAX_CROSS_SESSION_DEPTH} 跳），已阻止继续嵌套派遣以防循环互调。`,
    };
  }

  const runningIds = host.runningSessionIds();
  const target = host.db.getSessionSummary(targetSessionId, runningIds);
  if (!target) {
    return { isError: true, targetSessionId, output: `找不到目标会话：${targetSessionId}` };
  }

  const callerTitle = callerSessionId
    ? host.db.getSessionSummary(callerSessionId, runningIds)?.title ?? callerSessionId
    : null;
  const outgoing = callerSessionId
    ? `[来自会话「${callerTitle}」(${callerSessionId}) 的协同消息]\n\n${messageText}`
    : messageText;

  const busyPolicy = whenBusy || (wait ? "wait" : "error");
  if (host.isRunning(targetSessionId)) {
    if (busyPolicy === "queue") {
      await host.enqueueMessage(targetSessionId, outgoing);
      return {
        targetSessionId,
        output: JSON.stringify(
          {
            ok: true,
            queued: true,
            sessionId: targetSessionId,
            title: target.title,
            message: "目标会话当前正在运行，已将指令加入对方待发队列。",
          },
          null,
          2,
        ),
      };
    }
    if (busyPolicy === "steer") {
      const steered = await host.steerRun(targetSessionId, outgoing);
      return {
        targetSessionId,
        output: JSON.stringify(
          {
            ok: true,
            steered: true,
            sessionId: targetSessionId,
            title: target.title,
            runId: steered.runId,
            assistantMessageId: steered.assistantMessageId,
          },
          null,
          2,
        ),
      };
    }
    if (busyPolicy === "error") {
      return {
        isError: true,
        targetSessionId,
        output: `目标会话「${target.title}」(${targetSessionId}) 当前正在运行；如需排队请设 whenBusy: "queue"，或等待其完成后再发送。`,
      };
    }
    const idle = await host.waitForSessionIdle(targetSessionId, Math.min(timeoutMs, 60_000), signal);
    if (!idle) {
      return {
        isError: true,
        targetSessionId,
        output: `等待目标会话「${target.title}」空闲超时。`,
      };
    }
  }

  const launched = await host.dispatchSessionRun(targetSessionId, outgoing, {
    workflowMode,
    crossSessionDepth: callerDepth + 1,
  });

  if (!wait) {
    return {
      targetSessionId,
      output: JSON.stringify(
        {
          ok: true,
          dispatched: true,
          sessionId: targetSessionId,
          title: target.title,
          runId: launched.runId,
          assistantMessageId: launched.assistantMessageId,
          modelId: target.modelId,
          reasoningEffort: target.reasoningEffort,
        },
        null,
        2,
      ),
    };
  }

  let timedOut = false;
  let aborted = false;
  await new Promise<void>((resolveWait) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      resolveWait();
    };
    const onAbort = () => {
      aborted = true;
      finish();
    };
    const timer = setTimeout(() => {
      timedOut = true;
      finish();
    }, timeoutMs);
    timer.unref?.();
    if (signal?.aborted) {
      onAbort();
      return;
    }
    signal?.addEventListener("abort", onAbort, { once: true });
    void launched.donePromise.then(finish, finish);
  });

  const finalMsg = host.db.getMessage(launched.assistantMessageId);
  const latestSummary = host.db.getSessionSummary(targetSessionId, host.runningSessionIds()) ?? target;

  if (aborted) {
    return {
      isError: true,
      targetSessionId,
      output: `调用方已中断等待目标会话「${latestSummary.title}」(${targetSessionId}) 的回复。`,
    };
  }
  if (timedOut && finalMsg?.status === "streaming") {
    return {
      targetSessionId,
      output: JSON.stringify(
        {
          ok: true,
          timedOutWaiting: true,
          status: "streaming",
          sessionId: targetSessionId,
          title: latestSummary.title,
          assistantMessageId: launched.assistantMessageId,
          partialReply: finalMsg.content.slice(-2000),
          note: "目标会话仍在继续执行，稍后可用 read_session 查看最终输出。",
        },
        null,
        2,
      ),
    };
  }

  const ok = finalMsg?.status === "completed";
  const usage: TurnUsage | undefined = finalMsg?.usage;
  return {
    targetSessionId,
    ...(ok ? {} : { isError: true }),
    output: JSON.stringify(
      {
        ok,
        status: finalMsg?.status ?? "unknown",
        sessionId: targetSessionId,
        title: latestSummary.title,
        assistantMessageId: launched.assistantMessageId,
        modelId: finalMsg?.modelId ?? latestSummary.modelId,
        reasoningEffort: finalMsg?.reasoningEffort ?? latestSummary.reasoningEffort,
        reply: finalMsg?.content ?? "",
        ...(finalMsg?.errorText ? { error: finalMsg.errorText } : {}),
        ...(usage ? { usage } : {}),
      },
      null,
      2,
    ),
  };
}

export async function executeSessionMcpToolCall(
  host: SessionMcpHost,
  caller: {
    callerSessionId?: string;
    crossSessionDepth?: number;
    toolName: string;
    args: Record<string, unknown>;
    signal?: AbortSignal;
  },
): Promise<{ output: string; isError?: boolean; targetSessionId?: string }> {
  const tool = normalizeSessionMcpToolName(caller.toolName);
  const args = caller.args ?? {};
  const runningIds = host.runningSessionIds();

  try {
    if (tool === "list_sessions") {
      const q = typeof args.query === "string" ? args.query.trim().toLowerCase() : "";
      const projectId = typeof args.projectId === "string" ? args.projectId.trim() : "";
      const limit = Math.min(80, Math.max(1, Number(args.limit ?? 25) || 25));
      const all = host.db.listSessions(runningIds);
      const filtered = all
        .filter((s) => (!projectId || s.projectId === projectId))
        .filter((s) => (!q || s.title.toLowerCase().includes(q) || s.id.toLowerCase().includes(q)))
        .slice(0, limit)
        .map((s) => formatSessionRow(s, caller.callerSessionId));

      const includeModels = args.includeModels !== false;
      const connections = includeModels
        ? host.db
            .listConnections()
            .filter((c) => c.enabled)
            .map((c) => {
              const policy = resolveLocalPolicy(c);
              return {
                id: c.id,
                name: c.name,
                isLocal: c.isLocal,
                models: c.models.map((m) => ({
                  id: m.id,
                  label: m.label,
                  supportedEfforts:
                    c.isLocal && policy && (m.id === policy.apiModel || c.models.length === 1)
                      ? policy.supportedEfforts
                      : m.supportedEfforts,
                })),
              };
            })
        : undefined;
      const modelCombos = includeModels ? host.db.listModelCombos() : undefined;

      return {
        output: JSON.stringify(
          {
            currentSessionId: caller.callerSessionId ?? null,
            totalSessions: all.length,
            sessions: filtered,
            ...(includeModels ? { connections, modelCombos } : {}),
          },
          null,
          2,
        ),
      };
    }

    if (tool === "read_session") {
      const sid = resolveTargetSessionId(args.sessionId, caller.callerSessionId);
      const detail = host.db.getSessionDetail(sid, runningIds);
      if (!detail) {
        return { isError: true, output: `找不到指定会话：${sid}` };
      }
      const limit = Math.min(80, Math.max(1, Number(args.limit ?? 20) || 20));
      const recentMessages = detail.messages.slice(-limit).map((m) => ({
        id: m.id,
        role: m.role,
        status: m.status,
        modelId: m.modelId,
        reasoningEffort: m.reasoningEffort,
        content: m.content.length > 4000 ? `${m.content.slice(0, 4000)}\n...(已截断)` : m.content,
        ...(m.errorText ? { errorText: m.errorText } : {}),
        createdAt: m.createdAt,
      }));
      return {
        targetSessionId: sid,
        output: JSON.stringify(
          {
            session: formatSessionRow(detail.summary, caller.callerSessionId),
            totalVisibleMessages: detail.messages.length,
            recentMessages,
          },
          null,
          2,
        ),
      };
    }

    if (tool === "configure_session") {
      const sid = resolveTargetSessionId(args.sessionId, caller.callerSessionId);
      const res = await applySessionConfiguration(host, {
        targetSessionId: sid,
        callerSessionId: caller.callerSessionId,
        args,
      });
      return {
        targetSessionId: sid,
        output: JSON.stringify(
          {
            ok: true,
            appliedSelfOverride: res.appliedSelfOverride,
            adjustedEffort: res.adjustedEffort,
            session: formatSessionRow(res.session, caller.callerSessionId),
          },
          null,
          2,
        ),
      };
    }

    if (tool === "create_session") {
      const callerSummary = caller.callerSessionId
        ? host.db.getSessionSummary(caller.callerSessionId, runningIds)
        : undefined;
      const settings = host.db.getSettings();

      const fallbackConnId = callerSummary?.connectionId ?? settings.defaultExecutorConnectionId;
      const fallbackModelId = callerSummary?.modelId ?? settings.defaultExecutorModelId;
      const fallbackEffort = callerSummary?.reasoningEffort ?? settings.defaultExecutorEffort;

      const resolved = resolveModelSelectionForSession(host.db, {
        connectionId: typeof args.connectionId === "string" ? args.connectionId : undefined,
        modelId: typeof args.modelId === "string" ? args.modelId : undefined,
        reasoningEffort: args.reasoningEffort,
        fallback: {
          connectionId: fallbackConnId,
          modelId: fallbackModelId,
          reasoningEffort: fallbackEffort,
        },
      });

      const comboIdRaw = args.comboId;
      const combo =
        typeof comboIdRaw === "string" && comboIdRaw.trim()
          ? host.db.getModelCombo(comboIdRaw.trim())
          : undefined;
      const projectId =
        args.projectId === null
          ? null
          : typeof args.projectId === "string" && args.projectId.trim()
            ? args.projectId.trim()
            : (callerSummary?.projectId ?? null);
      const workspaceDir =
        args.workspaceDir === null
          ? null
          : typeof args.workspaceDir === "string" && args.workspaceDir.trim()
            ? args.workspaceDir.trim()
            : (callerSummary?.workspaceDir ?? null);

      const newId = `sess_${randomUUID()}`;
      const title =
        typeof args.title === "string" && args.title.trim() ? args.title.trim() : "新对话";

      let created = host.db.createSession({
        id: newId,
        title,
        connectionId: resolved.connection.id,
        modelId: resolved.modelId,
        reasoningEffort: resolved.reasoningEffort,
        dualModelEnabled: Boolean(combo) || Boolean(args.dualModelEnabled),
        comboId: combo?.id ?? null,
        plannerConnectionId: combo?.plannerConnectionId ?? resolved.connection.id,
        plannerModelId: combo?.plannerModelId ?? resolved.modelId,
        plannerReasoningEffort: combo?.plannerEffort ?? resolved.reasoningEffort,
        executorConnectionId: combo?.executorConnectionId ?? resolved.connection.id,
        executorModelId: combo?.executorModelId ?? resolved.modelId,
        executorReasoningEffort: combo?.executorEffort ?? resolved.reasoningEffort,
        projectId,
        permissionMode: callerSummary?.permissionMode ?? settings.defaultPermissionMode,
        workspaceDir,
      });

      if (typeof args.workflowMode === "string") {
        const wf = args.workflowMode.trim();
        if (wf === "default" || wf === "plan" || wf === "goal" || wf === "grill") {
          created = host.db.updateSessionWorkflow(created.id, { workflowMode: wf }, runningIds) ?? created;
        }
      }

      let forkedCount = 0;
      if (typeof args.forkFromSessionId === "string" && args.forkFromSessionId.trim()) {
        forkedCount = seedForkedMessages(host.db, args.forkFromSessionId.trim(), created.id);
      }

      created = host.db.getSessionSummary(created.id, runningIds) ?? created;
      host.emit({ type: "session.upserted", sessionId: created.id, session: created });

      const handoff = typeof args.handoffSummary === "string" ? args.handoffSummary.trim() : "";
      const initialMsg = typeof args.initialMessage === "string" ? args.initialMessage.trim() : "";
      const combinedInitial = [handoff ? `[任务交接背景]\n${handoff}` : "", initialMsg]
        .filter(Boolean)
        .join("\n\n");

      if (combinedInitial) {
        const timeoutMs = Math.min(600_000, Math.max(1000, Number(args.timeoutMs ?? 180_000) || 180_000));
        const wait = args.wait !== false;
        const dispatchRes = await dispatchAndOptionallyWait(host, {
          targetSessionId: created.id,
          callerSessionId: caller.callerSessionId,
          callerDepth: caller.crossSessionDepth ?? 0,
          messageText: combinedInitial,
          wait,
          timeoutMs,
          signal: caller.signal,
        });
        return dispatchRes;
      }

      return {
        targetSessionId: created.id,
        output: JSON.stringify(
          {
            ok: true,
            session: formatSessionRow(created, caller.callerSessionId),
            adjustedEffort: resolved.adjustedEffort,
            ...(forkedCount > 0 ? { forkedMessages: forkedCount } : {}),
          },
          null,
          2,
        ),
      };
    }

    if (tool === "send_session_message") {
      const targetId = String(args.sessionId ?? "").trim();
      if (!targetId) {
        return { isError: true, output: "必须提供目标 sessionId。" };
      }
      if (caller.callerSessionId && targetId === caller.callerSessionId) {
        return {
          isError: true,
          output:
            "不能通过 send_session_message 给当前正在执行的会话自己发消息；若需调整当前会话的模型或思考程度，请调用 configure_session。",
        };
      }
      const message = String(args.message ?? "").trim();
      if (!message) {
        return { isError: true, output: "发送的 message 内容不能为空。" };
      }

      const needsReconfig =
        args.connectionId !== undefined ||
        args.modelId !== undefined ||
        args.reasoningEffort !== undefined ||
        args.workflowMode !== undefined;
      if (needsReconfig) {
        await applySessionConfiguration(host, {
          targetSessionId: targetId,
          callerSessionId: caller.callerSessionId,
          args,
        });
      }

      const timeoutMs = Math.min(600_000, Math.max(1000, Number(args.timeoutMs ?? 180_000) || 180_000));
      const wait = args.wait !== false;
      return await dispatchAndOptionallyWait(host, {
        targetSessionId: targetId,
        callerSessionId: caller.callerSessionId,
        callerDepth: caller.crossSessionDepth ?? 0,
        messageText: message,
        whenBusy: typeof args.whenBusy === "string" ? args.whenBusy : undefined,
        wait,
        timeoutMs,
        signal: caller.signal,
      });
    }

    return { isError: true, output: `未知的 Vatra 会话 MCP 工具：${caller.toolName}` };
  } catch (err) {
    return {
      isError: true,
      output: errorMessage(err),
    };
  }
}

export async function handleSessionMcpJsonRpc(
  host: SessionMcpHost,
  payload: { jsonrpc?: string; id?: unknown; method?: string; params?: Record<string, unknown> },
  defaults?: { callerSessionId?: string; crossSessionDepth?: number },
): Promise<{ status: number; body: Record<string, unknown> | null }> {
  const method = String(payload?.method ?? "");
  const id = payload?.id ?? null;

  if (method === "notifications/initialized" || method === "notifications/cancelled") {
    return { status: 204, body: null };
  }

  if (method === "initialize") {
    return {
      status: 200,
      body: {
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: "2024-11-05",
          capabilities: { tools: {} },
          serverInfo: { name: "vatra-app-tools", version: VATRA_APP_VERSION },
        },
      },
    };
  }

  if (method === "ping") {
    return { status: 200, body: { jsonrpc: "2.0", id, result: {} } };
  }

  if (method === "tools/list") {
    return {
      status: 200,
      body: {
        jsonrpc: "2.0",
        id,
        result: {
          tools: SESSION_MCP_ALL_TOOL_DEFS.map((t) => ({
            name: t.name,
            description: t.description,
            inputSchema: t.inputSchema,
          })),
        },
      },
    };
  }

  if (method === "tools/call") {
    const rawParams = payload?.params ?? {};
    const toolName = String(rawParams.name ?? "").trim();
    const rawArgs =
      rawParams.arguments && typeof rawParams.arguments === "object" && !Array.isArray(rawParams.arguments)
        ? (rawParams.arguments as Record<string, unknown>)
        : {};
    const callerSessionId =
      typeof rawArgs.callerSessionId === "string" ? rawArgs.callerSessionId : defaults?.callerSessionId;
    const res = await executeSessionMcpToolCall(host, {
      callerSessionId,
      crossSessionDepth: defaults?.crossSessionDepth,
      toolName,
      args: rawArgs,
    });
    return {
      status: 200,
      body: {
        jsonrpc: "2.0",
        id,
        result: {
          content: [{ type: "text", text: res.output }],
          ...(res.isError ? { isError: true } : {}),
        },
      },
    };
  }

  return {
    status: 200,
    body: {
      jsonrpc: "2.0",
      id,
      error: { code: -32601, message: `Method not found: ${method}` },
    },
  };
}
