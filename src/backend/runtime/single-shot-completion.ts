import { randomUUID } from "node:crypto";
import type { ReasoningEffort } from "../../shared/model-presets";
import type { AgentPhase, ChatMessage, ConnectionConfig } from "../../shared/protocol";
import type { VatraDatabase } from "../db";
import type { ResolvedLocalPolicy } from "../local-qwen-probe";
import { getProtocolAdapter } from "../providers";
import { estimateTokens } from "./token-estimator";

/**
 * 「单条提示 → 无工具单步补全」的唯一实现（上下文压缩、多智能体交叉审查、提示词链 / 评估优化环共用）。
 * 封装：合成用户消息、驱动厂商流、累积正文/思考/用量、中途中断即抛 AbortError。
 */
export interface SingleShotRequest {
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

export interface SingleShotResult {
  text: string;
  reasoning: string;
  /** 厂商回报的用量；未回报的项为 0（记账时由 recordSingleShotUsage 估算补齐）。 */
  usage: { inputTokens: number; outputTokens: number; reasoningTokens: number; cacheReadTokens: number };
}

export async function runSingleShotCompletion(req: SingleShotRequest): Promise<SingleShotResult> {
  const now = Date.now();
  const message: ChatMessage = {
    id: `${req.idPrefix}_${randomUUID().slice(0, 8)}`,
    sessionId: req.sessionId,
    parentId: null,
    role: "user",
    content: req.userPrompt,
    thinkingSegments: [],
    toolCalls: [],
    status: "completed",
    createdAt: now,
    updatedAt: now,
  };
  const result: SingleShotResult = {
    text: "",
    reasoning: "",
    usage: { inputTokens: 0, outputTokens: 0, reasoningTokens: 0, cacheReadTokens: 0 },
  };
  for await (const ev of getProtocolAdapter(req.connection.protocol).stream({
    connection: req.connection,
    apiKey: req.apiKey,
    modelId: req.modelId,
    reasoningEffort: req.reasoningEffort,
    messages: [message],
    extraSystemPrompt: req.systemPrompt,
    localPolicy: req.localPolicy,
    signal: req.signal,
  })) {
    if (req.signal.aborted) {
      throw new DOMException("Aborted", "AbortError");
    }
    if (ev.type === "text-delta") result.text += ev.text;
    else if (ev.type === "reasoning-delta") result.reasoning += ev.text;
    else if (ev.type === "usage") {
      const u = result.usage;
      u.inputTokens = ev.usage.inputTokens || u.inputTokens;
      u.outputTokens = ev.usage.outputTokens || u.outputTokens;
      u.reasoningTokens = ev.usage.reasoningTokens || u.reasoningTokens;
      u.cacheReadTokens = ev.usage.cacheReadTokens || u.cacheReadTokens;
    }
  }
  return result;
}

/** 将单步补全计入用量账本；厂商未回报输出/思考用量时按文本估算。 */
export function recordSingleShotUsage(
  db: VatraDatabase,
  owner: { sessionId: string; messageId: string; connection: ConnectionConfig; modelId: string; phase: AgentPhase },
  result: SingleShotResult,
): void {
  db.recordUsageEvent({
    id: `ue_${randomUUID()}`,
    sessionId: owner.sessionId,
    messageId: owner.messageId,
    connectionId: owner.connection.id,
    connectionName: owner.connection.name,
    modelId: owner.modelId,
    phase: owner.phase,
    inputTokens: result.usage.inputTokens,
    outputTokens: result.usage.outputTokens || estimateTokens(result.text),
    reasoningTokens: result.usage.reasoningTokens || estimateTokens(result.reasoning),
    cacheReadTokens: result.usage.cacheReadTokens,
    promptMs: null,
    tokensPerSecond: null,
  });
}
