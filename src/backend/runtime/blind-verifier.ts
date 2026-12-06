import { randomUUID } from "node:crypto";
import { collectAncestorChain } from "../../shared/branch-tree";
import { existsSync } from "node:fs";
import { safeJsonParseObj } from "../../shared/path-utils";
import type {
  AgentStepRecord,
  AgentToolName,
  BlindVerificationRecord,
  ChatMessage,
  ChatStreamEvent,
  ConnectionConfig,
  SessionSummary,
  TurnUsage,
} from "../../shared/protocol";
import type { VatraDatabase } from "../db";
import { resolveLocalPolicy } from "../local-qwen-probe";
import { executeMathSympySolve, MATH_SYMPY_SOLVE_TOOL_DEF } from "../math-solver";
import { getProtocolAdapter } from "../providers";
import { extractReferencedFiles } from "../workspace-tools";
import { estimateTokens } from "./token-estimator";
import { formatConnectionError, resolveModelLabel } from "./runtime-helpers";

export function extractLastBoxed(text: string): string | null {
  const idx = text.lastIndexOf("\\boxed{");
  if (idx < 0) return null;
  let depth = 0;
  let start = idx + "\\boxed{".length;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (ch === "{") depth++;
    else if (ch === "}") {
      if (depth === 0) return text.slice(start, i).trim();
      depth--;
    }
  }
  return null;
}

export function extractConclusionCandidate(text: string): string | null {
  const boxed = extractLastBoxed(text);
  if (boxed) return boxed;

  const lines = text
    .split(/\r?\n/u)
    .map((l) => l.trim())
    .filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i];
    const m = /(?:结论|最终答案|答案|最大值|最小值|解集|取值范围|故)[^：:=]*[：:=]\s*(.+)$/u.exec(line);
    if (m && m[1]?.trim()) {
      return m[1].trim().replace(/[。；.;]+$/u, "");
    }
  }

  const mathMatches = [...text.matchAll(/\$\$([^$]+)\$\$|\$([^$\n]+)\$/gu)];
  const lastMath = mathMatches.at(-1);
  if (lastMath) {
    return (lastMath[1] || lastMath[2] || "").trim();
  }
  return null;
}

export function normalizeComparableAnswer(raw: string): string {
  return raw
    .replace(/\$+/gu, "")
    .replace(/\\(left|right|mathrm|text|displaystyle)/gu, "")
    .replace(/\\dfrac/gu, "\\frac")
    .replace(/\s+/gu, "")
    .toLowerCase();
}


export async function runBlindVerification(
host: {
  db: VatraDatabase;
  activeBlindVerifications: Set<string>;
  resolveSessionExecutionTarget: (sessionId: string) => Promise<{
    session: SessionSummary;
    connection: ConnectionConfig;
    apiKey?: string;
    plannerConnection: ConnectionConfig;
    plannerApiKey?: string;
  }>;
  emit: (event: ChatStreamEvent) => void;
},
    sessionId: string,
  assistantMessageId: string,
): Promise<BlindVerificationRecord> {
  if (host.activeBlindVerifications.has(assistantMessageId)) {
    throw new Error("该条回答正在进行盲算复核，请稍候。");
  }

  const { session, connection, apiKey, plannerConnection, plannerApiKey } =
    await host.resolveSessionExecutionTarget(sessionId);
  const allMessages = host.db.listMessages(sessionId);
  const targetAssistant = allMessages.find(
    (m) => m.id === assistantMessageId && m.role === "assistant",
  );
  if (!targetAssistant || !targetAssistant.content.trim()) {
    throw new Error("未找到有效的助手回答内容，无法启动盲算复核。");
  }
  if (!targetAssistant.parentId) {
    throw new Error("未找到对应的用户原题，无法启动盲算复核。");
  }

  const parentUser = allMessages.find(
    (m) => m.id === targetAssistant.parentId && m.role === "user",
  );
  if (!parentUser) {
    throw new Error("未找到对应的用户提问记录。");
  }

  // 绝对零原回答上下文：只取至用户原题结束的纯净祖先链，彻底剥离原回答及其推导与思考
  const rawAncestors = collectAncestorChain(allMessages, parentUser.id);
  const workspaceRoot =
    session.effectiveWorkspaceDir && existsSync(session.effectiveWorkspaceDir)
      ? session.effectiveWorkspaceDir
      : null;
  const blindHistory: ChatMessage[] = rawAncestors.map((m, idx) => {
    if (m.role === "assistant") {
      return {
        ...m,
        reasoningRaw: undefined,
        thinkingSegments: [],
        toolCalls: [],
        planHandoffs: undefined,
        agentSteps: undefined,
        blindVerifications: undefined,
      };
    }
    if (idx === rawAncestors.length - 1 && workspaceRoot && !m.referencedContextBlock) {
      const extracted = extractReferencedFiles(workspaceRoot, m.content);
      if (extracted.contextBlock) {
        return { ...m, referencedContextBlock: extracted.contextBlock };
      }
    }
    return m;
  });

  const verifierConn = session.dualModelEnabled ? plannerConnection : connection;
  const verifierApiKey = session.dualModelEnabled ? plannerApiKey : apiKey;
  const verifierModelId = session.dualModelEnabled ? session.plannerModelId : session.modelId;
  const modelMeta = verifierConn.models.find((m) => m.id === verifierModelId);
  const efforts = modelMeta?.supportedEfforts ?? ["low"];
  const verifierEffort = efforts.includes("high")
    ? "high"
    : efforts.includes("medium")
      ? "medium"
      : efforts[efforts.length - 1];
  const verifierLocalPolicy = resolveLocalPolicy(verifierConn);
  const verifierLabel = resolveModelLabel(verifierConn, verifierModelId);

  const record: BlindVerificationRecord = {
    id: `bv_${randomUUID().slice(0, 8)}`,
    status: "running",
    verifierModelLabel: verifierLabel,
    reasoning: "",
    blindAnswer: "",
    comparisonSummary: "正在零上下文独立重算原题并核验结论…",
    startedAt: Date.now(),
  };

  const existingList = [...(targetAssistant.blindVerifications ?? []), record];
  targetAssistant.blindVerifications = existingList;
  host.db.updateMessageBlindVerifications(assistantMessageId, existingList);
  host.emit({
    type: "blind.updated",
    sessionId,
    messageId: assistantMessageId,
    verification: { ...record },
  });

  host.activeBlindVerifications.add(assistantMessageId);
  const controller = new AbortController();
  const mcpServers = host.db.listMcpServers();
  const mathSolverOn = mcpServers.some(
    (s) => s.builtinId === "vatra-math-solver" && s.enabled,
  );
  const blindTools = mathSolverOn ? [MATH_SYMPY_SOLVE_TOOL_DEF] : undefined;
  const blindSystemPrompt =
    "[独立盲算复核]\n你正在执行完全独立的零上下文盲算核验。上方未展示任何既有回答或中间结论，请仅根据用户原题干从零独立推导；重要导数、极值、根与积分结果建议调用 math_sympy_solve 符号验算；并在回答结尾务必用 $\\boxed{...}$ 明确给出最终结论。";

  let lastPushAt = Date.now();
  const emitProgress = (force = false) => {
    const now = Date.now();
    if (!force && now - lastPushAt < 350) return;
    lastPushAt = now;
    host.emit({
      type: "blind.updated",
      sessionId,
      messageId: assistantMessageId,
      verification: { ...record },
    });
  };

  try {
    const adapter = getProtocolAdapter(verifierConn.protocol);
    const blindSteps: AgentStepRecord[] = [];
    let totalIn = 0;
    let totalOut = 0;
    let totalReason = 0;
    let totalCache = 0;

    for (let step = 0; step < 4; step++) {
      const stepMsgs: ChatMessage[] =
        blindSteps.length > 0
          ? [
              ...blindHistory,
              {
                id: `bv_msg_${randomUUID()}`,
                sessionId,
                parentId: parentUser.id,
                role: "assistant",
                content: "",
                thinkingSegments: [],
                toolCalls: [],
                agentSteps: blindSteps,
                status: "streaming",
                createdAt: Date.now(),
                updatedAt: Date.now(),
              },
            ]
          : blindHistory;

      let stepReason = "";
      let stepText = "";
      let stepUsage: TurnUsage | undefined;
      const calls: Array<{ id: string; name: AgentToolName; argsJson: string }> = [];

      for await (const ev of adapter.stream({
        connection: verifierConn,
        apiKey: verifierApiKey,
        modelId: verifierModelId,
        reasoningEffort: verifierEffort,
        messages: stepMsgs,
        tools: step === 3 ? undefined : blindTools,
        extraSystemPrompt: blindSystemPrompt,
        localPolicy: verifierLocalPolicy,
        signal: controller.signal,
      })) {
        if (ev.type === "reasoning-delta") {
          stepReason += ev.text;
          record.reasoning += ev.text;
          emitProgress();
        } else if (ev.type === "text-delta") {
          stepText += ev.text;
          record.blindAnswer += ev.text;
          emitProgress();
        } else if (ev.type === "tool-call") {
          calls.push({ id: ev.id, name: ev.name, argsJson: ev.argsJson });
        } else if (ev.type === "usage") {
          stepUsage = ev.usage;
        }
      }

      if (stepUsage || stepText || stepReason) {
        totalIn = stepUsage?.inputTokens || totalIn;
        totalOut += stepUsage?.outputTokens || estimateTokens(stepText);
        totalReason += stepUsage?.reasoningTokens || estimateTokens(stepReason);
        totalCache = stepUsage?.cacheReadTokens || totalCache;
      }

      const mathCalls = calls.filter((c) => c.name === "math_sympy_solve");
      if (mathCalls.length === 0) break;

      const toolResults: AgentStepRecord["toolCalls"] = [];
      for (const c of mathCalls) {
        const res = await executeMathSympySolve(safeJsonParseObj(c.argsJson), controller.signal);
        record.sympySummary = res.output.slice(0, 600);
        toolResults.push({
          id: c.id,
          name: c.name,
          argsJson: c.argsJson,
          output: res.output,
          ...(res.isError ? { isError: true } : {}),
        });
      }
      blindSteps.push({
        stepIndex: step,
        ...(stepReason ? { reasoning: stepReason } : {}),
        content: stepText,
        toolCalls: toolResults,
      });
    }

    if (totalIn || totalOut || totalReason) {
      host.db.recordUsageEvent({
        id: `ue_${randomUUID()}`,
        sessionId,
        messageId: assistantMessageId,
        connectionId: verifierConn.id,
        connectionName: verifierConn.name,
        modelId: verifierModelId,
        phase: "single",
        inputTokens: totalIn,
        outputTokens: totalOut,
        reasoningTokens: totalReason,
        cacheReadTokens: totalCache,
        promptMs: null,
        tokensPerSecond: null,
      });
    }

    const origCand = extractConclusionCandidate(targetAssistant.content);
    const blindCand = extractConclusionCandidate(record.blindAnswer);
    let status: BlindVerificationRecord["status"] = "matched";
    let summary = "独立盲算已完成推演并生成对照解答";

    if (origCand && blindCand) {
      if (normalizeComparableAnswer(origCand) === normalizeComparableAnswer(blindCand)) {
        status = "matched";
        summary = `结论一致：原解答与独立盲算均指向 ${blindCand}`;
      } else {
        const eqCheck = await executeMathSympySolve(
          {
            operation: "check_equivalence",
            expression: origCand,
            targetExpression: blindCand,
          },
          controller.signal,
        );
        if (eqCheck.data?.equivalent === true) {
          status = "matched";
          summary = `符号验算等价：原结果（${origCand}）与盲算结果（${blindCand}）数学等价`;
        } else {
          status = "diverged";
          summary = `发现分歧：原解答结论「${origCand}」与独立盲算「${blindCand}」不一致，建议复核`;
        }
      }
    }

    record.status = status;
    record.comparisonSummary = summary;
    record.completedAt = Date.now();
  } catch (error) {
    record.status = "error";
    record.comparisonSummary = formatConnectionError(error, verifierConn);
    record.completedAt = Date.now();
  } finally {
    host.activeBlindVerifications.delete(assistantMessageId);
    const nextList = existingList.map((item) => (item.id === record.id ? record : item));
    host.db.updateMessageBlindVerifications(assistantMessageId, nextList);
    host.emit({
      type: "blind.updated",
      sessionId,
      messageId: assistantMessageId,
      verification: { ...record },
    });
  }

  return record;
}

