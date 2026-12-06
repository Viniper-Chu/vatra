import type { ChatMessage, ConnectionConfig, TurnUsage } from "../../shared/protocol";
import type { VatreDatabase } from "../db";
import type { SecretStore } from "../keychain";
import { getProtocolAdapter } from "../providers";
import type { ActiveRun } from "./runtime-helpers";

export function estimateTokens(text: string): number {
  if (!text) return 0;
  let ascii = 0;
  let nonAscii = 0;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) < 128) ascii++;
    else nonAscii++;
  }
  return Math.max(1, Math.round(ascii / 3.8 + nonAscii * 0.72));
}

export function estimateMessageContextTokens(msg: ChatMessage): number {
  let total = estimateTokens(msg.content) + 16;
  for (const step of msg.agentSteps ?? []) {
    if (step.content) {
      total += estimateTokens(step.content);
    }
    for (const tc of step.toolCalls ?? []) {
      total += estimateTokens(tc.argsJson) + estimateTokens(tc.output) + 12;
    }
  }
  return total;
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


export async function compactMessagesInternal(db: VatreDatabase, params: {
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
deps: { db: VatreDatabase; secrets: SecretStore; activeRuns: Map<string, ActiveRun>; runningSessionIds: () => ReadonlySet<string> },

  sessionId: string,
  focusHint?: string,
): Promise<{
  ok: boolean;
  summaryText: string;
  compactedCount: number;
  session: NonNullable<ReturnType<VatreDatabase["getSessionDetail"]>>;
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

