import { resolveBranchView } from "../../shared/branch-tree";
import type {
  BackgroundJobItem,
  BlindVerificationRecord,
  ChatMessage,
  ChatStreamEvent,
  PlanHandoffRecord,
  SessionDetail,
  SessionSummary,
  SubagentRunRecord,
  ToolCallRecord,
  WorkbenchArtifact,
  WorkspaceCheckpoint,
} from "../../shared/protocol";

export function upsertSessionSummary(
  list: SessionSummary[],
  incoming: SessionSummary,
): SessionSummary[] {
  const idx = list.findIndex((s) => s.id === incoming.id);
  if (idx >= 0) {
    return list.map((s, i) => (i === idx ? incoming : s));
  }
  return [incoming, ...list];
}

function upsertMessage(list: ChatMessage[], incoming: ChatMessage): ChatMessage[] {
  const idx = list.findIndex((m) => m.id === incoming.id);
  if (idx >= 0) {
    return list.map((m, i) => (i === idx ? incoming : m));
  }
  return [...list, incoming];
}

function upsertToolCall(list: ToolCallRecord[], incoming: ToolCallRecord): ToolCallRecord[] {
  const idx = list.findIndex((t) => t.id === incoming.id);
  if (idx >= 0) {
    return list.map((t, i) => (i === idx ? incoming : t));
  }
  return [...list, incoming];
}

export function upsertCheckpoint(
  list: WorkspaceCheckpoint[],
  incoming: WorkspaceCheckpoint,
): WorkspaceCheckpoint[] {
  const idx = list.findIndex((c) => c.id === incoming.id);
  if (idx >= 0) {
    return list.map((c, i) => (i === idx ? incoming : c));
  }
  return [...list, incoming];
}

function upsertPlanHandoff(
  list: PlanHandoffRecord[],
  incoming: PlanHandoffRecord,
): PlanHandoffRecord[] {
  const idx = list.findIndex((h) => h.index === incoming.index);
  if (idx >= 0) {
    return list.map((h, i) => (i === idx ? incoming : h));
  }
  return [...list, incoming];
}

export function upsertArtifact(
  list: WorkbenchArtifact[],
  incoming: WorkbenchArtifact,
): WorkbenchArtifact[] {
  const idx = list.findIndex((a) => a.id === incoming.id);
  if (idx >= 0) {
    return list.map((a, i) => (i === idx ? incoming : a));
  }
  return [incoming, ...list];
}

function upsertBlindVerification(
  list: BlindVerificationRecord[],
  incoming: BlindVerificationRecord,
): BlindVerificationRecord[] {
  const idx = list.findIndex((v) => v.id === incoming.id);
  if (idx >= 0) {
    return list.map((v, i) => (i === idx ? incoming : v));
  }
  return [...list, incoming];
}

function upsertSubagentRun(
  list: SubagentRunRecord[],
  incoming: SubagentRunRecord,
): SubagentRunRecord[] {
  const idx = list.findIndex((s) => s.id === incoming.id);
  if (idx >= 0) {
    return list.map((s, i) => (i === idx ? incoming : s));
  }
  return [...list, incoming];
}

export function upsertBackgroundJob(
  list: BackgroundJobItem[],
  incoming: BackgroundJobItem,
): BackgroundJobItem[] {
  const idx = list.findIndex((j) => j.id === incoming.id);
  if (idx >= 0) {
    return list.map((j, i) => (i === idx ? incoming : j));
  }
  return [incoming, ...list];
}

function applyStreamEventToAllMessages(
  allMessages: ChatMessage[],
  event: ChatStreamEvent,
): ChatMessage[] {
  if (event.type === "run.started") {
    let next = allMessages;
    if (event.userMessage) {
      next = upsertMessage(next, event.userMessage);
    }
    return upsertMessage(next, event.assistantMessage);
  }

  return allMessages.map((m) => {
    if (!("messageId" in event) || m.id !== event.messageId) return m;

    if (event.type === "tool.preparing") {
      return {
        ...m,
        preparingTool: { callId: event.callId, toolName: event.toolName, startedAt: event.startedAt },
      };
    }

    if (event.type === "thinking.segment.started") {
      if (m.thinkingSegments.some((s) => s.index === event.segmentIndex)) return m;
      return {
        ...m,
        preparingTool: undefined,
        thinkingSegments: [
          ...m.thinkingSegments,
          {
            index: event.segmentIndex,
            text: "",
            ...(event.phase ? { phase: event.phase } : {}),
            ...(event.modelLabel ? { modelLabel: event.modelLabel } : {}),
            startedAt: event.startedAt,
            durationMs: 0,
            tokens: 0,
          },
        ],
      };
    }

    if (event.type === "plan.started") {
      return {
        ...m,
        planHandoffs: upsertPlanHandoff(m.planHandoffs ?? [], event.handoff),
      };
    }

    if (event.type === "plan.handoff") {
      return {
        ...m,
        ...(event.resetContent ? { content: "" } : {}),
        planHandoffs: upsertPlanHandoff(m.planHandoffs ?? [], event.handoff),
      };
    }

    if (event.type === "plan.completed") {
      return {
        ...m,
        planHandoffs: (m.planHandoffs ?? []).map((h) =>
          h.index === event.handoffIndex
            ? { ...h, status: "completed", completedAt: event.completedAt }
            : h,
        ),
      };
    }

    if (event.type === "thinking.delta") {
      return {
        ...m,
        reasoningRaw: (m.reasoningRaw ?? "") + event.delta,
        thinkingSegments: m.thinkingSegments.map((seg) =>
          seg.index === event.segmentIndex
            ? {
                ...seg,
                text: seg.text + event.delta,
                durationMs: event.elapsedMs,
                tokens: event.estimatedTokens,
              }
            : seg,
        ),
      };
    }

    if (event.type === "thinking.segment.completed") {
      return {
        ...m,
        thinkingSegments: m.thinkingSegments.map((seg) =>
          seg.index === event.segmentIndex
            ? {
                ...seg,
                endedAt: Date.now(),
                durationMs: event.durationMs,
                tokens: event.tokens,
              }
            : seg,
        ),
      };
    }

    if (event.type === "text.reset") return { ...m, content: event.content };
    if (event.type === "text.delta") {
      return {
        ...m,
        ...(m.preparingTool ? { preparingTool: undefined } : {}),
        content: m.content + event.delta,
      };
    }

    if (event.type === "tool.started" || event.type === "tool.completed") {
      return {
        ...m,
        preparingTool: undefined,
        toolCalls: upsertToolCall(m.toolCalls ?? [], event.toolCall),
      };
    }

    if (event.type === "question.resolved") {
      const existing = m.questionRecords ?? [];
      const exists = existing.some((r) => r.id === event.record.id);
      return {
        ...m,
        questionRecords: exists
          ? existing.map((r) => (r.id === event.record.id ? event.record : r))
          : [...existing, event.record],
      };
    }

    if (event.type === "artifact.upserted") {
      const existing = m.artifactIds ?? [];
      if (existing.includes(event.artifact.id)) return m;
      return {
        ...m,
        artifactIds: [...existing, event.artifact.id],
      };
    }

    if (event.type === "turn.usage") {
      return { ...m, usage: event.usage };
    }

    if (event.type === "steps.updated") {
      return { ...m, preparingTool: undefined, taskSteps: event.steps };
    }

    if (event.type === "blind.updated") {
      return {
        ...m,
        blindVerifications: upsertBlindVerification(
          m.blindVerifications ?? [],
          event.verification,
        ),
      };
    }

    if (event.type === "subagent.updated") {
      return {
        ...m,
        subagentRuns: upsertSubagentRun(
          m.subagentRuns ?? [],
          event.subagent,
        ),
      };
    }

    if (event.type === "trace.updated") {
      return {
        ...m,
        ...(event.patternTrace ? { patternTrace: event.patternTrace } : {}),
        ...(event.agentSteps ? { agentSteps: event.agentSteps } : {}),
      };
    }

    if (event.type === "run.completed" || event.type === "run.stopped" || event.type === "run.error") {
      return event.message;
    }

    return m;
  });
}

/** RPC 返回的会话摘要写回列表：按 id 替换，未命中时列表不变。 */
export function replaceSessionSummary(list: SessionSummary[], summary: SessionSummary): SessionSummary[] {
  return list.map((s) => (s.id === summary.id ? summary : s));
}

/** RPC 返回的会话摘要写回当前会话：仅当仍是同一会话时替换（请求途中切换会话不串改）。 */
export function withSessionSummary(prev: SessionDetail | null, summary: SessionSummary): SessionDetail | null {
  return prev && prev.summary.id === summary.id ? { ...prev, summary } : prev;
}

/** 异步 RPC 返回后局部更新当前会话：仅当仍停留在同一会话时生效，杜绝跨会话串台。 */
export function patchActiveSession(
  prev: SessionDetail | null,
  sessionId: string,
  patchFn: (cur: SessionDetail) => SessionDetail,
): SessionDetail | null {
  return prev && prev.summary.id === sessionId ? patchFn(prev) : prev;
}

const isRunEnd = (event: ChatStreamEvent) =>
  event.type === "run.completed" || event.type === "run.stopped" || event.type === "run.error";

/** 全局流事件对侧栏会话列表的纯状态归约；与事件无关时原样返回。 */
export function reduceSessionListOnEvent(prev: SessionSummary[], event: ChatStreamEvent): SessionSummary[] {
  if (event.type === "automation.updated") return event.sessions;
  if (event.type === "session.upserted") return upsertSessionSummary(prev, event.session);
  const patch = (fn: (s: SessionSummary) => SessionSummary) =>
    prev.map((s) => (s.id === event.sessionId ? fn(s) : s));
  switch (event.type) {
    case "session.renamed":
      return patch((s) => ({ ...s, title: event.title }));
    case "queue.updated":
      return patch((s) => ({ ...s, queuedCount: event.queuedMessages.length }));
    case "session.compacted":
      return patch((s) => ({ ...s, hasContextSummary: true }));
    case "goal.updated":
      return patch((s) => ({ ...s, goalState: event.goalState, workflowMode: event.workflowMode }));
    case "run.started":
      return patch((s) => ({ ...s, isRunning: true, activeLeafId: event.activeLeafId, draftText: "" }));
    case "run.completed":
    case "run.stopped":
    case "run.error": {
      const updatedAt = event.message.updatedAt;
      const done = event.type !== "run.error";
      return patch((s) => ({
        ...s,
        isRunning: false,
        updatedAt,
        ...(done ? { lastCompletedAt: updatedAt } : {}),
        hasInterrupted: event.message.status === "interrupted",
      }));
    }
    default:
      return prev;
  }
}

/** 全局流事件对当前打开会话详情的纯状态归约；非本会话事件原样返回。 */
export function reduceActiveSessionOnEvent(
  prev: SessionDetail | null,
  event: ChatStreamEvent,
): SessionDetail | null {
  if (event.type === "automation.updated" || event.type === "job.updated") return prev;
  if (!prev || prev.summary.id !== event.sessionId) return prev;
  const withMessages = (nextAll: ChatMessage[], leafId = prev.summary.activeLeafId) => {
    const view = resolveBranchView(nextAll, leafId);
    return { view, allMessages: nextAll, messages: view.visibleMessages };
  };
  switch (event.type) {
    case "session.renamed":
      return { ...prev, summary: { ...prev.summary, title: event.title } };
    case "session.upserted":
      return { ...prev, summary: event.session };
    case "queue.updated":
      return {
        ...prev,
        summary: { ...prev.summary, queuedCount: event.queuedMessages.length },
        queuedMessages: event.queuedMessages,
      };
    case "tool.approval.requested":
      return { ...prev, pendingApproval: event.approval };
    case "tool.approval.resolved":
      return prev.pendingApproval?.id === event.approvalId ? { ...prev, pendingApproval: null } : prev;
    case "checkpoint.created":
    case "checkpoint.updated":
      return { ...prev, checkpoints: upsertCheckpoint(prev.checkpoints, event.checkpoint) };
    case "question.requested":
      return { ...prev, pendingQuestion: event.question };
    case "question.resolved": {
      const { allMessages, messages } = withMessages(applyStreamEventToAllMessages(prev.allMessages, event));
      return {
        ...prev,
        pendingQuestion: prev.pendingQuestion?.id === event.record.id ? null : prev.pendingQuestion,
        allMessages,
        messages,
      };
    }
    case "artifact.upserted": {
      const nextArts = upsertArtifact(prev.artifacts, event.artifact);
      const nextAll = event.messageId ? applyStreamEventToAllMessages(prev.allMessages, event) : prev.allMessages;
      const { allMessages, messages } = withMessages(nextAll);
      return {
        ...prev,
        summary: { ...prev.summary, artifactCount: nextArts.length },
        artifacts: nextArts,
        allMessages,
        messages,
      };
    }
    case "session.compacted":
      return {
        ...prev,
        summary: { ...prev.summary, hasContextSummary: true },
        contextSummary: event.contextSummary,
        compactedUntilMessageId: event.compactedUntilMessageId,
      };
    case "goal.updated":
      return {
        ...prev,
        summary: { ...prev.summary, goalState: event.goalState, workflowMode: event.workflowMode },
      };
    default: {
      const ended = isRunEnd(event);
      const leafId = event.type === "run.started" ? event.activeLeafId : prev.summary.activeLeafId;
      const { view, allMessages, messages } = withMessages(
        applyStreamEventToAllMessages(prev.allMessages, event),
        leafId,
      );
      const isTerminalDone = event.type === "run.completed" || event.type === "run.stopped";
      return {
        ...prev,
        summary: {
          ...prev.summary,
          isRunning: event.type === "run.started" ? true : ended ? false : prev.summary.isRunning,
          activeLeafId: view.effectiveLeafId,
          hasInterrupted: view.visibleMessages.some((m) => m.status === "interrupted"),
          ...(isTerminalDone ? { lastCompletedAt: event.message.updatedAt } : {}),
        },
        pendingApproval: ended ? null : prev.pendingApproval,
        pendingQuestion: ended ? null : prev.pendingQuestion,
        allMessages,
        messages,
      };
    }
  }
}
