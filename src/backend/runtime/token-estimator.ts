import type { ChatMessage } from "../../shared/protocol";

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
