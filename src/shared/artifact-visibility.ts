import type { ChatMessage, WorkbenchArtifact } from "./protocol";

/** 当前正在输出的助手消息 id；没有则为 null。 */
export function streamingAssistantId(messages: ReadonlyArray<Pick<ChatMessage, "id" | "role" | "status">>): string | null {
  return messages.findLast((m) => m.role === "assistant" && m.status === "streaming")?.id ?? null;
}

/** 回答未输出完时，本轮产物先不展示；方案需要用户批准才能继续，不受此限。 */
export function isArtifactHeld(
  artifact: Pick<WorkbenchArtifact, "kind" | "messageId">,
  streamingId: string | null,
): boolean {
  return streamingId !== null && artifact.kind !== "plan" && artifact.messageId === streamingId;
}
