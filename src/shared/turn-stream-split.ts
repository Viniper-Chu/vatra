import { HIDDEN_ORCHESTRATION_TOOLS, safeJsonParseObj } from "./path-utils";
import type { AgentStepRecord, ChatMessage, ToolCallRecord } from "./protocol";

const FILE_MUTATE_TOOLS = new Set(["write_file", "edit_file"]);

export interface StreamSplitResult {
  interleavedSteps: Array<{
    stepIndex: number;
    narration?: string;
    toolCalls: ToolCallRecord[];
  }>;
  trailingToolCalls: ToolCallRecord[];
  concludingMarkdown: string;
  hasProcessContent: boolean;
}

function mapToolRecordFromStep(
  stc: AgentStepRecord["toolCalls"][number],
  toolById: Map<string, ToolCallRecord>,
  message: ChatMessage,
  coveredToolIds: Set<string>,
): ToolCallRecord {
  const full = toolById.get(stc.id);
  if (full) {
    coveredToolIds.add(full.id);
    return full;
  }
  coveredToolIds.add(stc.id);
  const parsedArgs = safeJsonParseObj(stc.argsJson);
  const target = String(parsedArgs.path ?? parsedArgs.command ?? parsedArgs.query ?? "");
  return {
    id: stc.id,
    name: stc.name as ToolCallRecord["name"],
    argsJson: stc.argsJson,
    title: stc.name,
    target,
    ...(typeof parsedArgs.path === "string" ? { filePath: parsedArgs.path } : {}),
    riskLevel:
      stc.name === "run_command" ? "command" : FILE_MUTATE_TOOLS.has(stc.name) ? "write" : "read",
    status: stc.isError ? "error" : "completed",
    output: stc.output,
    isError: stc.isError,
    startedAt: message.createdAt,
    endedAt: message.updatedAt,
  };
}

function advanceNarrationCursor(content: string, consumed: number, snippet: string): number | null {
  const needle = snippet.trim();
  if (!needle) return null;
  const idx = content.indexOf(needle, consumed);
  if (idx !== -1 && idx - consumed <= 2400) {
    return idx + needle.length;
  }
  if (needle.length >= 24) {
    const head = needle.slice(0, 24);
    const tail = needle.slice(-16);
    const hIdx = content.indexOf(head, consumed);
    if (hIdx !== -1 && hIdx - consumed <= 2400) {
      const tIdx = content.indexOf(tail, hIdx);
      if (tIdx !== -1 && tIdx - hIdx <= needle.length + 120) {
        return tIdx + tail.length;
      }
      return hIdx + Math.min(needle.length, content.length - hIdx);
    }
  }
  return null;
}

/**
 * 将助手消息精确拆分为「过程步骤/工具调用」与「最终输出结果」两部分，确保超长链路不串味。
 */
export function splitMessageForInterleaving(message: ChatMessage): StreamSplitResult {
  const toolCalls = message.toolCalls ?? [];
  const toolById = new Map(toolCalls.map((t) => [t.id, t]));
  const rawSteps: AgentStepRecord[] = message.agentSteps ?? [];
  const visibleToolCalls = toolCalls.filter((tc) => !HIDDEN_ORCHESTRATION_TOOLS.has(tc.name));
  const hasThinking =
    message.thinkingSegments.length > 0 ||
    Boolean(message.reasoningRaw?.trim()) ||
    rawSteps.some((s) => Boolean(s.reasoning?.trim()));
  const hasAuxiliaryBlocks =
    (message.taskSteps?.length ?? 0) > 0 ||
    (message.planHandoffs?.length ?? 0) > 0 ||
    (message.subagentRuns?.length ?? 0) > 0;

  if (rawSteps.length === 0) {
    if (message.status === "streaming" && visibleToolCalls.length > 0) {
      const liveNar = message.content.trim();
      return {
        interleavedSteps: [
          {
            stepIndex: 0,
            ...(liveNar ? { narration: liveNar } : {}),
            toolCalls: visibleToolCalls,
          },
        ],
        trailingToolCalls: [],
        concludingMarkdown: "",
        hasProcessContent: true,
      };
    }
    return {
      interleavedSteps: [],
      trailingToolCalls: visibleToolCalls,
      concludingMarkdown: message.content,
      hasProcessContent: hasThinking || visibleToolCalls.length > 0 || hasAuxiliaryBlocks,
    };
  }

  let lastToolStepIdx = -1;
  for (let i = 0; i < rawSteps.length; i++) {
    if (rawSteps[i]!.toolCalls.length > 0) {
      lastToolStepIdx = i;
    }
  }

  if (lastToolStepIdx < 0) {
    return {
      interleavedSteps: [],
      trailingToolCalls: visibleToolCalls,
      concludingMarkdown: message.content,
      hasProcessContent: hasThinking || visibleToolCalls.length > 0 || hasAuxiliaryBlocks,
    };
  }

  const intermediateSteps = rawSteps.slice(0, lastToolStepIdx + 1);
  let consumed = 0;
  const coveredToolIds = new Set<string>();
  const interleavedSteps = intermediateSteps.map((st) => {
    const rawNar = st.content?.trim() ?? "";
    if (rawNar) {
      const nextPos = advanceNarrationCursor(message.content, consumed, rawNar);
      if (nextPos !== null) {
        consumed = nextPos;
      }
    }
    const mappedTools = st.toolCalls
      .filter((stc) => !HIDDEN_ORCHESTRATION_TOOLS.has(stc.name))
      .map((stc) => mapToolRecordFromStep(stc, toolById, message, coveredToolIds));
    return {
      stepIndex: st.stepIndex,
      ...(rawNar ? { narration: rawNar } : {}),
      toolCalls: mappedTools,
    };
  });

  const uncoveredVisible = visibleToolCalls.filter((tc) => !coveredToolIds.has(tc.id));
  const tailFromContent =
    consumed > 0 ? message.content.slice(consumed).replace(/^\s+/u, "") : message.content;

  if (uncoveredVisible.length > 0 && message.status === "streaming") {
    const liveNar = tailFromContent.trim();
    interleavedSteps.push({
      stepIndex: lastToolStepIdx + 1,
      ...(liveNar ? { narration: liveNar } : {}),
      toolCalls: uncoveredVisible,
    });
    return {
      interleavedSteps,
      trailingToolCalls: [],
      concludingMarkdown: "",
      hasProcessContent: true,
    };
  }

  const postToolSteps = rawSteps.slice(lastToolStepIdx + 1);
  const postStepsMarkdown = postToolSteps
    .map((s) => s.content?.trim() ?? "")
    .filter(Boolean)
    .join("\n\n");

  let concludingMarkdown = tailFromContent;
  if (postStepsMarkdown) {
    concludingMarkdown = postStepsMarkdown;
  } else if (message.status !== "streaming" && postToolSteps.length > 0 && !postStepsMarkdown) {
    concludingMarkdown = "";
  } else if (
    message.status === "streaming" &&
    consumed === 0 &&
    interleavedSteps.some((s) => Boolean(s.narration))
  ) {
    concludingMarkdown = "";
  }

  const hasVisibleInterleaved = interleavedSteps.some(
    (s) => Boolean(s.narration) || s.toolCalls.length > 0,
  );
  return {
    interleavedSteps,
    trailingToolCalls: uncoveredVisible,
    concludingMarkdown,
    hasProcessContent:
      hasThinking || hasVisibleInterleaved || uncoveredVisible.length > 0 || hasAuxiliaryBlocks,
  };
}
