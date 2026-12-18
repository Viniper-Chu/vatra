import { executionHistory, planHasExecutionEvidence, planWasFulfilled } from "./plan-execution";
import { EXAM_GUIDANCE, ExamCheckpoint, ExamWorkflow, isExamTurn } from "./exam-workflow";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { repairAndParseToolArgs } from "../../shared/path-utils";
import type {
  AgentToolName,
  ChatMessage,
  ChatStreamEvent,
  ConnectionConfig,
  ProviderReplayState,
  SessionSummary,
  ThinkingSegment,
  TurnUsage,
  WorkbenchArtifact,
  WorkflowMode,
} from "../../shared/protocol";
import { TurnCheckpointCollector } from "../checkpoint-store";
import type { VatraDatabase } from "../db";
import type { ResolvedLocalPolicy } from "../local-qwen-probe";
import { getProtocolAdapter } from "../providers";
import { isRetryableStreamError } from "../providers/types";
import { buildAgentRuntimeContext } from "../tools/runtime-context";
import type { ToolRuntimeHost } from "../tools/tool-runtime-host";
import { ensureDefaultAgentWorkspace, extractReferencedFiles } from "../workspace-tools";
import { queryRelevantMemories } from "../memory-store";
import {
  autoCompactInFlightTurn,
  compactMessagesInternal,
  microcompactStaleToolOutputs,
} from "./context-compactor";
import { executeDualModelTurn } from "./dual-model-turn";
import { classifyTurnIntent, validateRoutedOutput } from "./intent-router";
import { buildLinearContinuationMessages } from "./step-checklist";
import { estimateMessageContextTokens, estimateTokens, measureMessageEffectiveTokens } from "./token-estimator";
import {
  formatConnectionError,
  resolveModelLabel,
  type ActiveRun,
  type PendingApprovalEntry,
  type PendingQuestionEntry,
  type TurnModeRuntimeContext,
} from "./runtime-helpers";
import { executeRoutedRepairPass, executeWorkflowOrSingleTurn } from "./turn-modes";

import { FILE_MUTATE_TOOLS } from "../../shared/tool-taxonomy";
/** 零产出前的瞬时故障整步重试次数与退避（毫秒）。 */
const STREAM_RETRY_LIMIT = 2;
const STREAM_RETRY_BACKOFF_MS = [1500, 4000];

function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(new DOMException("Aborted", "AbortError"));
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(new DOMException("Aborted", "AbortError"));
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

export interface TurnRunnerHost {
db: VatraDatabase;
toolHost: ToolRuntimeHost;
activeRuns: Map<string, ActiveRun>;
pendingApprovals: Map<string, PendingApprovalEntry>;
pendingQuestions: Map<string, PendingQuestionEntry>;
isDisposed(): boolean;
runningSessionIds(): ReadonlySet<string>;
emit(event: ChatStreamEvent): void;
startRun(sessionId: string, rawContent: string): Promise<unknown>;
}

export async function executeSessionRun(
host: TurnRunnerHost,
args: {
  activeRun: ActiveRun;
  session: SessionSummary;
  assistantMessage: ChatMessage;
  historyForProvider: ChatMessage[];
  connection: ConnectionConfig;
  apiKey?: string;
  modelId: string;
  reasoningEffort: ChatMessage["reasoningEffort"];
  localPolicy?: ResolvedLocalPolicy;
  plannerConnection: ConnectionConfig;
  plannerApiKey?: string;
  plannerLocalPolicy?: ResolvedLocalPolicy;
  executorConnection: ConnectionConfig;
  executorApiKey?: string;
  executorLocalPolicy?: ResolvedLocalPolicy;
  workflowMode: WorkflowMode;
  approvedPlanArtifact?: WorkbenchArtifact;
  resolveDone: () => void;
},
): Promise<void> {
  const {
    activeRun,
    session,
    assistantMessage,
    historyForProvider,
    connection,
    apiKey,
    modelId,
    reasoningEffort,
    localPolicy,
    plannerConnection,
    plannerApiKey,
    plannerLocalPolicy,
    executorConnection,
    executorApiKey,
    executorLocalPolicy,
    workflowMode,
    approvedPlanArtifact,
    resolveDone,
  } = args;
  const { sessionId, controller } = activeRun;

  let activeModelErrorConn = connection;
  let currentSegment: ThinkingSegment | null = null;
  let lastFlushAt = Date.now();
  let completedNormally = false;

  const boundWorkspaceRoot =
    session.effectiveWorkspaceDir && existsSync(session.effectiveWorkspaceDir)
      ? session.effectiveWorkspaceDir
      : null;
  const agentCwd = boundWorkspaceRoot ?? ensureDefaultAgentWorkspace(host.db.dataDir);
  const hasBoundWorkspace = Boolean(boundWorkspaceRoot);
  const lastRawUserMsg = [...historyForProvider].reverse().find((m) => m.role === "user");
  const priorAssistants = historyForProvider.filter((m) => m.role === "assistant");
  const lastPriorAssistant = priorAssistants[priorAssistants.length - 1];
  const priorRouteKind = [...priorAssistants]
    .reverse()
    .find((m) => m.patternTrace?.route?.kind && m.patternTrace.route.kind !== "clarify_fallback")
    ?.patternTrace?.route?.kind;
  const exam = isExamTurn(historyForProvider) ? new ExamWorkflow() : undefined;
  const routeResult = classifyTurnIntent({
    userText: lastRawUserMsg?.content ?? "",
    attachments: lastRawUserMsg?.attachments,
    hasBoundWorkspace,
    workflowMode,
    hasPriorTurns: priorAssistants.length > 0,
    priorRouteKind,
  });

  const project = session.projectId ? host.db.getProject(session.projectId) : undefined;
  const { extraSystemPrompt, extraReadOnlyTools, extraAllTools } =
    buildAgentRuntimeContext({
      db: host.db,
      boundWorkspaceRoot,
      agentCwd,
      projectId: session.projectId,
      projectCustomInstructions: project?.customInstructions,
    });

  const relevantMems = lastRawUserMsg?.content?.trim()
    ? queryRelevantMemories({
        dataDir: host.db.dataDir,
        workspaceRoot: boundWorkspaceRoot,
        projectId: session.projectId,
        queryText: lastRawUserMsg.content,
        limit: 5,
      })
    : [];
  const recalledMemories = relevantMems.map(({ entry, score }) => ({
    slug: entry.slug,
    name: entry.name,
    scope: entry.scope,
    type: entry.type,
    score,
  }));

  assistantMessage.patternTrace = {
    ...(assistantMessage.patternTrace ?? {}),
    route: routeResult.decision,
    ...(recalledMemories.length > 0
      ? {
          memory: {
            recalled: recalledMemories,
            saved: assistantMessage.patternTrace?.memory?.saved ?? [],
          },
        }
      : {}),
  };
  host.db.updateMessagePatternTrace(assistantMessage.id, assistantMessage.patternTrace);
  host.emit({
    type: "trace.updated",
    sessionId,
    messageId: assistantMessage.id,
    patternTrace: assistantMessage.patternTrace,
  });
  const collector = boundWorkspaceRoot
    ? new TurnCheckpointCollector(host.db, sessionId, assistantMessage.id, boundWorkspaceRoot)
    : undefined;

  // 读取历史上下文压缩摘要，并在 >55% 时先微压缩陈旧工具输出，仍 >75% 时自动折叠较早轮次
  const sessionSnap = host.db.getSessionDetail(sessionId, host.runningSessionIds());
  let compactedHistory = executionHistory(historyForProvider, approvedPlanArtifact);
  if (sessionSnap?.contextSummary && sessionSnap.compactedUntilMessageId) {
    const cutIdx = compactedHistory.findIndex((m) => m.id === sessionSnap.compactedUntilMessageId);
    const slicedTail = cutIdx >= 0 ? compactedHistory.slice(cutIdx + 1) : [];
    const tail =
      slicedTail.length > 0
        ? slicedTail
        : cutIdx >= 0
          ? compactedHistory.slice(-1)
          : compactedHistory.slice(-2);
    const summaryMsg: ChatMessage = {
      id: `ctx_sum_${sessionId}`,
      sessionId,
      parentId: null,
      role: "user",
      content: `[已压缩的历史对话记忆摘要]\n${sessionSnap.contextSummary}`,
      thinkingSegments: [],
      toolCalls: [],
      status: "completed",
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    compactedHistory = [summaryMsg, ...tail];
  }

  const activeModelTokens =
    connection.models.find((m) => m.id === modelId)?.contextTokens ??
    localPolicy?.contextTokens ??
    65536;
  const compactionTrigger =
    localPolicy?.compactionTriggerTokens ?? Math.floor(activeModelTokens * 0.75);
  const microTrigger = Math.min(compactionTrigger, Math.floor(activeModelTokens * 0.70));
  const sysOverheadTokens = estimateTokens(extraSystemPrompt ?? "") + 1200;
  const lastRealUncompactedIn =
    [...compactedHistory]
      .reverse()
      .find((m) => m.role === "assistant" && !m.id.startsWith("ctx_sum_") && (m.usage?.inputTokens ?? 0) > 0)
      ?.usage?.inputTokens ?? 0;
  let estTotalTokens = Math.max(
    sysOverheadTokens + compactedHistory.reduce((sum, m) => sum + estimateMessageContextTokens(m), 0),
    lastRealUncompactedIn,
  );
  if (estTotalTokens > microTrigger) {
    const assistantTurnCount = compactedHistory.filter((m) => m.role === "assistant").length;
    const micro = microcompactStaleToolOutputs(compactedHistory, assistantTurnCount <= 1 ? 0 : 1);
    if (micro.compactedTools > 0) {
      for (let i = 0; i < compactedHistory.length; i++) {
        const nextMsg = micro.messages[i];
        if (nextMsg && nextMsg !== compactedHistory[i] && nextMsg.role === "assistant") {
          host.db.updateMessage(nextMsg);
        }
      }
      compactedHistory = micro.messages;
      estTotalTokens = Math.max(
        sysOverheadTokens + compactedHistory.reduce((sum, m) => sum + estimateMessageContextTokens(m), 0),
        lastRealUncompactedIn,
      );
    }
  }
  if (compactedHistory.length >= 2 && estTotalTokens > compactionTrigger) {
    try {
      const tailCap = Math.floor(activeModelTokens * 0.50);
      let keepTail = Math.min(3, Math.max(1, compactedHistory.length - 1));
      while (keepTail > 1) {
        const tailToks =
          sysOverheadTokens +
          compactedHistory.slice(-keepTail).reduce((sum, m) => sum + measureMessageEffectiveTokens(m), 0);
        if (tailToks <= tailCap) break;
        keepTail -= 1;
      }
      const autoRes = await compactMessagesInternal(host.db, {
        sessionId,
        messages: compactedHistory,
        keepTail,
        connection,
        apiKey,
        modelId,
        signal: controller.signal,
      });
      if (autoRes.summaryText && autoRes.tailMessages.length > 0) {
        host.emit({
          type: "session.compacted",
          sessionId,
          contextSummary: autoRes.summaryText,
          compactedUntilMessageId: autoRes.lastCompactedId,
        });
        compactedHistory = [
          {
            id: `ctx_sum_${sessionId}`,
            sessionId,
            parentId: null,
            role: "user",
            content: `[已自动压缩的历史对话记忆摘要]\n${autoRes.summaryText}`,
            thinkingSegments: [],
            toolCalls: [],
            status: "completed",
            createdAt: Date.now(),
            updatedAt: Date.now(),
          },
          ...autoRes.tailMessages,
        ];
      }
    } catch {
      // 自动压缩失败不影响正常执行
    }
  }

  let inheritedPendingSteps = false;
  if (
    lastRawUserMsg &&
    lastPriorAssistant?.taskSteps &&
    lastPriorAssistant.taskSteps.some((s) => s.status === "pending" || s.status === "in_progress") &&
    /^(?:继续|接着|continue)/iu.test(lastRawUserMsg.content.trim())
  ) {
    inheritedPendingSteps = true;
    if (!assistantMessage.taskSteps || assistantMessage.taskSteps.length === 0) {
      let hasActive = false;
      const cloned = lastPriorAssistant.taskSteps.map((s) => {
        if (s.status === "in_progress") hasActive = true;
        return { ...s };
      });
      if (!hasActive) {
        const firstPending = cloned.find((s) => s.status === "pending");
        if (firstPending) firstPending.status = "in_progress";
      }
      assistantMessage.taskSteps = cloned;
      host.db.updateMessage(assistantMessage);
      host.emit({
        type: "steps.updated",
        sessionId,
        messageId: assistantMessage.id,
        steps: cloned,
      });
    }
  }

  // @file 快照与当轮尾部上下文均写入 referencedContextBlock 并由适配器固定渲染；同一轮前缀保持不可变以守护 KV 缓存
  const frozenHistory = compactedHistory.map((msg, idx) => {
    if (idx === compactedHistory.length - 1 && msg.role === "user") {
      const extraParts: string[] = [];
      if (
        boundWorkspaceRoot &&
        !msg.referencedContextBlock &&
        !msg.content.includes("[用户通过 @ 引用的工作区文件内容]")
      ) {
        const extracted = extractReferencedFiles(boundWorkspaceRoot, msg.content);
        if (extracted.contextBlock) extraParts.push(extracted.contextBlock);
      }
      if (
        relevantMems.length > 0 &&
        !msg.referencedContextBlock?.includes("[当前任务精准召回记忆]")
      ) {
        extraParts.push(
          `[当前任务精准召回记忆]\n${relevantMems
            .map(
              ({ entry, score }) =>
                `- **${entry.name}** [${entry.scope}/${entry.type}, 相关度 ${score}]：${entry.content.replace(/\s+/gu, " ").slice(0, 260)}`,
            )
            .join("\n")}`,
        );
      }
      if (!msg.referencedContextBlock?.includes("[路由策略：")) {
        extraParts.push(routeResult.guidancePrompt);
      }
      if (
        lastPriorAssistant?.taskSteps &&
        lastPriorAssistant.taskSteps.some((s) => s.status === "pending" || s.status === "in_progress") &&
        /^(?:继续|接着|continue)/iu.test(msg.content.trim()) &&
        !msg.referencedContextBlock?.includes("[待续分步进度]")
      ) {
        const doneTitles = lastPriorAssistant.taskSteps
          .filter((s) => s.status === "done")
          .map((s) => s.title)
          .join("；");
        const pendingTitles = lastPriorAssistant.taskSteps
          .filter((s) => s.status === "pending" || s.status === "in_progress")
          .map((s) => s.title)
          .join("；");
        extraParts.push(
          `[待续分步进度]${doneTitles ? ` 已完成：${doneTitles}。` : ""} 待继续推进：${pendingTitles}。请直接接着剩余未完成步骤继续使用工具推进直至交付完成，并用 update_steps 同步最新状态。`,
        );
      }
      if (extraParts.length > 0) {
        const nextRefBlock = [msg.referencedContextBlock?.trim(), ...extraParts]
          .filter(Boolean)
          .join("\n\n");
        if (!msg.id.startsWith("ctx_sum_")) {
          host.db.updateMessageReferencedContext(msg.id, nextRefBlock);
        }
        return {
          ...msg,
          referencedContextBlock: nextRefBlock,
        };
      }
    }
    return msg;
  });

  const frozenUserMsg =
    [...frozenHistory].reverse().find((m) => m.role === "user" && !m.id.startsWith("ctx_sum_")) ??
    lastRawUserMsg;

  const closeThinkingSegment = () => {
    if (!currentSegment) return;
    const endedAt = Date.now();
    currentSegment.endedAt = endedAt;
    currentSegment.durationMs = Math.max(100, endedAt - currentSegment.startedAt);
    currentSegment.tokens = estimateTokens(currentSegment.text);
    const closed = { ...currentSegment };
    currentSegment = null;
    host.emit({
      type: "thinking.segment.completed",
      sessionId,
      messageId: assistantMessage.id,
      segmentIndex: closed.index,
      durationMs: closed.durationMs,
      tokens: closed.tokens,
    });
  };

  const maybeFlush = (force = false) => {
    const now = Date.now();
    if (!force && now - lastFlushAt < 600) return;
    lastFlushAt = now;
    assistantMessage.updatedAt = now;
    host.db.updateMessage(assistantMessage);
  };

  let cumInputTokens = 0;
  let cumOutputTokens = 0;
  let cumReasoningTokens = 0;
  let cumCacheRead = 0;
  let lastUsageSnapshot: TurnUsage | undefined;

  const streamOneStep: TurnModeRuntimeContext["streamOneStep"] = async (opts) => {
    let {
      phase,
      stepConnection,
      stepApiKey,
      stepModelId,
      stepEffort,
      stepLocalPolicy,
      stepMessages,
      stepTools,
      stepToolChoice,
      stepSystemPrompt,
    } = opts;
    if (phase !== "plan" && activeRun.selfOverride) {
      stepConnection = activeRun.selfOverride.connection;
      stepApiKey = activeRun.selfOverride.apiKey;
      stepModelId = activeRun.selfOverride.modelId;
      stepEffort = activeRun.selfOverride.reasoningEffort;
      stepLocalPolicy = activeRun.selfOverride.localPolicy;
      assistantMessage.connectionId = stepConnection.id;
      assistantMessage.modelId = stepModelId;
      assistantMessage.reasoningEffort = stepEffort;
    }
    activeModelErrorConn = stepConnection;
    host.toolHost.delegation = {
      phase, connection: stepConnection, apiKey: stepApiKey, modelId: stepModelId,
      userGoal: lastRawUserMsg?.content ?? "",
      reasoningEffort: stepEffort ?? "low", localPolicy: stepLocalPolicy, tools: stepTools, extraSystemPrompt,
    };
    const adapter = getProtocolAdapter(stepConnection.protocol);
    const modelLabel = resolveModelLabel(stepConnection, stepModelId);
    let stepReasoning = "";
    let estimatedReasoning = 0;
    let stepText = "";
    let stepUsage: TurnUsage | undefined;
    let stepFinishReason: string | null = null;
    const incomingToolCalls: Array<{ id: string; name: AgentToolName; argsJson: string }> = [];

    const canFilterXmlDelta =
      stepToolChoice !== "none" && Boolean(stepTools && stepTools.length > 0);
    let xmlHoldback = "";
    let suppressXmlDelta = false;
    let xmlSuppressBuf = "";

    const isInsideMarkdownFence = (prefixText: string): boolean => {
      const matches = prefixText.match(/(?:^|\n)[ \t]*(?:```|~~~)/gu);
      return Boolean(matches && matches.length % 2 === 1);
    };

    const emitSafeTextDelta = (delta: string) => {
      if (!delta) return;
      host.emit({
        type: "text.delta",
        sessionId,
        messageId: assistantMessage.id,
        delta,
      });
    };

    const feedXmlTextDelta = (chunk: string) => {
      if (!canFilterXmlDelta) {
        emitSafeTextDelta(chunk);
        return;
      }
      let cursor = 0;
      while (cursor < chunk.length) {
        if (suppressXmlDelta) {
          xmlSuppressBuf += chunk.slice(cursor);
          const closeMatch = /<\/tool_call>/iu.exec(xmlSuppressBuf);
          if (!closeMatch) return;
          const afterClose = xmlSuppressBuf.slice(closeMatch.index + closeMatch[0].length);
          xmlSuppressBuf = "";
          suppressXmlDelta = false;
          chunk = afterClose;
          cursor = 0;
          continue;
        }
        const combined = xmlHoldback + chunk.slice(cursor);
        xmlHoldback = "";
        cursor = chunk.length;
        const lower = combined.toLowerCase();
        const tagIdx = lower.indexOf("<tool_call");
        if (tagIdx >= 0) {
          const uptoTag =
            stepText.slice(0, Math.max(0, stepText.length - combined.length)) +
            combined.slice(0, tagIdx);
          if (!isInsideMarkdownFence(uptoTag)) {
            emitSafeTextDelta(combined.slice(0, tagIdx));
            suppressXmlDelta = true;
            xmlSuppressBuf = "";
            chunk = combined.slice(tagIdx);
            cursor = 0;
            continue;
          }
        }
        let holdLen = 0;
        const maxCheck = Math.min(combined.length, 10);
        for (let len = maxCheck; len >= 1; len--) {
          const tailLower = combined.slice(-len).toLowerCase();
          if ("<tool_call".startsWith(tailLower)) {
            const uptoTail = stepText.slice(0, Math.max(0, stepText.length - len));
            if (!isInsideMarkdownFence(uptoTail)) {
              holdLen = len;
            }
            break;
          }
        }
        if (holdLen > 0) {
          emitSafeTextDelta(combined.slice(0, combined.length - holdLen));
          xmlHoldback = combined.slice(-holdLen);
        } else {
          emitSafeTextDelta(combined);
        }
      }
    };

    const stage = exam?.next(assistantMessage, stepEffort ?? "low");
    const started = Date.now();
    let overrun = false;
    let stepReplay: ProviderReplayState | undefined;
    const streamController = new AbortController();
    const streamSignal = AbortSignal.any([controller.signal, streamController.signal]);
    // 「零产出」判定：只要还没有任何推理/正文/工具调用落到界面上，瞬时故障（过载、限流、断流）就可以整步安全重试。
    let producedOutput = false;
    for (let attempt = 0; ; attempt++) {
      try {
        const stream = adapter.stream({
          connection: stepConnection,
          apiKey: stepApiKey,
          modelId: stepModelId,
          reasoningEffort: stage?.effort ?? stepEffort ?? "low",
          messages: stepMessages,
          tools: stepTools,
          toolChoice: stepToolChoice,
          extraSystemPrompt: stage ? [stepSystemPrompt, EXAM_GUIDANCE, stage.hint].filter(Boolean).join("\n\n") : stepSystemPrompt,
          localPolicy: stepLocalPolicy,
          signal: streamSignal,
        });

        for await (const ev of stream) {
          if (controller.signal.aborted) {
            throw new DOMException("Aborted", "AbortError");
          }
          if (ev.type === "reasoning-delta") {
            producedOutput = true;
            if (!currentSegment) {
              estimatedReasoning = 0;
              const startedAt = Date.now();
              currentSegment = {
                index: assistantMessage.thinkingSegments.length,
                text: "",
                phase,
                modelLabel,
                startedAt,
                durationMs: 0,
                tokens: 0,
              };
              assistantMessage.thinkingSegments.push(currentSegment);
              host.emit({
                type: "thinking.segment.started",
                sessionId,
                messageId: assistantMessage.id,
                segmentIndex: currentSegment.index,
                startedAt,
                phase,
                modelLabel,
              });
            }
            stepReasoning += ev.text;
            currentSegment.text += ev.text;
            assistantMessage.reasoningRaw = (assistantMessage.reasoningRaw ?? "") + ev.text;
            const elapsedMs = Date.now() - currentSegment.startedAt;
            // Incremental accounting avoids rescanning a growing segment on every token.
            for (let i = 0; i < ev.text.length; i++) estimatedReasoning += ev.text.charCodeAt(i) < 128 ? 1 / 3.8 : 0.72;
            const estimated = Math.max(1, Math.round(estimatedReasoning));
            currentSegment.durationMs = elapsedMs;
            currentSegment.tokens = estimated;
            host.emit({
              type: "thinking.delta",
              sessionId,
              messageId: assistantMessage.id,
              segmentIndex: currentSegment.index,
              delta: ev.text,
              elapsedMs,
              estimatedTokens: estimated,
            });
            maybeFlush();
            if (stage && !stepText.trim() && !incomingToolCalls.length &&
                (estimated >= stage.reasoningLimit || Date.now() - started > 240_000)) {
              overrun = true;
              streamController.abort();
              break;
            }
          } else if (ev.type === "text-delta") {
            producedOutput = true;
            closeThinkingSegment();
            stepText += ev.text;
            assistantMessage.content += ev.text;
            feedXmlTextDelta(ev.text);
            maybeFlush();
          } else if (ev.type === "tool-call-start") {
            producedOutput = true;
            closeThinkingSegment();
            host.emit({
              type: "tool.preparing",
              sessionId,
              messageId: assistantMessage.id,
              callId: ev.id,
              toolName: ev.name,
              startedAt: Date.now(),
            });
          } else if (ev.type === "tool-call") {
            producedOutput = true;
            closeThinkingSegment();
            incomingToolCalls.push({ id: ev.id, name: ev.name, argsJson: ev.argsJson });
          } else if (ev.type === "replay-state") {
            stepReplay = ev.state;
          } else if (ev.type === "usage") {
            stepUsage = ev.usage;
            if (ev.finishReason) stepFinishReason = ev.finishReason;
          }
        }
        break;
      } catch (error) {
        if (overrun || controller.signal.aborted) throw error;
        if (producedOutput || attempt >= STREAM_RETRY_LIMIT || !isRetryableStreamError(error)) throw error;
        await sleepAbortable(STREAM_RETRY_BACKOFF_MS[attempt] ?? 4000, controller.signal);
      }
    }

    if (xmlHoldback) {
      emitSafeTextDelta(xmlHoldback);
      xmlHoldback = "";
    }

    closeThinkingSegment();
    if (controller.signal.aborted) {
      throw new DOMException("Aborted", "AbortError");
    }

    if (
      incomingToolCalls.length === 0 &&
      stepToolChoice !== "none" &&
      stepTools &&
      stepTools.length > 0 &&
      stepText.includes("<tool_call>")
    ) {
      const allowedNames = new Set(stepTools.map((t) => t.name));
      const matchedBlocks: string[] = [];
      const parseQwenXmlToolCall = (inner: string): { name: string; argsJson: string } | null => {
        const fnMatch = /<function=([A-Za-z0-9_.-]+)>([\s\S]*?)<\/function>/iu.exec(inner);
        if (!fnMatch) return null;
        const fnName = fnMatch[1]?.trim() ?? "";
        if (!fnName || !allowedNames.has(fnName as AgentToolName)) return null;
        const fnBody = fnMatch[2] ?? "";
        const toolSchemaProps = (stepTools.find((t) => t.name === fnName)?.inputSchema?.properties ??
          {}) as Record<string, { type?: string }>;
        const argsObj: Record<string, unknown> = {};
        for (const pMatch of fnBody.matchAll(/<parameter=([A-Za-z0-9_.-]+)>([\s\S]*?)<\/parameter>/giu)) {
          const pName = pMatch[1]?.trim() ?? "";
          if (!pName) continue;
          let pValRaw = pMatch[2] ?? "";
          if (pValRaw.startsWith("\r\n")) pValRaw = pValRaw.slice(2);
          else if (pValRaw.startsWith("\n")) pValRaw = pValRaw.slice(1);
          if (pValRaw.endsWith("\r\n")) pValRaw = pValRaw.slice(0, -2);
          else if (pValRaw.endsWith("\n")) pValRaw = pValRaw.slice(0, -1);
          const expectedType = toolSchemaProps[pName]?.type;
          const trimmedVal = pValRaw.trim();
          if (expectedType === "number" || expectedType === "integer") {
            const num = Number(trimmedVal);
            argsObj[pName] = trimmedVal && Number.isFinite(num) ? num : pValRaw;
          } else if (expectedType === "boolean") {
            if (trimmedVal === "true") argsObj[pName] = true;
            else if (trimmedVal === "false") argsObj[pName] = false;
            else argsObj[pName] = pValRaw;
          } else if (expectedType === "array" || expectedType === "object") {
            try {
              argsObj[pName] = JSON.parse(trimmedVal);
            } catch {
              argsObj[pName] = pValRaw;
            }
          } else {
            argsObj[pName] = pValRaw;
          }
        }
        return { name: fnName, argsJson: JSON.stringify(argsObj) };
      };

      for (const m of stepText.matchAll(/<tool_call>\s*([\s\S]*?)\s*<\/tool_call>/giu)) {
        const inner = m[1]?.trim() ?? "";
        const qwenParsed = parseQwenXmlToolCall(inner);
        if (qwenParsed) {
          incomingToolCalls.push({
            id: `xml_call_${incomingToolCalls.length + 1}_${randomUUID().slice(0, 6)}`,
            name: qwenParsed.name as AgentToolName,
            argsJson: qwenParsed.argsJson,
          });
          matchedBlocks.push(m[0]);
          continue;
        }
        const parsedBlock = repairAndParseToolArgs(inner);
        if (!parsedBlock.ok) continue;
        const rawToolName = String(parsedBlock.value.name ?? parsedBlock.value.tool ?? "").trim();
        if (!rawToolName || !allowedNames.has(rawToolName as AgentToolName)) continue;
        const rawArgs =
          parsedBlock.value.arguments ??
          parsedBlock.value.args ??
          parsedBlock.value.input ??
          parsedBlock.value.params ??
          {};
        let argsJson = "{}";
        if (typeof rawArgs === "string") {
          const innerArgs = repairAndParseToolArgs(rawArgs);
          argsJson = innerArgs.ok ? JSON.stringify(innerArgs.value) : rawArgs;
        } else if (rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs)) {
          argsJson = JSON.stringify(rawArgs);
        }
        incomingToolCalls.push({
          id: `xml_call_${incomingToolCalls.length + 1}_${randomUUID().slice(0, 6)}`,
          name: rawToolName as AgentToolName,
          argsJson,
        });
        matchedBlocks.push(m[0]);
      }

      const prevStepText = stepText;
      let cleanedStepText = stepText;
      if (matchedBlocks.length > 0) {
        for (const blk of matchedBlocks) {
          cleanedStepText = cleanedStepText.replace(blk, "");
        }
      }
      const unclosedMatch = /<tool_call>[\s\S]*$/iu.exec(cleanedStepText);
      const hadUnclosedXmlToolCall = Boolean(unclosedMatch && incomingToolCalls.length === 0);
      if (unclosedMatch) {
        cleanedStepText = cleanedStepText.slice(0, unclosedMatch.index);
      }
      if (matchedBlocks.length > 0 || unclosedMatch) {
        cleanedStepText = cleanedStepText.replace(/\n{3,}/gu, "\n\n").trim();
        if (assistantMessage.content.endsWith(prevStepText)) {
          const prefix = assistantMessage.content.slice(0, assistantMessage.content.length - prevStepText.length);
          assistantMessage.content = cleanedStepText ? `${prefix}${cleanedStepText}` : prefix.replace(/\s+$/u, "");
        }
        stepText = cleanedStepText;
      }
      if (hadUnclosedXmlToolCall && stepFinishReason !== "length") {
        stepFinishReason = "truncated_tool_call";
      }
    }

    if (stepUsage || stepText || stepReasoning || incomingToolCalls.length > 0) {
      const estReason = stepUsage?.reasoningTokens || estimateTokens(stepReasoning);
      const estOut = stepUsage?.outputTokens || estimateTokens(stepText) + estReason;
      const stepIn = stepUsage?.inputTokens ?? 0;
      const stepCache = stepUsage?.cacheReadTokens ?? 0;
      host.db.recordUsageEvent({
        id: `ue_${randomUUID()}`,
        sessionId,
        messageId: assistantMessage.id,
        connectionId: stepConnection.id,
        connectionName: stepConnection.name,
        modelId: stepModelId,
        phase,
        inputTokens: stepIn,
        outputTokens: estOut,
        reasoningTokens: estReason,
        cacheReadTokens: stepCache,
        promptMs: stepUsage?.promptMs ?? null,
        tokensPerSecond: stepUsage?.tokensPerSecond ?? null,
      });

      if (stepUsage) {
        cumInputTokens = stepIn;
        cumCacheRead = stepCache;
      }
      cumOutputTokens += estOut;
      cumReasoningTokens += estReason;
      lastUsageSnapshot = {
        inputTokens: cumInputTokens,
        outputTokens: cumOutputTokens,
        reasoningTokens: cumReasoningTokens,
        cacheReadTokens: cumCacheRead,
        cacheHitRate: stepUsage?.cacheHitRate ?? (cumInputTokens > 0 ? Math.min(1, cumCacheRead / cumInputTokens) : null),
        promptMs: stepUsage?.promptMs ?? null,
        tokensPerSecond: stepUsage?.tokensPerSecond ?? null,
      };
      assistantMessage.usage = lastUsageSnapshot;
      host.emit({
        type: "turn.usage",
        sessionId,
        messageId: assistantMessage.id,
        usage: lastUsageSnapshot,
      });
    }

    exam?.record(Date.now() - started, stepUsage?.reasoningTokens || estimateTokens(stepReasoning), overrun);
    if (overrun) {
      // Only retry a reasoning-only response. No user text or tool side effect is replayed.
      return streamOneStep({
        ...opts,
        stepEffort: "off",
        stepSystemPrompt: [opts.stepSystemPrompt, "上一轮只有推理，没有发出动作。请直接执行下一项具体操作或说明未完成的核验。"].filter(Boolean).join("\n"),
      });
    }
    const stepRecordMeta = {
      ...(stepReasoning ? { reasoning: stepReasoning } : {}),
      ...(stepReplay && incomingToolCalls.length > 0 ? { replay: stepReplay } : {}),
    };
    return { stepReasoning, stepText, incomingToolCalls, stepUsage, finishReason: stepFinishReason, stepRecordMeta };
  };

  const finishPlan = (success: boolean) => {
    if (approvedPlanArtifact) {
      const doneArtifact = host.db.upsertArtifact({
        id: approvedPlanArtifact.id,
        sessionId,
        messageId: approvedPlanArtifact.messageId,
        kind: approvedPlanArtifact.kind,
        title: approvedPlanArtifact.title,
        content: approvedPlanArtifact.content,
        meta: {
          ...approvedPlanArtifact.meta,
          approvalStatus: success ? "completed" : "incomplete",
        },
      });
      host.emit({
        type: "artifact.upserted",
        sessionId,
        messageId: doneArtifact.messageId,
        artifact: doneArtifact,
      });
    }
  };

  try {
    const lastUserContent = [...frozenHistory].reverse().find((m) => m.role === "user")?.content ?? "";
    const resetSessionWorkflowToDefault = () => {
      const updated = host.db.updateSessionWorkflow(
        sessionId,
        { workflowMode: "default" },
        host.runningSessionIds(),
      );
      if (updated) {
        host.emit({
          type: "goal.updated",
          sessionId,
          goalState: updated.goalState,
          workflowMode: "default",
        });
      }
    };

    const modeCtx: TurnModeRuntimeContext = {
      db: host.db,
      toolHost: host.toolHost,
      runningSessionIds: () => host.runningSessionIds(),
      pendingApprovals: host.pendingApprovals,
      pendingQuestions: host.pendingQuestions,
      emit: (ev) => host.emit(ev),
      sessionId,
      session,
      assistantMessage,
      agentCwd,
      hasBoundWorkspace,
      boundWorkspaceRoot,
      workflowMode,
      crossSessionDepth: activeRun.crossSessionDepth,
      extraSystemPrompt,
      extraReadOnlyTools,
      extraAllTools,
      approvedPlanArtifact,
      frozenHistory,
      lastUserContent,
      inheritedPendingSteps,
      controller,
      collector,
      maybeFlush,
      resetSessionWorkflowToDefault,
      streamOneStep,
      compactInFlightIfNeeded: async (compactOpts) => {
        const limit =
          compactOpts.contextLimit ??
          compactOpts.stepConnection.models.find((m) => m.id === compactOpts.stepModelId)?.contextTokens ??
          localPolicy?.contextTokens ??
          65536;
        const trigger = Math.floor(limit * 0.75);
        const realIn = compactOpts.stepUsage?.inputTokens ?? 0;
        const promptPreview = buildLinearContinuationMessages(
          compactOpts.workingHistory,
          assistantMessage,
          compactOpts.continuationSegments,
        );
        const promptEst =
          sysOverheadTokens + promptPreview.reduce((sum, m) => sum + estimateMessageContextTokens(m), 0);
        const hitLength = compactOpts.finishReason === "length";
        const nearCap =
          hitLength ||
          (realIn > 0 && (realIn >= trigger || limit - realIn < 6000)) ||
          promptEst >= trigger;
        if (!nearCap) {
          return {
            compacted: false,
            nextHistory: compactOpts.workingHistory,
            nextSegments: compactOpts.continuationSegments,
          };
        }
        const keepTailSteps = hitLength ? (compactOpts.continuationSegments.length <= 2 ? 0 : 1) : 2;
        if (
          !hitLength &&
          compactOpts.workingHistory.length === 1 &&
          compactOpts.workingHistory[0]?.id.startsWith("ctx_sum_") &&
          compactOpts.continuationSegments.length <= keepTailSteps
        ) {
          return {
            compacted: false,
            nextHistory: compactOpts.workingHistory,
            nextSegments: compactOpts.continuationSegments,
          };
        }
        const res = await autoCompactInFlightTurn({
          db: host.db,
          sessionId,
          workingHistory: compactOpts.workingHistory,
          continuationSegments: compactOpts.continuationSegments,
          connection: compactOpts.stepConnection,
          apiKey: compactOpts.stepApiKey,
          modelId: compactOpts.stepModelId,
          taskSteps: assistantMessage.taskSteps,
          keepTailSteps,
          originalUserMessage: compactOpts.originalUserMessage ?? frozenUserMsg,
          signal: controller.signal,
          emit: (ev) => host.emit(ev),
        });
        return {
          compacted: res.compacted,
          nextHistory: res.nextHistory,
          nextSegments: res.nextSegments,
        };
      },
      connection,
      apiKey,
      modelId,
      reasoningEffort,
      localPolicy,
      plannerConnection,
      plannerApiKey,
      plannerLocalPolicy,
      executorConnection,
      executorApiKey,
      executorLocalPolicy,
    };
    if ((workflowMode === "plan" || workflowMode === "grill" || workflowMode === "goal" || !session.dualModelEnabled) || approvedPlanArtifact) {
      await executeWorkflowOrSingleTurn(modeCtx);
    } else {
      await executeDualModelTurn(modeCtx);
    }

    if (
      workflowMode === "default" &&
      !activeRun.steerRequested &&
      !host.pendingApprovals.has(sessionId) &&
      !host.pendingQuestions.has(sessionId) &&
      !controller.signal.aborted
    ) {
      const routeCheck = validateRoutedOutput({
        route: routeResult.decision,
        assistantMessage,
        userText: lastUserContent,
      });
      if (!routeCheck.valid && routeCheck.correctionPrompt) {
        assistantMessage.patternTrace = {
          ...(assistantMessage.patternTrace ?? {}),
          route: { ...routeResult.decision, rerouted: true },
        };
        host.emit({
          type: "trace.updated",
          sessionId,
          messageId: assistantMessage.id,
          patternTrace: assistantMessage.patternTrace,
        });
        await executeRoutedRepairPass(modeCtx, routeCheck.correctionPrompt);
      }
    }
    if (lastUsageSnapshot) {
      assistantMessage.usage = lastUsageSnapshot;
      host.emit({
        type: "turn.usage",
        sessionId,
        messageId: assistantMessage.id,
        usage: lastUsageSnapshot,
      });
    }

    const sanitizeFinalMessageStates = (abortedRun: boolean) => {
      const now = Date.now();
      let toolsDirty = false;
      for (const tc of assistantMessage.toolCalls ?? []) {
        if (tc.status === "running" || tc.status === "awaiting_approval") {
          tc.status = abortedRun ? "denied" : "error";
          tc.isError = true;
          tc.endedAt = tc.endedAt ?? now;
          toolsDirty = true;
        }
      }
      if (toolsDirty && assistantMessage.agentSteps) {
        for (const st of assistantMessage.agentSteps) {
          for (const tc of st.toolCalls) {
            if (tc.isError === undefined && (tc as { status?: string }).status === "running") {
              tc.isError = true;
            }
          }
        }
      }
      if (assistantMessage.taskSteps && assistantMessage.taskSteps.length > 0) {
        const usedExplicitSteps = Boolean(
          assistantMessage.agentSteps?.some((st) => st.toolCalls.some((tc) => tc.name === "update_steps")),
        );
        const canPromoteDone =
          !abortedRun &&
          (!approvedPlanArtifact || planHasExecutionEvidence(approvedPlanArtifact, assistantMessage)) &&
          !assistantMessage.taskSteps.some((s) => s.status === "failed") &&
          (!usedExplicitSteps
            ? assistantMessage.taskSteps.some((s) => s.status === "in_progress" || s.status === "pending")
            : !assistantMessage.taskSteps.some((s) => s.status === "pending") &&
              assistantMessage.taskSteps.some((s) => s.status === "in_progress"));
        let stepsChanged = false;
        assistantMessage.taskSteps = assistantMessage.taskSteps.map((s) => {
          if (canPromoteDone && (s.status === "in_progress" || (!usedExplicitSteps && s.status === "pending"))) {
            stepsChanged = true;
            return { ...s, status: "done" };
          }
          if (!canPromoteDone && s.status === "in_progress") {
            stepsChanged = true;
            return { ...s, status: "pending" };
          }
          return s;
        });
        if (stepsChanged) {
          host.emit({
            type: "steps.updated",
            sessionId,
            messageId: assistantMessage.id,
            steps: assistantMessage.taskSteps,
          });
        }
      }
    };

    sanitizeFinalMessageStates(false);

    assistantMessage.status = "completed";
    assistantMessage.updatedAt = Date.now();
    host.db.updateMessage(assistantMessage);
    completedNormally = true;
    try {
      const changedFileCount = (assistantMessage.toolCalls ?? []).filter(
        (tc) =>
          tc.status === "completed" &&
          (FILE_MUTATE_TOOLS.has(tc.name) || Boolean(tc.diffStat)),
      ).length;
      host.db.recordInteractionTelemetry({
        eventType: "turn_completed",
        sessionId,
        messageId: assistantMessage.id,
        detail: {
          durationMs: Math.max(0, assistantMessage.updatedAt - assistantMessage.createdAt),
          toolCount: (assistantMessage.toolCalls ?? []).length,
          changedFileCount,
          modelId: assistantMessage.modelId ?? "",
        },
      });
    } catch {
      // 遥测失败不影响主流程完成
    }
    if (approvedPlanArtifact) finishPlan(planWasFulfilled(approvedPlanArtifact, assistantMessage));
    host.emit({
      type: "run.completed",
      sessionId,
      messageId: assistantMessage.id,
      message: assistantMessage,
    });
  } catch (error) {
    closeThinkingSegment();
    if (approvedPlanArtifact) finishPlan(false);
    if (error instanceof ExamCheckpoint) {
      assistantMessage.content += "\n\n" + error.message;
      assistantMessage.agentSteps?.push({
        stepIndex: assistantMessage.agentSteps.length,
        content: error.message,
        toolCalls: [],
      });
    }
    const aborted = error instanceof ExamCheckpoint || controller.signal.aborted || (error instanceof Error && error.name === "AbortError");
    const now = Date.now();
    for (const tc of assistantMessage.toolCalls ?? []) {
      if (tc.status === "running" || tc.status === "awaiting_approval") {
        tc.status = aborted ? "denied" : "error";
        tc.isError = true;
        tc.endedAt = tc.endedAt ?? now;
      }
    }
    if (assistantMessage.taskSteps && assistantMessage.taskSteps.some((s) => s.status === "in_progress")) {
      assistantMessage.taskSteps = assistantMessage.taskSteps.map((s) =>
        s.status === "in_progress" ? { ...s, status: "pending" } : s,
      );
      host.emit({
        type: "steps.updated",
        sessionId,
        messageId: assistantMessage.id,
        steps: assistantMessage.taskSteps,
      });
    }
    if (aborted) {
      assistantMessage.status = "stopped";
      if (activeRun.steerRequested) {
        assistantMessage.steered = true;
      }
      assistantMessage.updatedAt = Date.now();
      host.db.updateMessage(assistantMessage);
      host.emit({
        type: "run.stopped",
        sessionId,
        messageId: assistantMessage.id,
        message: assistantMessage,
      });
    } else {
      const msg = formatConnectionError(error, activeModelErrorConn);
      assistantMessage.status = "error";
      assistantMessage.errorText = msg;
      assistantMessage.updatedAt = Date.now();
      host.db.updateMessage(assistantMessage);
      host.emit({
        type: "run.error",
        sessionId,
        messageId: assistantMessage.id,
        errorText: msg,
        message: assistantMessage,
      });
    }
  } finally {
    host.activeRuns.delete(sessionId);
    resolveDone();
  }

  if (completedNormally && !activeRun.steerRequested && !host.isDisposed()) {
    const { popped, remaining } = host.db.popNextQueuedMessage(sessionId);
    if (popped) {
      host.emit({ type: "queue.updated", sessionId, queuedMessages: remaining });
      void host.startRun(sessionId, popped.content).catch(() => undefined);
    }
  }
}
