import { randomUUID } from "node:crypto";
import { createChatMessage } from "../../shared/chat-message";
import type { ReasoningEffort } from "../../shared/model-presets";
import type {
  AgentPhase,
  AgentToolName,
  ConnectionConfig,
  ProviderReplayState,
  TurnUsage,
} from "../../shared/protocol";
import type { VatraDatabase } from "../db";
import type { ResolvedLocalPolicy } from "../local-qwen-probe";
import { getProtocolAdapter } from "../providers";
import type { ProviderStreamOptions } from "../providers/types";
import { estimateTokens } from "../../shared/token-estimator";

/**
 * 后台模型调用（不直接向界面推流）的唯一实现：
 * - `collectModelStep`：驱动一次厂商流并收齐正文 / 思考 / 工具调用 / 回放签名 / 用量；
 * - `runSingleShotCompletion`：无工具单条提示补全（上下文压缩、交叉审查、提示词链 / 评估优化环）；
 * - `UsageTally` + `recordUsage`：多步累计用量（厂商未回报时按文本估算）并写入用量账本。
 * 子智能体与盲算复核的多步工具循环在其上编排；主对话 `turn-runner` 需逐事件推流，保持独立。
 */
export interface CollectedModelStep {
  text: string;
  reasoning: string;
  calls: Array<{ id: string; name: AgentToolName; argsJson: string }>;
  replay?: ProviderReplayState;
  usage?: TurnUsage;
}

export async function collectModelStep(
  options: ProviderStreamOptions,
  hooks: { onReasoning?: (text: string) => void; onText?: (text: string) => void } = {},
): Promise<CollectedModelStep> {
  const step: CollectedModelStep = { text: "", reasoning: "", calls: [] };
  for await (const ev of getProtocolAdapter(options.connection.protocol).stream(options)) {
    if (options.signal.aborted) {
      throw new DOMException("Aborted", "AbortError");
    }
    if (ev.type === "reasoning-delta") {
      step.reasoning += ev.text;
      hooks.onReasoning?.(ev.text);
    } else if (ev.type === "text-delta") {
      step.text += ev.text;
      hooks.onText?.(ev.text);
    } else if (ev.type === "tool-call") {
      step.calls.push({ id: ev.id, name: ev.name, argsJson: ev.argsJson });
    } else if (ev.type === "replay-state") {
      step.replay = ev.state;
    } else if (ev.type === "usage") {
      step.usage = ev.usage;
    }
  }
  return step;
}

/** 多步调用的用量累计：输入/缓存取最近一次回报（上下文逐步增长），输出/思考逐步累加，缺失时按文本估算。 */
export class UsageTally {
  inputTokens = 0;
  outputTokens = 0;
  reasoningTokens = 0;
  cacheReadTokens = 0;

  addStep(step: Pick<CollectedModelStep, "text" | "reasoning" | "usage">): void {
    if (!step.usage && !step.text && !step.reasoning) return;
    const estReason = step.usage?.reasoningTokens || estimateTokens(step.reasoning);
    this.inputTokens = step.usage?.inputTokens || this.inputTokens;
    this.outputTokens += step.usage?.outputTokens || estimateTokens(step.text) + estReason;
    this.reasoningTokens += estReason;
    this.cacheReadTokens = step.usage?.cacheReadTokens || this.cacheReadTokens;
  }

  get isEmpty(): boolean {
    return !this.inputTokens && !this.outputTokens && !this.reasoningTokens;
  }
}

export function recordUsage(
  db: VatraDatabase,
  owner: { sessionId: string; messageId: string; connection: ConnectionConfig; modelId: string; phase: AgentPhase },
  tally: UsageTally,
): void {
  db.recordUsageEvent({
    id: `ue_${randomUUID()}`,
    sessionId: owner.sessionId,
    messageId: owner.messageId,
    connectionId: owner.connection.id,
    connectionName: owner.connection.name,
    modelId: owner.modelId,
    phase: owner.phase,
    inputTokens: tally.inputTokens,
    outputTokens: tally.outputTokens,
    reasoningTokens: tally.reasoningTokens,
    cacheReadTokens: tally.cacheReadTokens,
    promptMs: null,
    tokensPerSecond: null,
  });
}

interface SingleShotRequest {
  connection: ConnectionConfig;
  apiKey?: string;
  modelId: string;
  reasoningEffort: ReasoningEffort;
  sessionId: string;
  /** 合成请求消息 id 前缀，便于在日志中区分来源。 */
  idPrefix: string;
  userPrompt: string;
  systemPrompt: string;
  localPolicy?: ResolvedLocalPolicy;
  signal: AbortSignal;
}

export async function runSingleShotCompletion(req: SingleShotRequest): Promise<CollectedModelStep> {
  const message = createChatMessage({
    id: `${req.idPrefix}_${randomUUID().slice(0, 8)}`,
    sessionId: req.sessionId,
    parentId: null,
    role: "user",
    content: req.userPrompt,
    status: "completed",
  });
  return collectModelStep({
    connection: req.connection,
    apiKey: req.apiKey,
    modelId: req.modelId,
    reasoningEffort: req.reasoningEffort,
    messages: [message],
    extraSystemPrompt: req.systemPrompt,
    localPolicy: req.localPolicy,
    signal: req.signal,
  });
}

/** 单步补全计入用量账本（即使无任何用量也记一条，保持调用次数统计）。 */
export function recordSingleShotUsage(
  db: VatraDatabase,
  owner: { sessionId: string; messageId: string; connection: ConnectionConfig; modelId: string; phase: AgentPhase },
  step: CollectedModelStep,
): void {
  const tally = new UsageTally();
  tally.addStep(step);
  recordUsage(db, owner, tally);
}
