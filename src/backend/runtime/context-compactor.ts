import type {
  AgentStepRecord,
  ChatMessage,
  ChatStreamEvent,
  ConnectionConfig,
  TaskStepItem,
} from "../../shared/protocol";
import type { VatraDatabase } from "../db";
import type { SecretStore } from "../keychain";
import type { ActiveRun } from "./runtime-helpers";
import type { LinearContinuationSegment } from "./step-checklist";
import { compactionTriggerFor, DEFAULT_CONTEXT_WINDOW_TOKENS, measureMessageEffectiveTokens } from "../../shared/token-estimator";
import { resolveLocalPolicy, type ResolvedLocalPolicy } from "../local-qwen-probe";

import { runSingleShotCompletion } from "./model-step";
import { createChatMessage } from "../../shared/chat-message";
function truncateStepToolOutput(
  output: string,
  isDeepOld: boolean,
  maxOutputChars: number,
  normalLabel: string,
  tailLen: number,
): string | null {
  const limit = isDeepOld ? 560 : maxOutputChars;
  if (output.length <= limit) return null;
  if (isDeepOld) {
    const omitted = output.length - 480;
    return `${output.slice(0, 320)}\n...[极早步骤输出已二次摘要，省去 ${omitted} 字符]...\n${output.slice(-160)}`;
  }
  const omitted = output.length - (700 + tailLen);
  return `${output.slice(0, 700)}\n...[${normalLabel} ${omitted} 字符；如需重查可按行号 read_file]...\n${output.slice(-tailLen)}`;
}

/**
 * 单轮长链路执行期间的滚动微压缩：在步骤数与累计工具输出/思考超过安全水位时，
 * 清理较早步骤的思考过程（仅保留最近 2 步思考）并折叠较早步骤超过阈值的工具输出（保留最近 keepRecentSteps 步完整输出）。
 */
export function compactInFlightSteps(
  steps: AgentStepRecord[],
  keepRecentSteps = 4,
  maxOutputChars = 1400,
  totalTriggerChars = 32_000,
): { compactedTools: number; compactedReasoning: number } {
  let totalOutputChars = 0;
  let totalReasoningChars = 0;
  for (const st of steps) {
    if (typeof st.reasoning === "string") totalReasoningChars += st.reasoning.length;
    for (const tc of st.toolCalls ?? []) {
      if (typeof tc.output === "string") totalOutputChars += tc.output.length;
    }
  }

  let compactedReasoning = 0;
  if (steps.length > 3 && totalOutputChars + totalReasoningChars > totalTriggerChars) {
    const reasonCutoff = steps.length - 2;
    for (let i = 0; i < reasonCutoff; i++) {
      const st = steps[i];
      if (st?.reasoning) {
        st.reasoning = "";
        compactedReasoning += 1;
      }
      // 厂商只强制要求最后一步回放思考签名；早期步骤一并释放以控制上下文体积
      if (st?.replay) delete st.replay;
    }
  }

  if (steps.length <= keepRecentSteps + 2 || totalOutputChars <= totalTriggerChars) {
    return { compactedTools: 0, compactedReasoning };
  }

  const cutoff = steps.length - keepRecentSteps;
  const deepCutoff = steps.length > 32 ? steps.length - 24 : -1;
  let compactedTools = 0;
  for (let i = 0; i < cutoff; i++) {
    const st = steps[i];
    if (!st?.toolCalls?.length) continue;
    const isDeepOld = i < deepCutoff;
    for (let j = 0; j < st.toolCalls.length; j++) {
      const tc = st.toolCalls[j]!;
      if (typeof tc.output !== "string") continue;
      const nextOut = truncateStepToolOutput(
        tc.output,
        isDeepOld,
        maxOutputChars,
        "本轮前序步骤输出已折叠",
        500,
      );
      if (nextOut === null) continue;
      tc.output = nextOut;
      compactedTools += 1;
    }
  }
  return { compactedTools, compactedReasoning };
}

/**
 * 面向 continuationSegments 的前缀稳态水位批压缩：
 * 当累计负载未跨越 watermarkChars 时完全保持历史步骤不可变，守护 KV 缓存前缀命中；
 * 一旦越线，仅对较早的非活跃克隆步骤执行一次性截断降载，绝不篡改 stepsSoFar 原始轨迹。
 */
export function compactContinuationSegmentsBatch(
  segments: LinearContinuationSegment[],
  opts?: {
    keepRecentSteps?: number;
    watermarkChars?: number;
    maxOutputChars?: number;
  },
): { compacted: boolean; compactedTools: number; compactedReasoning: number } {
  const keepRecentSteps = opts?.keepRecentSteps ?? 6;
  const watermarkChars = opts?.watermarkChars ?? 48_000;
  const maxOutputChars = opts?.maxOutputChars ?? 1400;

  const agentStepIndices: number[] = [];
  let totalChars = 0;
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i]!;
    if (seg.kind !== "agent_step") continue;
    agentStepIndices.push(i);
    if (seg.step.reasoning) totalChars += seg.step.reasoning.length;
    if (seg.step.content) totalChars += seg.step.content.length;
    for (const tc of seg.step.toolCalls ?? []) {
      if (typeof tc.output === "string") totalChars += tc.output.length;
    }
  }

  if (agentStepIndices.length <= keepRecentSteps + 2 || totalChars <= watermarkChars) {
    return { compacted: false, compactedTools: 0, compactedReasoning: 0 };
  }

  const cutoffPos = agentStepIndices.length - keepRecentSteps;
  const deepPos = agentStepIndices.length > 24 ? agentStepIndices.length - 24 : -1;
  let compactedTools = 0;
  let compactedReasoning = 0;

  for (let pos = 0; pos < cutoffPos; pos++) {
    const segIdx = agentStepIndices[pos]!;
    const seg = segments[segIdx]!;
    if (seg.kind !== "agent_step") continue;
    const orig = seg.step;
    const isDeepOld = pos < deepPos;
    const stripReasoning = Boolean(orig.reasoning);
    let toolsChanged = false;
    const nextCalls = orig.toolCalls.map((tc) => {
      if (typeof tc.output !== "string") return tc;
      const nextOut = truncateStepToolOutput(
        tc.output,
        isDeepOld,
        maxOutputChars,
        "早先步骤输出已批压缩，省去",
        450,
      );
      if (nextOut === null) return tc;
      toolsChanged = true;
      compactedTools += 1;
      return { ...tc, output: nextOut };
    });

    if (stripReasoning) compactedReasoning += 1;
    if (stripReasoning || toolsChanged) {
      segments[segIdx] = {
        kind: "agent_step",
        step: {
          ...orig,
          ...(stripReasoning ? { reasoning: "", replay: undefined } : {}),
          toolCalls: nextCalls,
        },
      };
    }
  }

  return {
    compacted: compactedTools > 0 || compactedReasoning > 0,
    compactedTools,
    compactedReasoning,
  };
}

export function microcompactStaleToolOutputs(
  messages: ChatMessage[],
  keepRecentAssistantTurns = 2,
  maxToolOutputChars = 1800,
): { messages: ChatMessage[]; compactedTools: number; compactedReasoning: number } {
  const assistantIndices: number[] = [];
  for (let i = 0; i < messages.length; i++) {
    if (messages[i]?.role === "assistant") {
      assistantIndices.push(i);
    }
  }
  if (keepRecentAssistantTurns >= assistantIndices.length) {
    return { messages, compactedTools: 0, compactedReasoning: 0 };
  }
  const protectedSet = new Set(
    keepRecentAssistantTurns > 0 ? assistantIndices.slice(-keepRecentAssistantTurns) : [],
  );
  let compactedTools = 0;
  let compactedReasoning = 0;
  const nextMessages = messages.map((msg, idx) => {
    if (msg.role !== "assistant" || protectedSet.has(idx) || !msg.agentSteps || msg.agentSteps.length === 0) {
      return msg;
    }
    let msgChanged = false;
    const nextSteps = msg.agentSteps.map((step) => {
      let stepChanged = false;
      const nextCalls = (step.toolCalls ?? []).map((tc) => {
        if (typeof tc.output !== "string" || tc.output.length <= maxToolOutputChars) {
          return tc;
        }
        stepChanged = true;
        compactedTools++;
        const head = tc.output.slice(0, 900);
        const tail = tc.output.slice(-400);
        return {
          ...tc,
          output: `${head}\n...[历史工具输出已微压缩，原长 ${tc.output.length} 字符；如需最新全文可重新按行读取]...\n${tail}`,
        };
      });
      const clearedStepReasoning = Boolean(step.reasoning);
      if (clearedStepReasoning) compactedReasoning += 1;
      if (!stepChanged && !clearedStepReasoning && !step.replay) return step;
      msgChanged = true;
      return {
        ...step,
        ...(step.reasoning ? { reasoning: undefined } : {}),
        ...(step.replay ? { replay: undefined } : {}),
        toolCalls: nextCalls,
      };
    });
    const clearedRawReasoning = Boolean(msg.reasoningRaw);
    if (clearedRawReasoning) {
      msgChanged = true;
      compactedReasoning += 1;
    }
    return msgChanged
      ? {
          ...msg,
          ...(clearedRawReasoning ? { reasoningRaw: undefined } : {}),
          agentSteps: nextSteps,
        }
      : msg;
  });
  return {
    messages: compactedTools > 0 || compactedReasoning > 0 ? nextMessages : messages,
    compactedTools,
    compactedReasoning,
  };
}


function buildCompactTranscript(messages: ChatMessage[], extraSteps?: AgentStepRecord[], taskSteps?: TaskStepItem[]): string {
  const parts: string[] = [];
  for (const m of messages) {
    const who = m.role === "user" ? "用户" : "助手";
    const directTools = (m.toolCalls ?? []).map((t) => `${t.title}(${t.status})`).join("、");
    const stepTools = (m.agentSteps ?? [])
      .flatMap((s) => s.toolCalls ?? [])
      .map((tc) => {
        const snippet = tc.output ? tc.output.replace(/\s+/gu, " ").slice(0, 240) : "";
        return `  - [${tc.name}] ${snippet}`;
      })
      .slice(-24);
    const stepText = [
      `[${who}] ${m.content.slice(0, 1200)}`,
      directTools ? `  工具列表：${directTools.slice(0, 400)}` : "",
      stepTools.length > 0 ? `  关键步骤输出：\n${stepTools.join("\n")}` : "",
    ]
      .filter(Boolean)
      .join("\n");
    parts.push(stepText);
  }
  if (extraSteps && extraSteps.length > 0) {
    const stepLines = extraSteps.map((st) => {
      const tcLines = st.toolCalls
        .map((tc) => `  - [${tc.name}] ${String(tc.output ?? "").replace(/\s+/gu, " ").slice(0, 260)}`)
        .join("\n");
      return `[执行步骤 ${st.stepIndex + 1}] ${(st.content ?? "").slice(0, 400)}\n${tcLines}`.trim();
    });
    parts.push(stepLines.join("\n"));
  }
  if (taskSteps && taskSteps.length > 0) {
    parts.push(
      `[任务清单状态]\n${taskSteps.map((s) => `- (${s.status}) ${s.title}`).join("\n")}`,
    );
  }
  return parts.join("\n\n").slice(0, 22000);
}

export async function compactMessagesInternal(db: VatraDatabase, params: {
  sessionId: string;
  messages: ChatMessage[];
  keepTail: number;
  focusHint?: string;
  connection?: ConnectionConfig;
  apiKey?: string;
  modelId?: string;
  persist?: boolean;
  extraSteps?: AgentStepRecord[];
  taskSteps?: TaskStepItem[];
  signal?: AbortSignal;
}): Promise<{ summaryText: string; compactedCount: number; tailMessages: ChatMessage[]; lastCompactedId: string | null }> {
  const {
    sessionId,
    messages,
    keepTail,
    focusHint,
    connection,
    apiKey,
    modelId,
    persist = true,
    extraSteps,
    taskSteps,
    signal,
  } = params;
  const cutCount = Math.max(0, messages.length - keepTail);
  const toCompact = cutCount > 0 ? messages.slice(0, cutCount) : messages;
  const tailMessages = cutCount > 0 ? messages.slice(cutCount) : [];

  const transcript = buildCompactTranscript(toCompact, extraSteps, taskSteps);

  let summaryText = "";
  if (connection && modelId) {
    try {
      const ctrl = new AbortController();
      const onOuterAbort = () => ctrl.abort();
      signal?.addEventListener("abort", onOuterAbort, { once: true });
      const timer = setTimeout(() => ctrl.abort(), 45000);
      timer.unref?.();
      try {
        const result = await runSingleShotCompletion({
          connection,
          apiKey,
          modelId,
          reasoningEffort: "off",
          sessionId,
          idPrefix: "compact_req",
          userPrompt:
            `请将以下历史对话与已执行工具进展浓缩成结构化上下文记忆摘要（保留核心目标、确认决策、关键公式/题号/ID/结论、真实文件路径、当前卡点与下一步待办${focusHint ? `；重点关注：${focusHint}` : ""}，1200 字以内）：\n\n` +
            transcript,
          systemPrompt: "[上下文压缩助手] 只输出精炼的中文摘要正文，不寒暄，不使用工具。",
          signal: ctrl.signal,
        });
        summaryText = result.text;
      } finally {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onOuterAbort);
      }
    } catch {
      summaryText = "";
    }
  }

  summaryText = summaryText.trim();
  if (!summaryText) {
    const userGoals = toCompact
      .filter((m) => m.role === "user")
      .map((m) => `- ${m.content.replace(/\s+/gu, " ").slice(0, 140)}`);
    const assistantConclusions = toCompact
      .filter((m) => m.role === "assistant" && m.content.trim())
      .map((m) => `- ${m.content.replace(/\s+/gu, " ").slice(0, 180)}`);
    const stepConclusions = (extraSteps ?? [])
      .map((st) => (st.content ?? "").trim())
      .filter(Boolean)
      .slice(-5)
      .map((s) => `- ${s.replace(/\s+/gu, " ").slice(0, 160)}`);
    const stepToolTargets = [
      ...toCompact.flatMap((m) => [
        ...(m.toolCalls ?? []),
        ...(m.agentSteps ?? []).flatMap((st) => st.toolCalls ?? []),
      ]),
      ...(extraSteps ?? []).flatMap((st) => st.toolCalls ?? []),
    ].map((t) => `${t.name}${t.output ? `: ${t.output.replace(/\s+/gu, " ").slice(0, 80)}` : ""}`);
    const taskBlock =
      taskSteps && taskSteps.length > 0
        ? `任务清单进度：\n${taskSteps.map((s) => `- (${s.status}) ${s.title}`).join("\n")}`
        : "";
    summaryText =
      [
        focusHint ? `重点聚焦：${focusHint}` : "",
        userGoals.length ? `核心诉求（${userGoals.length} 条）：\n${userGoals.slice(-5).join("\n")}` : "",
        assistantConclusions.length || stepConclusions.length
          ? `阶段结论：\n${[...assistantConclusions, ...stepConclusions].slice(-6).join("\n")}`
          : "",
        taskBlock,
        stepToolTargets.length
          ? `已调用工具与关键收获：\n${[...new Set(stepToolTargets)].slice(-10).join("\n")}`
          : "",
      ]
        .filter(Boolean)
        .join("\n\n") || "已完成前期多轮上下文归纳。";
  }

  const lastCompacted = [...toCompact].reverse().find((m) => !m.id.startsWith("ctx_sum_")) ?? toCompact.at(-1);
  const lastCompactedId = lastCompacted?.id ?? null;
  if (persist) {
    db.saveSessionCompaction(sessionId, summaryText, lastCompactedId);
  }
  return { summaryText, compactedCount: toCompact.length, tailMessages, lastCompactedId };
}

export async function autoCompactInFlightTurn(params: {
  db: VatraDatabase;
  sessionId: string;
  workingHistory: ChatMessage[];
  continuationSegments: LinearContinuationSegment[];
  connection: ConnectionConfig;
  apiKey?: string;
  modelId: string;
  taskSteps?: TaskStepItem[];
  keepTailSteps?: number;
  originalUserMessage?: ChatMessage;
  signal?: AbortSignal;
  emit: (event: ChatStreamEvent) => void;
}): Promise<{
  compacted: boolean;
  nextHistory: ChatMessage[];
  nextSegments: LinearContinuationSegment[];
  summaryText: string;
}> {
  const {
    db,
    sessionId,
    workingHistory,
    continuationSegments,
    connection,
    apiKey,
    modelId,
    taskSteps,
    keepTailSteps = 2,
    originalUserMessage,
    signal,
    emit,
  } = params;

  const totalStepsCount = continuationSegments.length;
  let keepCount = Math.min(keepTailSteps, totalStepsCount);
  let cutoff = totalStepsCount - keepCount;
  while (cutoff < totalStepsCount && continuationSegments[cutoff]?.kind === "nudge_exchange") {
    cutoff += 1;
  }

  const olderSteps: AgentStepRecord[] = [];
  for (let i = 0; i < cutoff; i++) {
    const seg = continuationSegments[i]!;
    if (seg.kind === "agent_step") {
      olderSteps.push(seg.step);
    } else if (seg.assistantText.trim()) {
      olderSteps.push({ stepIndex: i, content: seg.assistantText, toolCalls: [] });
    }
  }
  const keptSegments = continuationSegments.slice(cutoff);

  const rawNonSummaryUsers = workingHistory.filter((m) => m.role === "user" && !m.id.startsWith("ctx_sum_"));
  const prevSummaryMsg = workingHistory.find((m) => m.role === "user" && m.id.startsWith("ctx_sum_"));
  let extractedTaskPrompt = "";
  if (prevSummaryMsg) {
    const marker = "[当前任务指令]\n";
    const markerIdx = prevSummaryMsg.content.indexOf(marker);
    if (markerIdx >= 0) {
      extractedTaskPrompt = prevSummaryMsg.content.slice(markerIdx + marker.length).trim();
    }
  }
  const currentUserMsg = rawNonSummaryUsers.at(-1) ?? originalUserMessage;
  const priorMessages = workingHistory.filter((m) => m.id !== currentUserMsg?.id);
  const res = await compactMessagesInternal(db, {
    sessionId,
    messages: priorMessages.length > 0 ? priorMessages : workingHistory,
    keepTail: 0,
    connection,
    apiKey,
    modelId,
    persist: false,
    extraSteps: olderSteps,
    taskSteps,
    signal,
  });

  const anchorBeforeLive =
    [...workingHistory]
      .reverse()
      .find((m) => !m.id.startsWith("ctx_sum_") && m.id !== currentUserMsg?.id)?.id ??
    db.getSessionDetail(sessionId, new Set())?.compactedUntilMessageId ??
    null;

  db.saveSessionCompaction(sessionId, res.summaryText, anchorBeforeLive);
  emit({
    type: "session.compacted",
    sessionId,
    contextSummary: res.summaryText,
    compactedUntilMessageId: anchorBeforeLive,
  });

  const taskPromptText = currentUserMsg?.content || extractedTaskPrompt;
  const mergedUserContent = taskPromptText
    ? `[已自动压缩的早先工作上下文与阶段进展]\n${res.summaryText}\n\n[当前任务指令]\n${taskPromptText}`
    : `[已自动压缩的早先工作上下文与阶段进展]\n${res.summaryText}`;
  const keepAttachments = currentUserMsg?.attachments ?? prevSummaryMsg?.attachments;
  const keepRefFiles = currentUserMsg?.referencedFiles ?? prevSummaryMsg?.referencedFiles;
  const keepRefBlock = currentUserMsg?.referencedContextBlock ?? prevSummaryMsg?.referencedContextBlock;
  const summaryUserMsg: ChatMessage = createChatMessage({
    id: `ctx_sum_${sessionId}`,
    sessionId,
    parentId: currentUserMsg?.parentId ?? prevSummaryMsg?.parentId ?? null,
    role: "user",
    content: mergedUserContent,
    ...(keepAttachments?.length ? { attachments: keepAttachments } : {}),
    ...(keepRefFiles?.length ? { referencedFiles: keepRefFiles } : {}),
    ...(keepRefBlock?.trim() ? { referencedContextBlock: keepRefBlock } : {}),
    status: "completed",
  });

  return {
    compacted: true,
    nextHistory: [summaryUserMsg],
    nextSegments: keptSegments,
    summaryText: res.summaryText,
  };
}

export async function runCompactSession(
deps: {
  db: VatraDatabase;
  secrets: SecretStore;
  activeRuns: Map<string, ActiveRun>;
  claimingSessions: Set<string>;
  isRunning: (sessionId: string) => boolean;
  runningSessionIds: () => ReadonlySet<string>;
  emit?: (ev: ChatStreamEvent) => void;
},

  sessionId: string,
  focusHint?: string,
): Promise<{
  ok: boolean;
  summaryText: string;
  compactedCount: number;
  session: NonNullable<ReturnType<VatraDatabase["getSessionDetail"]>>;
}> {
  if (deps.isRunning(sessionId)) {
    throw new Error("当前会话正在生成中，请先停止或等待完成后再压缩上下文。");
  }
  deps.claimingSessions.add(sessionId);
  try {
    const detail = deps.db.getSessionDetail(sessionId, deps.runningSessionIds());
    if (!detail) throw new Error("会话不存在。");
    const visible = detail.messages.filter((m) => !m.id.startsWith("ctx_sum_"));
    if (visible.length === 0) {
      throw new Error("当前对话尚无历史消息，无需压缩。");
    }
    const conn = deps.db.getConnection(detail.summary.connectionId);
    const apiKey = conn?.requiresApiKey ? (await deps.secrets.get(conn.id)) ?? undefined : undefined;
    const modelLimit = contextBudgetFor(conn, detail.summary.modelId, conn ? resolveLocalPolicy(conn) : undefined).windowTokens;
    const tailCapTokens = Math.floor(modelLimit * 0.45);
    let keepTail = visible.length <= 2 ? 0 : visible.length > 4 ? 4 : Math.max(0, visible.length - 1);
    while (keepTail > 0) {
      const tailSlice = visible.slice(-keepTail);
      const tailTokens = tailSlice.reduce((sum, m) => sum + measureMessageEffectiveTokens(m), 0);
      if (tailTokens <= tailCapTokens) break;
      keepTail -= 1;
    }

    const res = await compactMessagesInternal(deps.db, {
      sessionId,
      messages: visible,
      keepTail,
      focusHint,
      connection: conn ?? undefined,
      apiKey,
      modelId: detail.summary.modelId,
    });
    deps.emit?.({
      type: "session.compacted",
      sessionId,
      contextSummary: res.summaryText,
      compactedUntilMessageId: res.lastCompactedId,
    });
    const updated = deps.db.getSessionDetail(sessionId, deps.runningSessionIds())!;
    return {
      ok: true,
      summaryText: res.summaryText,
      compactedCount: res.compactedCount,
      session: updated,
    };
  } finally {
    deps.claimingSessions.delete(sessionId);
  }
}

/**
 * 上下文预算的唯一推导（P-6 决定：轮前、轮内、手动压缩统一尊重本地策略）：
 * 窗口 = 模型声明 → 本地策略 contextTokens → 默认值；触发线 = 本地策略 compactionTriggerTokens（仅当所用模型即策略模型）→ 窗口 75%。
 * `limitOverride`（如服务端报出的真实窗口）替代窗口；触发线只会因它收紧，不会放宽。
 */
export function contextBudgetFor(
  connection: Pick<ConnectionConfig, "models"> | undefined,
  modelId: string,
  localPolicy: ResolvedLocalPolicy | undefined,
  limitOverride?: number,
): { windowTokens: number; triggerTokens: number } {
  const declared =
    connection?.models.find((m) => m.id === modelId)?.contextTokens ??
    localPolicy?.contextTokens ??
    DEFAULT_CONTEXT_WINDOW_TOKENS;
  const windowTokens = limitOverride ?? declared;
  const ownPolicy = localPolicy && localPolicy.apiModel === modelId ? localPolicy : undefined;
  const policyTrigger = ownPolicy?.compactionTriggerTokens ?? compactionTriggerFor(declared);
  const triggerTokens =
    limitOverride === undefined ? policyTrigger : Math.min(policyTrigger, compactionTriggerFor(limitOverride));
  return { windowTokens, triggerTokens };
}
