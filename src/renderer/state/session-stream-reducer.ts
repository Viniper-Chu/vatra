import type {
  BackgroundJobItem,
  BlindVerificationRecord,
  ChatMessage,
  ChatStreamEvent,
  PlanHandoffRecord,
  SessionSummary,
  SubagentRunRecord,
  ThemeMode,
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

export function resolveDomTheme(mode: ThemeMode): "light" | "dark" {
  if (mode === "light" || mode === "dark") return mode;
  return window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches
    ? "dark"
    : "light";
}

export function upsertMessage(list: ChatMessage[], incoming: ChatMessage): ChatMessage[] {
  const idx = list.findIndex((m) => m.id === incoming.id);
  if (idx >= 0) {
    return list.map((m, i) => (i === idx ? incoming : m));
  }
  return [...list, incoming];
}

export function upsertToolCall(list: ToolCallRecord[], incoming: ToolCallRecord): ToolCallRecord[] {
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

export function upsertPlanHandoff(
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

export function upsertBlindVerification(
  list: BlindVerificationRecord[],
  incoming: BlindVerificationRecord,
): BlindVerificationRecord[] {
  const idx = list.findIndex((v) => v.id === incoming.id);
  if (idx >= 0) {
    return list.map((v, i) => (i === idx ? incoming : v));
  }
  return [...list, incoming];
}

export function upsertSubagentRun(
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

export function readFileAsBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const res = typeof reader.result === "string" ? reader.result : "";
      if (!res) {
        reject(new Error(`无法读取附件「${file.name}」。`));
        return;
      }
      resolve(res);
    };
    reader.onerror = () => reject(new Error(`读取附件「${file.name}」失败。`));
    reader.readAsDataURL(file);
  });
}

export function applyStreamEventToAllMessages(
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
