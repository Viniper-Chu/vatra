import { randomUUID } from "node:crypto";
import type { ReasoningEffort } from "../../shared/model-presets";
import type {
  AgentPhase,
  ChatMessage,
  ConnectionConfig,
  MultiAgentCollaborationTrace,
  SubagentRoleId,
  SubagentRunRecord,
} from "../../shared/protocol";
import type { VatraDatabase } from "../db";
import { resolveLocalPolicy } from "../local-qwen-probe";
import { getProtocolAdapter } from "../providers";
import { estimateTokens } from "./token-estimator";

export const ROLE_META: Record<SubagentRoleId, { label: string; guidance: string; alwaysReadOnly: boolean }> = {
  planner: {
    label: "规划员",
    guidance:
      "你担任架构与任务规划子智能体（Planner）。请只读勘察任务上下文与工作区结构，输出清晰的子任务边界、依赖关系、风险检查点与可验证验收标准，禁止直接改写文件。",
    alwaysReadOnly: true,
  },
  researcher: {
    label: "调研员",
    guidance:
      "你担任只读调研子智能体（Researcher）。请检索工作区代码、文档、本地题库或网络资料，给出带精确路径或出处依据的简明发现摘要，禁止尝试修改文件。",
    alwaysReadOnly: true,
  },
  math_verifier: {
    label: "数学验算员",
    guidance:
      "你担任数学符号验算子智能体（Math Verifier）。请优先调用 math_sympy_solve 对导数、极值、方程根、不等式或立体几何坐标作精确符号/数值验证，结论清晰严谨。",
    alwaysReadOnly: true,
  },
  coder: {
    label: "执行编写员",
    guidance:
      "你担任实现编写子智能体（Coder）。可在授权范围内创建或修改目标文件、编写文档与脚本，并主动运行轻量检查验证结果。",
    alwaysReadOnly: false,
  },
  reviewer: {
    label: "审校员",
    guidance:
      "你担任质量审校子智能体（Reviewer）。请只读检查代码逻辑、边界条件或数学排版规范（可用 math_doc_manage lint_typography），给出可验证的审校结论，不直接改写文件。",
    alwaysReadOnly: true,
  },
};

export function normalizeRole(raw: unknown): SubagentRoleId {
  if (
    raw === "planner" ||
    raw === "math_verifier" ||
    raw === "coder" ||
    raw === "reviewer"
  ) {
    return raw;
  }
  return "researcher";
}

export function summarizeArgsSnippet(name: string, args: Record<string, unknown>): string {
  const hint =
    args.path ??
    args.filePath ??
    args.pattern ??
    args.expression ??
    args.query ??
    args.command ??
    args.action ??
    "";
  return hint ? `${name}(${String(hint).slice(0, 36)})` : name;
}

export function buildCollaborationTrace(opts: {
  mode: MultiAgentCollaborationTrace["mode"];
  concurrency: number;
  waves: number;
  records: SubagentRunRecord[];
  crossReviewSummary?: string;
}): MultiAgentCollaborationTrace {
  const sharedBlackboard = opts.records
    .filter((r) => r.status === "completed" && r.outputSummary.trim())
    .map((r) => ({
      role: r.role,
      roleLabel: r.roleLabel,
      title: r.title,
      summary: r.outputSummary.replace(/\s+/gu, " ").trim().slice(0, 260),
    }));

  const failedItems = opts.records.filter((r) => r.status === "error" || r.status === "stopped");
  const partialFailureNote =
    failedItems.length > 0
      ? `共 ${failedItems.length} 个子分支未完成（已保留其余分支有效成果）：${failedItems
          .map((f) => `${f.roleLabel}「${f.title}」(${f.status})`)
          .join("、")}`
      : undefined;

  return {
    mode: opts.mode,
    concurrency: opts.concurrency,
    waves: opts.waves,
    sharedBlackboard,
    ...(opts.crossReviewSummary ? { crossReviewSummary: opts.crossReviewSummary } : {}),
    ...(partialFailureNote ? { partialFailureNote } : {}),
  };
}

export async function runMultiAgentCrossReview(opts: {
  db: VatraDatabase;
  sessionId: string;
  assistantMessageId: string;
  parentPhase: AgentPhase;
  connection: ConnectionConfig;
  apiKey?: string;
  modelId: string;
  reasoningEffort?: ReasoningEffort;
  records: SubagentRunRecord[];
  signal: AbortSignal;
}): Promise<string | undefined> {
  const completed = opts.records.filter((r) => r.status === "completed" && r.outputSummary.trim());
  if (completed.length < 2) return undefined;

  const adapter = getProtocolAdapter(opts.connection.protocol);
  const localPolicy = resolveLocalPolicy(opts.connection);
  const boardText = completed
    .map((r, i) => `${i + 1}. [${r.roleLabel}] ${r.title}\n${r.outputSummary}`)
    .join("\n\n");

  const msg: ChatMessage = {
    id: `cross_rev_${randomUUID().slice(0, 8)}`,
    sessionId: opts.sessionId,
    parentId: null,
    role: "user",
    content: `以下是多智能体协作在共享上下文中的各自交付，请执行「集成与交叉审查」：\n1) 检查各角色结论是否存在矛盾、边界遗漏或重复冗余；\n2) 提炼最终可信综合要点与待注意风险。\n\n${boardText}`,
    thinkingSegments: [],
    toolCalls: [],
    status: "completed",
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };

  let reviewText = "";
  let reviewReason = "";
  let usageIn = 0;
  let usageOut = 0;
  let usageReason = 0;

  for await (const ev of adapter.stream({
    connection: opts.connection,
    apiKey: opts.apiKey,
    modelId: opts.modelId,
    reasoningEffort: opts.reasoningEffort ?? "low",
    messages: [msg],
    extraSystemPrompt:
      "你担任多智能体团队的交叉审查员（Cross-Reviewer）。请简明精准地比对各专职智能体产出的一致性与缺失项。",
    localPolicy,
    signal: opts.signal,
  })) {
    if (opts.signal.aborted) {
      throw new DOMException("Aborted", "AbortError");
    }
    if (ev.type === "text-delta") reviewText += ev.text;
    else if (ev.type === "reasoning-delta") reviewReason += ev.text;
    else if (ev.type === "usage") {
      usageIn = ev.usage.inputTokens || usageIn;
      usageOut = ev.usage.outputTokens || usageOut;
      usageReason = ev.usage.reasoningTokens || usageReason;
    }
  }

  opts.db.recordUsageEvent({
    id: `ue_${randomUUID()}`,
    sessionId: opts.sessionId,
    messageId: opts.assistantMessageId,
    connectionId: opts.connection.id,
    connectionName: opts.connection.name,
    modelId: opts.modelId,
    phase: opts.parentPhase,
    inputTokens: usageIn,
    outputTokens: usageOut || estimateTokens(reviewText),
    reasoningTokens: usageReason || estimateTokens(reviewReason),
    cacheReadTokens: 0,
    promptMs: null,
    tokensPerSecond: null,
  });

  return reviewText.trim() || undefined;
}
