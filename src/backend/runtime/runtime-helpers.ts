import type {
  AgentPhase,
  AgentStepRecord,
  AgentToolName,
  ApprovalDecision,
  ChatMessage,
  ChatStreamEvent,
  CompletedQuestionRecord,
  ConnectionConfig,
  PendingToolApproval,
  PendingUserQuestion,
  SessionSummary,
  TurnUsage,
  WorkbenchArtifact,
  WorkflowMode,
} from "../../shared/protocol";
import type { TurnCheckpointCollector } from "../checkpoint-store";
import type { VatraDatabase } from "../db";
import type { ResolvedLocalPolicy } from "../local-qwen-probe";
import { isLoopbackUrl } from "../net-policy";
import type { ToolSchemaDef } from "../providers/types";
import type { SelfSessionOverride } from "../session-mcp";
import type { ToolRuntimeHost } from "../tools/tool-runtime-host";
import { errorMessage } from "../../shared/errors";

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
  if (!firstLine) return "新对话";
  return firstLine.length > 24 ? `${firstLine.slice(0, 24)}…` : firstLine;
}

export function formatConnectionError(
  error: unknown,
  connection: NonNullable<ReturnType<VatraDatabase["getConnection"]>>,
): string {
  const raw = errorMessage(error);
  const causeCode = (error as { cause?: { code?: string } } | undefined)?.cause?.code;
  const isLocal = connection.isLocal || (!connection.requiresApiKey && isLoopbackUrl(connection.baseUrl));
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

export interface StreamOneStepFn {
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
    continuationSegments: Array<{ kind: "agent_step"; step: import("../../shared/protocol").AgentStepRecord } | { kind: "nudge_exchange"; assistantText: string; userNudge: string }>;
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
    nextSegments: Array<{ kind: "agent_step"; step: import("../../shared/protocol").AgentStepRecord } | { kind: "nudge_exchange"; assistantText: string; userNudge: string }>;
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
