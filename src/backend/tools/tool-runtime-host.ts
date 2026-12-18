import type {
  AgentStepRecord,
  ApprovalDecision,
  ChatMessage,
  ChatStreamEvent,
  SessionSummary,
  ToolCallRecord,
  TurnPatternTrace,
  WorkbenchArtifact,
  WorkspaceCheckpoint,
} from "../../shared/protocol";
import type { ProviderStreamOptions } from "../providers/types";
import { withWorkspaceWriteLock } from "../workspace-lock";
import type { VatraDatabase } from "../db";
import type { BackgroundJobManager } from "../job-manager";
import { needsUserApproval } from "../workspace-tools";

export interface ToolRuntimeHost {
  childStops: Map<string, () => void>;
  delegation?: Pick<ProviderStreamOptions, "connection" | "apiKey" | "modelId" | "reasoningEffort" | "localPolicy" | "tools" | "extraSystemPrompt"> & {
    phase: import("../../shared/protocol").AgentPhase;
    userGoal: string;
  };
  db: VatraDatabase;
  jobs: BackgroundJobManager;
  sessionApprovedCategories: Map<string, Set<string>>;
  runningSessionIds(): ReadonlySet<string>;
  emit(event: ChatStreamEvent): void;
  getExcludedBrowserPorts?(): ReadonlySet<number>;
  resolveSessionExecutionTarget(sessionId: string): Promise<{
    session: SessionSummary;
    connection: NonNullable<ReturnType<VatraDatabase["getConnection"]>>;
    apiKey?: string;
    plannerConnection: NonNullable<ReturnType<VatraDatabase["getConnection"]>>;
    plannerApiKey?: string;
  }>;
  waitForUserApproval(
    sessionId: string,
    messageId: string,
    record: ToolCallRecord,
    preview: string,
    signal: AbortSignal,
  ): Promise<{ decision: ApprovalDecision | "timeout"; feedback?: string }>;
  waitForUserQuestion(opts: {
    sessionId: string;
    assistantMessage: ChatMessage;
    call: { id: string; argsJson: string };
    signal: AbortSignal;
  }): Promise<AgentStepRecord["toolCalls"][number]>;
  executeSessionMcp(opts: {
    callerSessionId?: string;
    crossSessionDepth?: number;
    toolName: string;
    args: Record<string, unknown>;
    signal?: AbortSignal;
  }): Promise<{ output: string; isError?: boolean; targetSessionId?: string }>;
}

/** 工具参数 JSON 无法解析（多因单次输出过长被截断）时回给模型的统一提示。 */
export function toolArgsParseFailureMessage(detail: string | undefined): string {
  return `工具参数 JSON 解析失败（${detail}）。若因单次输出内容过长被截断，请先用 write_file 写入基础骨架，再用 code_intelligence(multi_edit) 或 edit_file 分段补全。`;
}

type ToolCallResult = AgentStepRecord["toolCalls"][number];
interface ToolCallScope {
  host: Pick<ToolRuntimeHost, "emit">;
  sessionId: string;
  assistantMessage: ChatMessage;
}

/** 以错误/拒绝结束一次工具调用：写回轨迹记录、推送 tool.completed，并返回交给模型的失败结果。 */
export function finishToolCallWithError(
  scope: ToolCallScope,
  record: ToolCallRecord,
  status: "error" | "denied",
  output: string,
): ToolCallResult {
  record.status = status;
  record.isError = true;
  record.output = output;
  record.endedAt = Date.now();
  scope.host.emit({
    type: "tool.completed",
    sessionId: scope.sessionId,
    messageId: scope.assistantMessage.id,
    toolCall: { ...record },
  });
  return { id: record.id, name: record.name, argsJson: record.argsJson, output, isError: true };
}

/**
 * 落库一份工作台产物、挂到当前助手消息并推送 artifact.upserted。
 * 返回产物与「是否为本消息新挂接」（调用方据此决定是否立即持久化消息）。
 */
export function publishWorkbenchArtifact(
  host: Pick<ToolRuntimeHost, "db" | "emit">,
  scope: { sessionId: string; assistantMessage: ChatMessage },
  input: Omit<Parameters<VatraDatabase["upsertArtifact"]>[0], "sessionId" | "messageId">,
  onPublished?: (artifact: WorkbenchArtifact) => void,
): { artifact: WorkbenchArtifact; attached: boolean } {
  const { sessionId, assistantMessage } = scope;
  const artifact = host.db.upsertArtifact({ ...input, sessionId, messageId: assistantMessage.id });
  const prevIds = assistantMessage.artifactIds ?? [];
  const attached = !prevIds.includes(artifact.id);
  if (attached) assistantMessage.artifactIds = [...prevIds, artifact.id];
  host.emit({ type: "artifact.upserted", sessionId, messageId: assistantMessage.id, artifact });
  onPublished?.(artifact);
  return { artifact, attached };
}

/** 以执行结果结束一次工具调用：合并文件元数据与检查点、推送事件，并返回交给模型的结果。 */
export function finishToolCall(
  scope: ToolCallScope,
  record: ToolCallRecord,
  execRes: {
    output: string;
    isError?: boolean;
    meta?: Pick<ToolCallRecord, "filePath" | "lineRange" | "diffStat" | "fileActionKind" | "diffPatch">;
    checkpointUpdate?: { checkpoint: WorkspaceCheckpoint; isNew: boolean };
  },
): ToolCallResult {
  const { host, sessionId, assistantMessage } = scope;
  const meta = execRes.meta;
  if (meta?.filePath) record.filePath = meta.filePath;
  if (meta?.lineRange) record.lineRange = meta.lineRange;
  if (meta?.diffStat) record.diffStat = meta.diffStat;
  if (meta?.fileActionKind) record.fileActionKind = meta.fileActionKind;
  if (meta?.diffPatch) record.diffPatch = meta.diffPatch;
  record.status = execRes.isError ? "error" : "completed";
  record.isError = execRes.isError;
  record.output = execRes.output;
  record.endedAt = Date.now();
  if (execRes.checkpointUpdate) {
    record.checkpointId = execRes.checkpointUpdate.checkpoint.id;
    host.emit({
      type: execRes.checkpointUpdate.isNew ? "checkpoint.created" : "checkpoint.updated",
      sessionId,
      messageId: assistantMessage.id,
      checkpoint: execRes.checkpointUpdate.checkpoint,
    });
  }
  host.emit({ type: "tool.completed", sessionId, messageId: assistantMessage.id, toolCall: { ...record } });
  return {
    id: record.id,
    name: record.name,
    argsJson: record.argsJson,
    output: execRes.output,
    ...(execRes.isError ? { isError: true } : {}),
  };
}

export function mutatePatternTrace(
  host: ToolRuntimeHost,
  assistantMessage: ChatMessage,
  sessionId: string,
  updater: (trace: TurnPatternTrace) => void,
): void {
  const nextTrace: TurnPatternTrace = { ...(assistantMessage.patternTrace ?? {}) };
  updater(nextTrace);
  assistantMessage.patternTrace = nextTrace;
  host.db.updateMessagePatternTrace(assistantMessage.id, nextTrace);
  host.emit({
    type: "trace.updated",
    sessionId,
    messageId: assistantMessage.id,
    patternTrace: { ...nextTrace },
  });
}

export async function requestApprovalGate(
  host: ToolRuntimeHost,
  opts: {
    sessionId: string;
    assistantMessage: ChatMessage;
    record: ToolCallRecord;
    riskLevel: ToolCallRecord["riskLevel"];
    commandText?: string;
    approvalCategory: string;
    previewText: string;
    denyMessage: string;
    signal: AbortSignal;
    maybeFlush: (force?: boolean) => void;
    /** 本次调用只读取（见 ApprovalContext.readOnly）。 */
    readOnly?: boolean;
  },
): Promise<{ allowed: true } | { allowed: false; deniedResult: AgentStepRecord["toolCalls"][number] }> {
  const {
    sessionId,
    assistantMessage,
    record,
    riskLevel,
    commandText,
    approvalCategory,
    previewText,
    denyMessage,
    signal,
    maybeFlush,
    readOnly,
  } = opts;
  const scope = { host, sessionId, assistantMessage };
  // The UI has one approval slot per session. Queue only operations requiring review.
  const needsReview = () => needsUserApproval(
    host.db.getSessionSummary(sessionId, host.runningSessionIds())?.permissionMode ?? "ask",
    riskLevel, commandText, host.sessionApprovedCategories.get(sessionId),
    { readOnly, unattended: host.db.isAutomationSession(sessionId) },
  );
  signal.throwIfAborted();
  if (!needsReview()) return { allowed: true };
  return withWorkspaceWriteLock("approval:" + sessionId, async () => {
    signal.throwIfAborted();
    if (!needsReview()) return { allowed: true as const };

    record.status = "awaiting_approval";
    host.emit({
      type: "tool.started",
      sessionId,
      messageId: assistantMessage.id,
      toolCall: { ...record },
    });
    maybeFlush(true);

    const approvalRes = await host.waitForUserApproval(
      sessionId,
      assistantMessage.id,
      record,
      previewText,
      signal,
    );
    if (signal.aborted) {
      throw new DOMException("Aborted", "AbortError");
    }
    mutatePatternTrace(host, assistantMessage, sessionId, (tr) => {
      const list = [...(tr.hitlDecisions ?? [])];
      list.push({
        id: record.id,
        toolName: record.name,
        title: record.title,
        decision: approvalRes.decision,
        ...(approvalRes.feedback ? { feedback: approvalRes.feedback } : {}),
        decidedAt: Date.now(),
      });
      tr.hitlDecisions = list;
    });

    if (approvalRes.decision === "revise") {
      const output = `[人工审核：修改方案] 用户要求按以下意见调整方案与参数后再执行：${approvalRes.feedback || "请重新评估或调整参数"}`;
      return { allowed: false, deniedResult: finishToolCallWithError(scope, record, "denied", output) };
    }
    if (approvalRes.decision === "deny" || approvalRes.decision === "timeout") {
      const output = approvalRes.decision === "timeout" ? "人工审核超时未响应，已安全中止该操作。" : denyMessage;
      return { allowed: false, deniedResult: finishToolCallWithError(scope, record, "denied", output) };
    }
    if (record.subagentId && riskLevel !== "read" && host.db.getSettings().subagentAccess === "read_only") {
      const output = "子智能体已调整为只读，未执行此操作。";
      return { allowed: false, deniedResult: finishToolCallWithError(scope, record, "denied", output) };
    }
    if (approvalRes.decision === "approve_session") {
      let set = host.sessionApprovedCategories.get(sessionId);
      if (!set) {
        set = new Set<string>();
        host.sessionApprovedCategories.set(sessionId, set);
      }
      set.add(approvalCategory);
    }
    record.status = "running";
    host.emit({
      type: "tool.started",
      sessionId,
      messageId: assistantMessage.id,
      toolCall: { ...record },
    });
    return { allowed: true };
  }, signal);
}
