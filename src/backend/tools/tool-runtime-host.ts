import type {
  AgentStepRecord,
  ApprovalDecision,
  ChatMessage,
  ChatStreamEvent,
  SessionSummary,
  ToolCallRecord,
  TurnPatternTrace,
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
  } = opts;
  // The UI has one approval slot per session. Queue only operations requiring review.
  const needsReview = () => needsUserApproval(
    host.db.getSessionSummary(sessionId, host.runningSessionIds())?.permissionMode ?? "ask",
    riskLevel, commandText, host.sessionApprovedCategories.get(sessionId),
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
      record.status = "denied";
      record.isError = true;
      record.output = `[人工审核：修改方案] 用户要求按以下意见调整方案与参数后再执行：${approvalRes.feedback || "请重新评估或调整参数"}`;
      record.endedAt = Date.now();
      host.emit({
        type: "tool.completed",
        sessionId,
        messageId: assistantMessage.id,
        toolCall: { ...record },
      });
      return {
        allowed: false,
        deniedResult: {
          id: record.id,
          name: record.name,
          argsJson: record.argsJson,
          output: record.output,
          isError: true,
        },
      };
    }
    if (approvalRes.decision === "deny" || approvalRes.decision === "timeout") {
      record.status = "denied";
      record.isError = true;
      record.output =
        approvalRes.decision === "timeout"
          ? "人工审核超时未响应，已安全中止该操作。"
          : denyMessage;
      record.endedAt = Date.now();
      host.emit({
        type: "tool.completed",
        sessionId,
        messageId: assistantMessage.id,
        toolCall: { ...record },
      });
      return {
        allowed: false,
        deniedResult: {
          id: record.id,
          name: record.name,
          argsJson: record.argsJson,
          output: record.output,
          isError: true,
        },
      };
    }
    if (record.subagentId && riskLevel !== "read" && host.db.getSettings().subagentAccess === "read_only") {
      record.status = "denied";
      record.isError = true;
      record.output = "子智能体已调整为只读，未执行此操作。";
      record.endedAt = Date.now();
      host.emit({ type: "tool.completed", sessionId, messageId: assistantMessage.id, toolCall: { ...record } });
      return {
        allowed: false,
        deniedResult: { id: record.id, name: record.name, argsJson: record.argsJson, output: record.output, isError: true },
      };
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
