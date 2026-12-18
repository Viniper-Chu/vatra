import type { TurnCheckpointCollector } from "../checkpoint-store";
import type { VatraDatabase } from "../db";
import type { ResolvedLocalPolicy } from "../local-qwen-probe";
import { isLocalConnectionEndpoint } from "../net-policy";
import type { ToolSchemaDef } from "../providers/types";
import type { SelfSessionOverride } from "../session-mcp";
import type { ToolRuntimeHost } from "../tools/tool-runtime-host";
import type { LinearContinuationSegment } from "./step-checklist";
import { errorMessage } from "../../shared/errors";
import {
  DEFAULT_SESSION_TITLE,
  type AgentPhase,
  type AgentStepRecord,
  type AgentToolName,
  type ApprovalDecision,
  type ChatMessage,
  type ChatStreamEvent,
  type CompletedQuestionRecord,
  type ConnectionConfig,
  type PendingToolApproval,
  type PendingUserQuestion,
  type SessionSummary,
  type TurnUsage,
  type WorkbenchArtifact,
  type WorkflowMode,
} from "../../shared/protocol";

export interface ApprovalDecisionPayload {
  decision: ApprovalDecision | "timeout";
  feedback?: string;
}

export interface PendingApprovalEntry {
  approval: PendingToolApproval;
  resolve: (result: ApprovalDecisionPayload) => void;
}

export interface PendingQuestionEntry {
  question: PendingUserQuestion;
  assistantMessage: ChatMessage;
  resolve: (record: CompletedQuestionRecord) => void;
  abortResolve: () => void;
}

/** 一次会话运行所需的连接与密钥：单模型时三组相同，双模型时 connection 指执行模型。 */
export interface SessionExecutionTarget {
  session: SessionSummary;
  connection: ConnectionConfig;
  apiKey?: string;
  plannerConnection: ConnectionConfig;
  plannerApiKey?: string;
  executorConnection: ConnectionConfig;
  executorApiKey?: string;
}

export interface ActiveRun {
  runId: string;
  sessionId: string;
  assistantMessageId: string;
  controller: AbortController;
  steerRequested: boolean;
  crossSessionDepth?: number;
  selfOverride?: SelfSessionOverride;
  donePromise: Promise<void>;
}

export const INTERRUPTED_CONTINUE_PROMPT =
  "上一条回答在生成中途中断，请紧接上文末尾直接续写剩余部分，不要重复已经输出的内容。";

export const MAX_AGENT_STEPS = Number.POSITIVE_INFINITY;
export const MAX_PLAN_STEPS = Number.POSITIVE_INFINITY;
export const MAX_GOAL_ITERATIONS = Number.POSITIVE_INFINITY;
export const MAX_MID_TURN_COMPACTIONS = Number.POSITIVE_INFINITY;

export function resolveModelLabel(connection: ConnectionConfig, modelId: string): string {
  return connection.models.find((m) => m.id === modelId)?.label ?? modelId;
}

export function deriveAutoTitle(text: string): string {
  const cleaned = text.replace(/^\/(plan|goal|grill-me|grill)\b\s*/iu, "").replace(/\s+/gu, " ").trim();
  const firstLine = cleaned || text.replace(/\s+/gu, " ").trim();
  if (!firstLine) return DEFAULT_SESSION_TITLE;
  return firstLine.length > 24 ? `${firstLine.slice(0, 24)}…` : firstLine;
}

export function formatConnectionError(
  error: unknown,
  connection: NonNullable<ReturnType<VatraDatabase["getConnection"]>>,
): string {
  const raw = errorMessage(error);
  const causeCode = (error as { cause?: { code?: string } } | undefined)?.cause?.code;
  const isLocal = isLocalConnectionEndpoint(connection);
  if (
    isLocal &&
    (causeCode === "ECONNREFUSED" || /ECONNREFUSED|fetch failed/iu.test(raw))
  ) {
    let host = connection.baseUrl.replace(/\/+$/u, "");
    try {
      host = new URL(connection.baseUrl).host || host;
    } catch {
      // fallback
    }
    return `本地模型当前未启动（${host} 离线）。请在外部「本地模型」控制窗口手动启动模型后再发送，Vatra 不会自动拉起模型。`;
  }
  return raw;
}

interface StreamOneStepFn {
  (opts: {
    phase: AgentPhase;
    stepConnection: ConnectionConfig;
    stepApiKey?: string;
    stepModelId: string;
    stepEffort: ChatMessage["reasoningEffort"];
    stepLocalPolicy?: ResolvedLocalPolicy;
    stepMessages: ChatMessage[];
    stepTools?: ToolSchemaDef[];
    stepToolChoice?: "auto" | "none";
    stepSystemPrompt?: string;
  }): Promise<{
    stepReasoning: string;
    stepText: string;
    incomingToolCalls: Array<{ id: string; name: AgentToolName; argsJson: string }>;
    stepUsage?: TurnUsage;
    finishReason?: string | null;
    /** 直接展开进 AgentStepRecord：推理文本 + 厂商签名回放状态 */
    stepRecordMeta: Pick<AgentStepRecord, "reasoning" | "replay">;
  }>;
}

export interface TurnModeRuntimeContext {
  db: VatraDatabase;
  toolHost: ToolRuntimeHost;
  runningSessionIds(): ReadonlySet<string>;
  pendingApprovals: Map<string, PendingApprovalEntry>;
  pendingQuestions: Map<string, PendingQuestionEntry>;
  emit(event: ChatStreamEvent): void;
  sessionId: string;
  session: SessionSummary;
  assistantMessage: ChatMessage;
  agentCwd: string;
  hasBoundWorkspace: boolean;
  boundWorkspaceRoot: string | null;
  workflowMode: WorkflowMode;
  crossSessionDepth?: number;
  extraSystemPrompt?: string;
  extraReadOnlyTools: ToolSchemaDef[];
  extraAllTools: ToolSchemaDef[];
  approvedPlanArtifact?: WorkbenchArtifact;
  frozenHistory: ChatMessage[];
  lastUserContent: string;
  inheritedPendingSteps?: boolean;
  controller: AbortController;
  collector?: TurnCheckpointCollector;
  maybeFlush: (force?: boolean) => void;
  resetSessionWorkflowToDefault: () => void;
  streamOneStep: StreamOneStepFn;
  compactInFlightIfNeeded?: (opts: {
    workingHistory: ChatMessage[];
    continuationSegments: LinearContinuationSegment[];
    originalUserMessage?: ChatMessage;
    stepUsage?: TurnUsage;
    finishReason?: string | null;
    compactionsUsed: number;
    stepConnection: ConnectionConfig;
    stepApiKey?: string;
    stepModelId: string;
    contextLimit?: number;
  }) => Promise<{
    compacted: boolean;
    nextHistory: ChatMessage[];
    nextSegments: LinearContinuationSegment[];
  }>;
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
}

/**
 * 轮内上下文压缩：压缩成功时原地替换该阶段的续写片段（可追加一条「压缩后继续」催促），返回新历史；
 * 未压缩或运行时未提供压缩能力时返回 null。调用方负责递增本阶段压缩计数与后续流程控制。
 */
export async function compactPhaseInFlight(
  ctx: Pick<TurnModeRuntimeContext, "compactInFlightIfNeeded">,
  phase: { history: ChatMessage[]; segments: LinearContinuationSegment[]; compactionsUsed: number },
  step: {
    stepUsage?: TurnUsage;
    finishReason?: string | null;
    connection: ConnectionConfig;
    apiKey?: string;
    modelId: string;
  },
  resume?: { assistantText: string; userNudge: string },
): Promise<ChatMessage[] | null> {
  if (!ctx.compactInFlightIfNeeded) return null;
  const res = await ctx.compactInFlightIfNeeded({
    workingHistory: phase.history,
    continuationSegments: phase.segments,
    stepUsage: step.stepUsage,
    finishReason: step.finishReason,
    compactionsUsed: phase.compactionsUsed,
    stepConnection: step.connection,
    stepApiKey: step.apiKey,
    stepModelId: step.modelId,
  });
  if (!res.compacted) return null;
  phase.segments.splice(
    0,
    phase.segments.length,
    ...res.nextSegments,
    ...(resume ? [{ kind: "nudge_exchange" as const, ...resume }] : []),
  );
  return res.nextHistory;
}

/** 多步回答的段间分隔：正文非空且尚未以空行结尾时补一个段落分隔并推送。 */
export function ensureParagraphBreak(
  ctx: Pick<TurnModeRuntimeContext, "emit">,
  sessionId: string,
  assistantMessage: ChatMessage,
): void {
  if (!assistantMessage.content.trim() || assistantMessage.content.endsWith("\n\n")) return;
  assistantMessage.content += "\n\n";
  ctx.emit({ type: "text.delta", sessionId, messageId: assistantMessage.id, delta: "\n\n" });
}
