import { randomUUID } from "node:crypto";
import type { ReasoningEffort } from "../../shared/model-presets";
import { safeJsonParseObj } from "../../shared/path-utils";
import type {
  AgentPhase,
  ChatMessage,
  ConnectionConfig,
  PromptChainStageRecord,
  QualityLoopRoundRecord,
  QualityLoopTrace,
} from "../../shared/protocol";
import type { VatraDatabase } from "../db";
import { resolveLocalPolicy } from "../local-qwen-probe";
import { executeMathSympySolve } from "../math-solver";
import { getProtocolAdapter } from "../providers";
import type { ToolSchemaDef } from "../providers/types";
import { estimateTokens } from "./token-estimator";

export const RUN_PROMPT_CHAIN_TOOL_DEF: ToolSchemaDef = {
  name: "run_prompt_chain",
  description:
    "执行提示词链（Prompt Chaining）多阶段有序推理流水线（默认 3 阶段：提取信息与约束 -> 生成结构化草稿 -> 校验完善输出）。每阶段产出经有效性门禁检验后再传给下一阶段，未达标自动修正重试。",
  inputSchema: {
    type: "object",
    properties: {
      goal: { type: "string", description: "整个提示词链要达成的工作目标" },
      sourceMaterial: { type: "string", description: "可选原始材料、题干、需求上下文或参考文本" },
      stages: {
        type: "array",
        maxItems: 4,
        description: "可选自定义 2 至 4 个阶段，未提供时默认执行 提取->初稿->完善 三阶段",
        items: {
          type: "object",
          properties: {
            name: { type: "string", description: "阶段名称" },
            instruction: { type: "string", description: "该阶段的提示词指令与输出结构要求" },
            validationRule: { type: "string", description: "可选本阶段校验准则（如：必须包含参数边界或表格）" },
          },
          required: ["name", "instruction"],
        },
      },
    },
    required: ["goal"],
  },
};

export const EVALUATE_AND_OPTIMIZE_TOOL_DEF: ToolSchemaDef = {
  name: "evaluate_and_optimize",
  description:
    "执行「自我反思（reflection）」或独立「评估与优化闭环（evaluator_optimizer）」：依据质量准则（以及可选 sympyCheckExpr 符号验算）由评估器打分并挑错，若未达标则由优化器按反馈修订草稿，多轮收敛（最多 3 轮）后返回最优交付稿。",
  inputSchema: {
    type: "object",
    properties: {
      mode: {
        type: "string",
        enum: ["reflection", "evaluator_optimizer"],
        description: "reflection 自我反思修订；evaluator_optimizer 独立评估器打分 + 优化器迭代改进",
      },
      taskPrompt: { type: "string", description: "原始任务/题目要求" },
      candidateDraft: { type: "string", description: "待评估与优化的初稿内容" },
      criteria: {
        type: "array",
        items: { type: "string" },
        description: "可选质量评估准则列表",
      },
      sympyCheckExpr: {
        type: "string",
        description: "可选需调用 SymPy 校验的数学表达式或方程（用于严谨核验结论）",
      },
      maxIterations: {
        type: "number",
        description: "最大优化迭代轮次（1 至 3，默认 2）",
      },
    },
    required: ["mode", "taskPrompt", "candidateDraft"],
  },
};

export interface ModelLoopTarget {
  db: VatraDatabase;
  sessionId: string;
  assistantMessageId: string;
  phase: AgentPhase;
  connection: ConnectionConfig;
  apiKey?: string;
  modelId: string;
  reasoningEffort?: ReasoningEffort;
  evaluatorConnection?: ConnectionConfig;
  evaluatorApiKey?: string;
  evaluatorModelId?: string;
  evaluatorEffort?: ReasoningEffort;
  signal: AbortSignal;
}

async function callSingleTurnCompletion(
  target: ModelLoopTarget,
  opts: {
    useEvaluatorModel?: boolean;
    systemPrompt: string;
    userPrompt: string;
  },
): Promise<{ text: string; modelLabel: string }> {
  const conn =
    opts.useEvaluatorModel && target.evaluatorConnection ? target.evaluatorConnection : target.connection;
  const key =
    opts.useEvaluatorModel && target.evaluatorConnection ? target.evaluatorApiKey : target.apiKey;
  const mId =
    opts.useEvaluatorModel && target.evaluatorModelId ? target.evaluatorModelId : target.modelId;
  const effort =
    (opts.useEvaluatorModel && target.evaluatorEffort ? target.evaluatorEffort : target.reasoningEffort) ??
    "low";
  const modelLabel = conn.models.find((m) => m.id === mId)?.label ?? mId;
  const adapter = getProtocolAdapter(conn.protocol);
  const localPolicy = resolveLocalPolicy(conn);

  const msg: ChatMessage = {
    id: `loop_${randomUUID().slice(0, 8)}`,
    sessionId: target.sessionId,
    parentId: null,
    role: "user",
    content: opts.userPrompt,
    thinkingSegments: [],
    toolCalls: [],
    status: "completed",
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };

  let text = "";
  let reasoning = "";
  let usageIn = 0;
  let usageOut = 0;
  let usageReason = 0;
  let usageCache = 0;

  for await (const ev of adapter.stream({
    connection: conn,
    apiKey: key,
    modelId: mId,
    reasoningEffort: effort,
    messages: [msg],
    extraSystemPrompt: opts.systemPrompt,
    localPolicy,
    signal: target.signal,
  })) {
    if (target.signal.aborted) {
      throw new DOMException("Aborted", "AbortError");
    }
    if (ev.type === "text-delta") text += ev.text;
    else if (ev.type === "reasoning-delta") reasoning += ev.text;
    else if (ev.type === "usage") {
      usageIn = ev.usage.inputTokens || usageIn;
      usageOut = ev.usage.outputTokens || usageOut;
      usageReason = ev.usage.reasoningTokens || usageReason;
      usageCache = ev.usage.cacheReadTokens || usageCache;
    }
  }

  target.db.recordUsageEvent({
    id: `ue_${randomUUID()}`,
    sessionId: target.sessionId,
    messageId: target.assistantMessageId,
    connectionId: conn.id,
    connectionName: conn.name,
    modelId: mId,
    phase: target.phase,
    inputTokens: usageIn,
    outputTokens: usageOut || estimateTokens(text),
    reasoningTokens: usageReason || estimateTokens(reasoning),
    cacheReadTokens: usageCache,
    promptMs: null,
    tokensPerSecond: null,
  });

  return { text: text.trim(), modelLabel };
}

function validateChainStageOutput(
  stageOutput: string,
  validationRule?: string,
): { ok: boolean; note: string } {
  const clean = stageOutput.trim();
  if (!clean || clean.length < 12) {
    return { ok: false, note: "输出内容过短或为空，未通过结构化阶段门禁。" };
  }
  if (/\[(?:stage_invalid|invalid_output)\]/iu.test(clean)) {
    return { ok: false, note: "阶段自检标记为无效结果，触发修正重试。" };
  }
  if (validationRule && /json/iu.test(validationRule)) {
    const brace = /\{[\s\S]*\}|\[[\s\S]*\]/u.test(clean);
    if (!brace) {
      return { ok: false, note: "未包含符合校验规则的结构化 JSON 片段。" };
    }
  }
  return { ok: true, note: "已通过阶段结构与完整性校验" };
}

function summarizeStagePreview(raw: string): string {
  const single = raw.replace(/\s+/gu, " ").trim();
  return single.length > 180 ? `${single.slice(0, 178)}…` : single;
}

export async function executePromptChainTool(
  target: ModelLoopTarget,
  args: Record<string, unknown>,
  onUpdate: (stages: PromptChainStageRecord[]) => void,
): Promise<{ output: string; isError?: boolean; stages: PromptChainStageRecord[] }> {
  const goal = String(args.goal ?? "").trim();
  if (!goal) {
    return { output: "run_prompt_chain 需要非空的 goal 参数。", isError: true, stages: [] };
  }
  const sourceMaterial = String(args.sourceMaterial ?? "").trim();

  const rawStages = Array.isArray(args.stages) ? args.stages.slice(0, 4) : [];
  const stagesInput =
    rawStages.length >= 2
      ? rawStages.map((s, idx) => {
          const rec = s && typeof s === "object" ? (s as Record<string, unknown>) : {};
          return {
            name: String(rec.name ?? `阶段 ${idx + 1}`).trim() || `阶段 ${idx + 1}`,
            instruction: String(rec.instruction ?? goal).trim() || goal,
            validationRule: typeof rec.validationRule === "string" ? rec.validationRule.trim() : undefined,
          };
        })
      : [
          {
            name: "阶段 1 · 提取结构信息",
            instruction: `请围绕目标「${goal}」提取原始材料中的核心要件、数值约束、未知量与风险边界，输出清晰要点清单。`,
            validationRule: "必须分条列出至少两项约束或结构要素",
          },
          {
            name: "阶段 2 · 生成初稿",
            instruction: "严格基于上一步提取的结构化信息，完成面向最终目标的完整初稿，公式与条款保持严谨一致。",
            validationRule: "内容应完整覆盖前一阶段要点",
          },
          {
            name: "阶段 3 · 校验与润色完善",
            instruction: "审校并完善上一阶段草稿：检查遗漏、数值/逻辑一致性与格式规范，输出可直接使用的高质量终稿。",
            validationRule: "不得遗留占位符或明显逻辑断点",
          },
        ];

  const records: PromptChainStageRecord[] = stagesInput.map((st, idx) => ({
    index: idx,
    name: st.name,
    status: "running",
    attempts: 0,
    outputSummary: "",
  }));

  let previousOutput = sourceMaterial;

  for (let i = 0; i < stagesInput.length; i += 1) {
    const spec = stagesInput[i]!;
    const rec = records[i]!;
    let stagePassed = false;
    let lastErrorNote = "";
    let acceptedText = "";

    for (let attempt = 1; attempt <= 2; attempt += 1) {
      rec.attempts = attempt;
      rec.status = attempt === 1 ? "running" : "retrying";
      onUpdate(records.map((r) => ({ ...r })));

      const retryAddon =
        attempt > 1
          ? `\n\n[上次阶段输出未通过校验：${lastErrorNote}] 请严格按照本阶段指令与校验要求重新生成高质量结果。`
          : "";
      const userPrompt = [
        `总体目标：${goal}`,
        `当前处于第 ${i + 1}/${stagesInput.length} 阶段「${spec.name}」`,
        `阶段指令：${spec.instruction}`,
        spec.validationRule ? `校验要求：${spec.validationRule}` : "",
        previousOutput ? `[上一阶段输入材料]\n${previousOutput}` : "",
      ]
        .filter(Boolean)
        .join("\n\n") + retryAddon;

      const res = await callSingleTurnCompletion(target, {
        systemPrompt:
          "你正在执行多阶段提示词链（Prompt Chaining）中的一个精准步骤。请仅围绕当前阶段指令产出清晰、结构化、可直接传递至下一阶段的内容。",
        userPrompt,
      });

      const check = validateChainStageOutput(res.text, spec.validationRule);
      if (check.ok) {
        stagePassed = true;
        acceptedText = res.text;
        rec.status = "passed";
        rec.validationNote = attempt > 1 ? `${check.note}（第 2 次重试后通过）` : check.note;
        rec.outputSummary = summarizeStagePreview(res.text);
        break;
      } else {
        lastErrorNote = check.note;
        rec.validationNote = check.note;
        rec.outputSummary = summarizeStagePreview(res.text);
      }
    }

    onUpdate(records.map((r) => ({ ...r })));
    if (!stagePassed) {
      rec.status = "failed";
      rec.validationNote = lastErrorNote || "多次重试仍未通过阶段校验";
      onUpdate(records.map((r) => ({ ...r })));
      return {
        output: `提示词链在阶段「${spec.name}」多次重试后仍未通过校验：${rec.validationNote}`,
        isError: true,
        stages: records,
      };
    }
    previousOutput = acceptedText;
  }

  return {
    output: JSON.stringify(
      {
        ok: true,
        goal,
        stageCount: records.length,
        stages: records,
        finalOutput: previousOutput,
      },
      null,
      2,
    ),
    stages: records,
  };
}

function parseEvaluationJson(
  rawText: string,
  sympyFailed: boolean,
): { passed: boolean; score: number; issues: string[]; guidance: string } {
  const parsed = safeJsonParseObj(rawText);
  if (typeof parsed.score === "number" || typeof parsed.passed === "boolean") {
    const score = Math.max(0, Math.min(100, Number(parsed.score ?? (parsed.passed ? 90 : 60))));
    const issues = Array.isArray(parsed.issues)
      ? parsed.issues.map((x) => String(x).trim()).filter(Boolean)
      : [];
    const passedRaw = typeof parsed.passed === "boolean" ? parsed.passed : score >= 85 && issues.length === 0;
    const finalIssues = sympyFailed ? ["SymPy 符号验算提示潜在不一致或报错，请逐项核验", ...issues] : issues;
    return {
      passed: sympyFailed ? false : passedRaw,
      score: sympyFailed ? Math.min(score, 68) : score,
      issues: finalIssues,
      guidance: String(parsed.guidance ?? parsed.critique ?? "").trim(),
    };
  }

  const hasPassMarker = /(?:^|\b)(?:pass(?:ed)?|达标|通过)(?:\b|$)/iu.test(rawText) && !/未通过|不达标|fail/iu.test(rawText);
  const extractedScoreMatch = /(?:评分|score|得分)[^0-9]*(\d{1,3})/iu.exec(rawText);
  const score = extractedScoreMatch
    ? Math.max(0, Math.min(100, Number(extractedScoreMatch[1])))
    : hasPassMarker
      ? 90
      : 68;
  return {
    passed: sympyFailed ? false : hasPassMarker && score >= 85,
    score: sympyFailed ? Math.min(score, 68) : score,
    issues: sympyFailed ? ["SymPy 验算未通过，需修订结论", rawText.slice(0, 160)] : hasPassMarker ? [] : [rawText.slice(0, 180)],
    guidance: rawText.slice(0, 400),
  };
}

export async function executeEvaluateAndOptimizeTool(
  target: ModelLoopTarget,
  args: Record<string, unknown>,
  onUpdate: (trace: QualityLoopTrace) => void,
): Promise<{ output: string; isError?: boolean; trace: QualityLoopTrace }> {
  const mode: QualityLoopTrace["mode"] =
    args.mode === "reflection" ? "reflection" : "evaluator_optimizer";
  const taskPrompt = String(args.taskPrompt ?? "").trim();
  const initialDraft = String(args.candidateDraft ?? "").trim();
  if (!taskPrompt || !initialDraft) {
    const emptyTrace: QualityLoopTrace = {
      mode,
      status: "capped",
      criteria: [],
      rounds: [],
      unresolvedNote: "缺少 taskPrompt 或 candidateDraft。",
    };
    return { output: "evaluate_and_optimize 需要提供 taskPrompt 与 candidateDraft。", isError: true, trace: emptyTrace };
  }

  const criteria = Array.isArray(args.criteria) && args.criteria.length > 0
    ? args.criteria.map((c) => String(c).trim()).filter(Boolean).slice(0, 6)
    : ["核心结论与步骤完全准确无误", "边界条件、异常情形与约束无遗漏", "表达清晰精炼且格式规范"];
  const sympyCheckExpr = typeof args.sympyCheckExpr === "string" ? args.sympyCheckExpr.trim() : "";
  const maxIterations = Math.max(1, Math.min(3, Number(args.maxIterations ?? 2) || 2));

  let sympyNote: string | undefined;
  let sympyFailed = false;
  if (sympyCheckExpr) {
    const symRes = await executeMathSympySolve(
      { operation: "simplify", expression: sympyCheckExpr },
      target.signal,
    );
    sympyNote = symRes.output.slice(0, 220);
    sympyFailed = Boolean(symRes.isError);
  }

  const trace: QualityLoopTrace = {
    mode,
    status: "running",
    criteria,
    rounds: [],
  };
  onUpdate({ ...trace, rounds: [] });

  let currentDraft = initialDraft;
  let bestDraft = initialDraft;
  let bestScore = -1;

  for (let round = 1; round <= maxIterations; round += 1) {
    const isIndependentEvaluator = mode === "evaluator_optimizer";
    const evalSystemPrompt = isIndependentEvaluator
      ? "你是一名严苛且完全独立的第三方质量评估器（Evaluator），不迁就生成器的原有表述。请逐条对照质量准则与工具验算结果审查候选稿，并仅输出 JSON：{\"passed\": boolean, \"score\": 0-100, \"issues\": string[], \"guidance\": string}。"
      : "你正在执行自我反思审校（Self-Reflection）。请客观挑出当前回答中的错误、遗漏与不够严谨之处，并仅输出 JSON：{\"passed\": boolean, \"score\": 0-100, \"issues\": string[], \"guidance\": string}。";

    const evalRes = await callSingleTurnCompletion(target, {
      useEvaluatorModel: isIndependentEvaluator,
      systemPrompt: evalSystemPrompt,
      userPrompt: [
        `[原始任务]\n${taskPrompt}`,
        `[质量评估准则]\n${criteria.map((c, idx) => `${idx + 1}. ${c}`).join("\n")}`,
        sympyNote ? `[SymPy 确定性验算参考]\n${sympyNote}` : "",
        `[第 ${round} 轮待评估候选稿]\n${currentDraft}`,
      ]
        .filter(Boolean)
        .join("\n\n"),
    });

    const parsedEval = parseEvaluationJson(evalRes.text, sympyFailed && round === 1);
    if (parsedEval.score >= bestScore) {
      bestScore = parsedEval.score;
      bestDraft = currentDraft;
    }

    const roundRec: QualityLoopRoundRecord = {
      round,
      mode,
      evaluatorLabel: isIndependentEvaluator ? `${evalRes.modelLabel} (独立评估)` : `${evalRes.modelLabel} (自我反思)`,
      passed: parsedEval.passed,
      score: parsedEval.score,
      issues: parsedEval.issues,
      ...(round === 1 && sympyNote ? { sympyNote } : {}),
    };

    if (parsedEval.passed) {
      trace.rounds.push(roundRec);
      trace.status = "passed";
      onUpdate({ ...trace, rounds: trace.rounds.map((r) => ({ ...r })) });
      return {
        output: JSON.stringify(
          {
            ok: true,
            mode,
            status: "passed",
            bestScore: parsedEval.score,
            rounds: trace.rounds,
            finalDraft: bestDraft,
          },
          null,
          2,
        ),
        trace,
      };
    }

    if (round < maxIterations) {
      const optSystemPrompt = isIndependentEvaluator
        ? "你担任优化器（Optimizer）。请严格逐条吸纳评估器给出的问题清单与修改建议，全面修正并优化候选稿，直接输出改进后的完整交付正文。"
        : "请根据上述自我反思发现的问题逐项修改草稿，消除错误与遗漏，直接输出改进后的完整版本。";
      const optRes = await callSingleTurnCompletion(target, {
        useEvaluatorModel: false,
        systemPrompt: optSystemPrompt,
        userPrompt: [
          `[原始任务]\n${taskPrompt}`,
          `[当前候选稿]\n${currentDraft}`,
          `[评估器反馈 (${parsedEval.score} 分)]\n问题清单：\n${parsedEval.issues.map((x) => `- ${x}`).join("\n")}\n修改建议：${parsedEval.guidance || "逐条修正上述问题并补齐细节"}`,
        ].join("\n\n"),
      });
      if (optRes.text) {
        currentDraft = optRes.text;
        bestDraft = optRes.text;
        roundRec.revisionSummary = summarizeStagePreview(optRes.text);
      }
      sympyFailed = false;
    } else {
      trace.status = "capped";
      trace.unresolvedNote =
        parsedEval.issues.length > 0
          ? `已达最大迭代上限 (${maxIterations} 轮)，保留最高分版本 (${bestScore} 分)；仍存提示：${parsedEval.issues.join("；")}`
          : `已达最大迭代上限 (${maxIterations} 轮)，保留最佳版本 (${bestScore} 分)。`;
    }

    trace.rounds.push(roundRec);
    onUpdate({ ...trace, rounds: trace.rounds.map((r) => ({ ...r })) });
  }

  return {
    output: JSON.stringify(
      {
        ok: true,
        mode,
        status: trace.status,
        bestScore,
        unresolvedNote: trace.unresolvedNote,
        rounds: trace.rounds,
        finalDraft: bestDraft,
      },
      null,
      2,
    ),
    trace,
  };
}
