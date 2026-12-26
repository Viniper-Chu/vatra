import { randomUUID } from "node:crypto";
import { collectAncestorChain } from "../../shared/branch-tree";
import { existsSync } from "node:fs";
import { nearestSupportedEffort } from "../../shared/model-presets";
import { safeJsonParseObj } from "../../shared/path-utils";
import type { AgentStepRecord, BlindVerificationRecord, ChatMessage, ChatStreamEvent, ConnectionConfig, SessionSummary } from "../../shared/protocol";
import type { VatraDatabase } from "../db";
import { mergeLocalPolicyIntoConnection, resolveLocalPolicy } from "../local-qwen-probe";
import { executeMathSympySolve, MATH_SYMPY_SOLVE_TOOL_DEF } from "../math-solver";
import { formatConnectionError } from "../providers/types";
import { extractReferencedFiles } from "../workspace-tools";
import { resolveModelLabel } from "./runtime-helpers";
import { createChatMessage } from "../../shared/chat-message";
import { collectModelStep, recordUsage, UsageTally } from "./model-step";
import { isToolEngineEnabled } from "../tools/builtin-engines";

function extractLastBoxed(text: string): string | null {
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

function extractConclusionCandidate(text: string): string | null {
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

function normalizeComparableAnswer(raw: string): string {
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
  activeBlindVerifications: Map<string, { sessionId: string; controller: AbortController }>;
  isDisposed: () => boolean;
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

  const rawVerifierConn = session.dualModelEnabled ? plannerConnection : connection;
  const verifierConn = mergeLocalPolicyIntoConnection(rawVerifierConn);
  const verifierApiKey = session.dualModelEnabled ? plannerApiKey : apiKey;
  const verifierModelId = session.dualModelEnabled ? session.plannerModelId : session.modelId;
  const modelMeta = verifierConn.models.find((m) => m.id === verifierModelId);
  const efforts = modelMeta?.supportedEfforts ?? ["low"];
  const verifierEffort = nearestSupportedEffort(efforts, "high");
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

  const controller = new AbortController();
  host.activeBlindVerifications.set(assistantMessageId, { sessionId, controller });
  const mcpServers = host.db.listMcpServers();
  const mathSolverOn = isToolEngineEnabled(mcpServers, "math_sympy_solve");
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
    const blindSteps: AgentStepRecord[] = [];
    const usage = new UsageTally();

    for (let step = 0; step < 4; step++) {
      const stepMsgs: ChatMessage[] =
        blindSteps.length > 0
          ? [
              ...blindHistory,
              createChatMessage({
                id: `bv_msg_${randomUUID()}`,
                sessionId,
                parentId: parentUser.id,
                role: "assistant",
                content: "",
                agentSteps: blindSteps,
                status: "streaming",
              }),
            ]
          : blindHistory;

      const collected = await collectModelStep(
        {
          connection: verifierConn,
          apiKey: verifierApiKey,
          modelId: verifierModelId,
          reasoningEffort: verifierEffort,
          messages: stepMsgs,
          tools: step === 3 ? undefined : blindTools,
          extraSystemPrompt: blindSystemPrompt,
          localPolicy: verifierLocalPolicy,
          signal: controller.signal,
        },
        {
          onReasoning: (t) => {
            record.reasoning += t;
            emitProgress();
          },
          onText: (t) => {
            record.blindAnswer += t;
            emitProgress();
          },
        },
      );
      const { text: stepText, reasoning: stepReason, calls } = collected;
      usage.addStep(collected);

      // 引擎关闭时不提供该工具，模型仍原生调用也不执行（与扩展执行器同一归属表）。
      const mathCalls = mathSolverOn ? calls.filter((c) => c.name === "math_sympy_solve") : [];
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
        ...(collected.replay ? { replay: collected.replay } : {}),
        content: stepText,
        toolCalls: toolResults,
      });
    }

    if (!usage.isEmpty) {
      recordUsage(
        host.db,
        { sessionId, messageId: assistantMessageId, connection: verifierConn, modelId: verifierModelId, phase: "single" },
        usage,
      );
    }

    const origCand = extractConclusionCandidate(targetAssistant.content);
    const blindCand = extractConclusionCandidate(record.blindAnswer);
    let status: BlindVerificationRecord["status"] = "matched";
    let summary = "独立盲算已完成推演并生成对照解答";

    if (origCand && blindCand) {
      if (normalizeComparableAnswer(origCand) === normalizeComparableAnswer(blindCand)) {
        status = "matched";
        summary = `结论一致：原解答与独立盲算均指向 ${blindCand}`;
      } else if (mathSolverOn) {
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
      } else {
        status = "diverged";
        summary = `发现分歧：原解答结论「${origCand}」与独立盲算「${blindCand}」不一致（未启用符号求解器做等价检验，建议复核）`;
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
    if (!host.isDisposed()) {
      const latestMsg = host.db.listMessages(sessionId).find((m) => m.id === assistantMessageId);
      if (latestMsg) {
        const baseList = latestMsg.blindVerifications ?? existingList;
        const nextList = baseList.some((item) => item.id === record.id)
          ? baseList.map((item) => (item.id === record.id ? record : item))
          : [...baseList, record];
        host.db.updateMessageBlindVerifications(assistantMessageId, nextList);
        host.emit({
          type: "blind.updated",
          sessionId,
          messageId: assistantMessageId,
          verification: { ...record },
        });
      }
    }
  }

  return record;
}

