import type { ChatMessage, WorkbenchArtifact, WorkbenchTab } from "./protocol";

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

/** 产物在工作台中归属的页签（唯一映射）。 */
export function workbenchTabForArtifact(artifact: Pick<WorkbenchArtifact, "kind">): WorkbenchTab {
  if (artifact.kind === "plan") return "plan";
  return artifact.kind === "math-canvas" ? "canvas" : "preview";
}

/** 新产物到达时是否自动展开：待批方案与需要查看的成品展开，其余不打扰。 */
export function shouldAutoOpenArtifact(artifact: Pick<WorkbenchArtifact, "kind" | "meta">): boolean {
  if (artifact.kind === "plan") return artifact.meta?.approvalStatus === "awaiting_approval";
  return ["math-canvas", "doc-bundle", "ocr-repair", "svg"].includes(artifact.kind);
}
