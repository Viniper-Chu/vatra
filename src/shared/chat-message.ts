import type { ChatMessage } from "./protocol";

type ChatMessageCore = Pick<ChatMessage, "id" | "sessionId" | "parentId" | "role" | "content" | "status">;

/**
 * ChatMessage 的唯一构造入口：补齐空的思考分段 / 工具调用与当前时间戳，其余字段由调用方给出。
 * 给 ChatMessage 新增必填字段时只需在此补默认值。
 */
export function createChatMessage(fields: ChatMessageCore & Partial<ChatMessage>): ChatMessage {
  const now = Date.now();
  return { thinkingSegments: [], toolCalls: [], createdAt: now, updatedAt: now, ...fields };
}
