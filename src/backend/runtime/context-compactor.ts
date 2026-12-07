import type { AgentStepRecord, ChatMessage, ConnectionConfig } from "../../shared/protocol";
import type { VatraDatabase } from "../db";
import type { SecretStore } from "../keychain";
import { getProtocolAdapter } from "../providers";
import type { ActiveRun } from "./runtime-helpers";

/**
 * 单轮长链路执行期间的滚动微压缩：仅在步骤数与累计工具输出超过安全水位时，
 * 折叠较早步骤超过 1400 字符的陈旧输出（始终完整保留最近 keepRecentSteps 步）。
 */
export function compactInFlightSteps(
  steps: AgentStepRecord[],
  keepRecentSteps = 4,
  maxOutputChars = 1400,
  totalTriggerChars = 32_000,
): { compactedTools: number } {
  if (steps.length <= keepRecentSteps + 2) {
    return { compactedTools: 0 };
  }
  let totalOutputChars = 0;
  for (const st of steps) {
    for (const tc of st.toolCalls ?? []) {
      if (typeof tc.output === "string") totalOutputChars += tc.output.length;
    }
  }
  if (totalOutputChars <= totalTriggerChars) {
    return { compactedTools: 0 };
  }

  const cutoff = steps.length - keepRecentSteps;
  let compactedTools = 0;
  for (let i = 0; i < cutoff; i++) {
    const st = steps[i];
    if (!st?.toolCalls?.length) continue;
    for (let j = 0; j < st.toolCalls.length; j++) {
      const tc = st.toolCalls[j]!;
      if (typeof tc.output !== "string" || tc.output.length <= maxOutputChars) continue;
      const omitted = tc.output.length - 1200;
      const head = tc.output.slice(0, 700);
      const tail = tc.output.slice(-500);
      tc.output = `${head}\n...[本轮前序步骤输出已折叠 ${omitted} 字符以保护上下文窗口；如需重查可按行号 read_file]...\n${tail}`;
      compactedTools += 1;
    }
  }
  return { compactedTools };
}

export function microcompactStaleToolOutputs(
  messages: ChatMessage[],
  keepRecentAssistantTurns = 2,
  maxToolOutputChars = 1800,
): { messages: ChatMessage[]; compactedTools: number } {
  const assistantIndices: number[] = [];
  for (let i = 0; i < messages.length; i++) {
    if (messages[i]?.role === "assistant") {
      assistantIndices.push(i);
    }
  }
  if (keepRecentAssistantTurns >= assistantIndices.length) {
    return { messages, compactedTools: 0 };
  }
  const protectedSet = new Set(
    keepRecentAssistantTurns > 0 ? assistantIndices.slice(-keepRecentAssistantTurns) : [],
  );
  let compactedTools = 0;
  const nextMessages = messages.map((msg, idx) => {
    if (msg.role !== "assistant" || protectedSet.has(idx) || !msg.agentSteps || msg.agentSteps.length === 0) {
      return msg;
    }
    let msgChanged = false;
    const nextSteps = msg.agentSteps.map((step) => {
      if (!step.toolCalls || step.toolCalls.length === 0) return step;
      let stepChanged = false;
      const nextCalls = step.toolCalls.map((tc) => {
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
      if (!stepChanged) return step;
      msgChanged = true;
      return { ...step, toolCalls: nextCalls };
    });
    return msgChanged ? { ...msg, agentSteps: nextSteps } : msg;
  });
  return {
    messages: compactedTools > 0 ? nextMessages : messages,
    compactedTools,
  };
}


export async function compactMessagesInternal(db: VatraDatabase, params: {
  sessionId: string;
  messages: ChatMessage[];
  keepTail: number;
  focusHint?: string;
  connection?: ConnectionConfig;
  apiKey?: string;
  modelId?: string;
}): Promise<{ summaryText: string; compactedCount: number; tailMessages: ChatMessage[] }> {
  const { sessionId, messages, keepTail, focusHint, connection, apiKey, modelId } = params;
  const cutCount = Math.max(0, messages.length - keepTail);
  const toCompact = cutCount > 0 ? messages.slice(0, cutCount) : messages;
  const tailMessages = cutCount > 0 ? messages.slice(cutCount) : [];

  const transcript = toCompact
    .map((m) => {
      const who = m.role === "user" ? "用户" : "助手";
      const tools = (m.toolCalls ?? []).map((t) => `${t.title}(${t.status})`).join("、");
      return `[${who}] ${m.content.slice(0, 1200)}${tools ? `\n  工具记录：${tools}` : ""}`;
    })
    .join("\n\n")
    .slice(0, 18000);

  let summaryText = "";
  if (connection && modelId) {
    try {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 16000);
      try {
        const adapter = getProtocolAdapter(connection.protocol);
        const syntheticUser: ChatMessage = {
          id: `compact_req_${Date.now()}`,
          sessionId,
          parentId: null,
          role: "user",
          content:
            `请将以下历史对话浓缩成结构化上下文记忆摘要（保留核心目标、确认决策、关键公式与结论、文件/工具路径、报错与待办${focusHint ? `；重点关注：${focusHint}` : ""}，1200 字以内）：\n\n` +
            transcript,
          thinkingSegments: [],
          toolCalls: [],
          status: "completed",
          createdAt: Date.now(),
          updatedAt: Date.now(),
        };
        for await (const ev of adapter.stream({
          connection,
          apiKey,
          modelId,
          reasoningEffort: "off",
          messages: [syntheticUser],
          extraSystemPrompt: "[上下文压缩助手] 只输出精炼的中文摘要正文，不寒暄，不使用工具。",
          signal: ctrl.signal,
        })) {
          if (ev.type === "text-delta") summaryText += ev.text;
        }
      } finally {
        clearTimeout(timer);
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
    const touchedTools = toCompact
      .flatMap((m) => m.toolCalls ?? [])
      .map((t) => `${t.title}${t.target ? ` [${t.target}]` : ""}`);
    summaryText = [
      focusHint ? `重点聚焦：${focusHint}` : "",
      userGoals.length ? `核心诉求（${userGoals.length} 条）：\n${userGoals.slice(-5).join("\n")}` : "",
      assistantConclusions.length
        ? `阶段结论（${assistantConclusions.length} 条）：\n${assistantConclusions.slice(-5).join("\n")}`
        : "",
      touchedTools.length ? `已调用工具与文件：${[...new Set(touchedTools)].slice(-8).join("；")}` : "",
    ]
      .filter(Boolean)
      .join("\n\n") || "已完成前期多轮上下文归纳。";
  }

  const lastCompacted = toCompact.at(-1);
  db.saveSessionCompaction(sessionId, summaryText, lastCompacted?.id ?? null);
  return { summaryText, compactedCount: toCompact.length, tailMessages };
}

export async function runCompactSession(
deps: { db: VatraDatabase; secrets: SecretStore; activeRuns: Map<string, ActiveRun>; runningSessionIds: () => ReadonlySet<string> },

  sessionId: string,
  focusHint?: string,
): Promise<{
  ok: boolean;
  summaryText: string;
  compactedCount: number;
  session: NonNullable<ReturnType<VatraDatabase["getSessionDetail"]>>;
}> {
  if (deps.activeRuns.has(sessionId)) {
    throw new Error("当前会话正在生成中，请先停止或等待完成后再压缩上下文。");
  }
  const detail = deps.db.getSessionDetail(sessionId, deps.runningSessionIds());
  if (!detail) throw new Error("会话不存在。");
  const visible = detail.messages.filter((m) => !m.id.startsWith("ctx_sum_"));
  if (visible.length === 0) {
    throw new Error("当前对话尚无历史消息，无需压缩。");
  }
  const conn = deps.db.getConnection(detail.summary.connectionId);
  const apiKey = conn ? (await deps.secrets.get(conn.id)) ?? undefined : undefined;
  const keepTail = visible.length > 4 ? 4 : Math.max(1, visible.length - 1);
  const res = await compactMessagesInternal(deps.db, {
    sessionId,
    messages: visible,
    keepTail,
    focusHint,
    connection: conn ?? undefined,
    apiKey,
    modelId: detail.summary.modelId,
  });
  const updated = deps.db.getSessionDetail(sessionId, deps.runningSessionIds())!;
  return {
    ok: true,
    summaryText: res.summaryText,
    compactedCount: res.compactedCount,
    session: updated,
  };
}

