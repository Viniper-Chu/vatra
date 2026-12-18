import type { ChatMessage } from "./protocol";

/**
 * 上下文预算的唯一来源（前后端共用）：模型未声明窗口时的回退值、系统提示开销估算、
 * 自动压缩与微压缩触发比例。调整任何一项只改此处。
 */
export const DEFAULT_CONTEXT_WINDOW_TOKENS = 65536;
export const SYSTEM_PROMPT_OVERHEAD_TOKENS = 1200;

/** 自动压缩触发线：窗口的 75%。 */
export function compactionTriggerFor(windowTokens: number): number {
  return Math.floor(windowTokens * 0.75);
}

/** 轮前微压缩触发线：窗口的 70%。 */
export function microCompactionTriggerFor(windowTokens: number): number {
  return Math.floor(windowTokens * 0.7);
}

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
  if (msg.referencedContextBlock) {
    total += estimateTokens(msg.referencedContextBlock);
  }
  if (msg.agentSteps && msg.agentSteps.length > 0) {
    for (const step of msg.agentSteps) {
      if (step.reasoning) {
        total += estimateTokens(step.reasoning);
      }
      if (step.content) {
        total += estimateTokens(step.content);
      }
      for (const tc of step.toolCalls ?? []) {
        total += estimateTokens(tc.argsJson) + estimateTokens(tc.output) + 12;
      }
    }
  } else if (msg.reasoningRaw) {
    total += estimateTokens(msg.reasoningRaw);
  }
  return total;
}

export function measureMessageEffectiveTokens(msg: ChatMessage): number {
  const est = estimateMessageContextTokens(msg);
  const realIn = msg.role === "assistant" && msg.usage?.inputTokens ? msg.usage.inputTokens : 0;
  return Math.max(est, realIn);
}
