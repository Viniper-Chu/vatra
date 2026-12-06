import { randomUUID } from "node:crypto";
import { collectAncestorChain, resolveBranchView } from "../../shared/branch-tree";
import type { ChatMessage, ConnectionConfig, SessionSummary, WorkbenchArtifact, WorkflowMode } from "../../shared/protocol";
import type { VatraDatabase } from "../db";
import type { SecretStore } from "../keychain";
import { probeConnectionStatus } from "../local-qwen-probe";
import { extractReferencedFiles } from "../workspace-tools";
import { INTERRUPTED_CONTINUE_PROMPT, type ActiveRun } from "./runtime-helpers";

export interface SessionBranchHost {
  db: VatraDatabase;
  secrets: SecretStore;
  activeRuns: Map<string, ActiveRun>;
  isDisposed(): boolean;
  runningSessionIds(): ReadonlySet<string>;
  resolveSessionExecutionTarget(sessionId: string): Promise<{
    session: SessionSummary;
    connection: ConnectionConfig;
    apiKey?: string;
    plannerConnection: ConnectionConfig;
    plannerApiKey?: string;
    executorConnection: ConnectionConfig;
    executorApiKey?: string;
  }>;
  launchAssistantStream(args: {
    session: SessionSummary;
    connection: ConnectionConfig;
    apiKey?: string;
    plannerConnection: ConnectionConfig;
    plannerApiKey?: string;
    executorConnection: ConnectionConfig;
    executorApiKey?: string;
    assistantMessage: ChatMessage;
    userMessageForStartEvent: ChatMessage | null;
    historyForProvider: ChatMessage[];
    shouldAutoRenameFrom?: string;
    workflowMode?: WorkflowMode;
    approvedPlanArtifact?: WorkbenchArtifact;
  }): { runId: string; sessionId: string; assistantMessageId: string };
}

export async function runRegenerate(
host: SessionBranchHost,

  sessionId: string,
  assistantMessageId: string,
): Promise<{ runId: string; sessionId: string; assistantMessageId: string }> {
  if (host.activeRuns.has(sessionId)) {
    throw new Error("当前会话正在生成中，请先停止后再重新生成。");
  }

  const {
    session,
    connection,
    apiKey,
    plannerConnection,
    plannerApiKey,
    executorConnection,
    executorApiKey,
  } = await host.resolveSessionExecutionTarget(sessionId);
  const allMessages = host.db.listMessages(sessionId);
  const targetAssistant = allMessages.find((m) => m.id === assistantMessageId && m.role === "assistant");
  if (!targetAssistant || !targetAssistant.parentId) {
    throw new Error("找不到对应轮次的用户提问，无法重新生成。");
  }

  const parentUser = allMessages.find((m) => m.id === targetAssistant.parentId && m.role === "user");
  if (!parentUser) {
    throw new Error("找不到对应提问消息。");
  }

  const historyForProvider = collectAncestorChain(allMessages, parentUser.id);
  const now = Date.now();
  const newAssistant: ChatMessage = {
    id: `msg_${randomUUID()}`,
    sessionId,
    parentId: parentUser.id,
    role: "assistant",
    content: "",
    reasoningRaw: "",
    thinkingSegments: [],
    toolCalls: [],
    planHandoffs: [],
    agentSteps: [],
    connectionId: connection.id,
    modelId: session.dualModelEnabled ? session.executorModelId : session.modelId,
    reasoningEffort: session.dualModelEnabled ? session.executorReasoningEffort : session.reasoningEffort,
    status: "streaming",
    steered: false,
    createdAt: now,
    updatedAt: now,
  };
  host.db.insertMessage(newAssistant);

  return host.launchAssistantStream({
    session,
    connection,
    apiKey,
    plannerConnection,
    plannerApiKey,
    executorConnection,
    executorApiKey,
    assistantMessage: newAssistant,
    userMessageForStartEvent: null,
    historyForProvider,
  });
}

export async function runEditAndResend(
host: SessionBranchHost,

  sessionId: string,
  userMessageId: string,
  rawContent: string,
): Promise<{ runId: string; sessionId: string; assistantMessageId: string }> {
  if (host.activeRuns.has(sessionId)) {
    throw new Error("当前会话正在生成中，请先停止后再编辑重发。");
  }
  const content = rawContent.trim();
  if (!content) {
    throw new Error("修改后的问题内容不能为空。");
  }

  const {
    session,
    connection,
    apiKey,
    plannerConnection,
    plannerApiKey,
    executorConnection,
    executorApiKey,
  } = await host.resolveSessionExecutionTarget(sessionId);
  const allMessages = host.db.listMessages(sessionId);
  const originalUser = allMessages.find((m) => m.id === userMessageId && m.role === "user");
  if (!originalUser) {
    throw new Error("找不到要编辑的用户消息。");
  }

  const ancestors = originalUser.parentId
    ? collectAncestorChain(allMessages, originalUser.parentId)
    : [];

  const { referencedFiles, contextBlock } = extractReferencedFiles(session.effectiveWorkspaceDir, content);

  const now = Date.now();
  const newUser: ChatMessage = {
    id: `msg_${randomUUID()}`,
    sessionId,
    parentId: originalUser.parentId,
    role: "user",
    content,
    ...(originalUser.quotedText ? { quotedText: originalUser.quotedText } : {}),
    referencedFiles,
    ...(contextBlock ? { referencedContextBlock: contextBlock } : {}),
    thinkingSegments: [],
    toolCalls: [],
    status: "completed",
    createdAt: now,
    updatedAt: now,
  };

  const newAssistant: ChatMessage = {
    id: `msg_${randomUUID()}`,
    sessionId,
    parentId: newUser.id,
    role: "assistant",
    content: "",
    reasoningRaw: "",
    thinkingSegments: [],
    toolCalls: [],
    planHandoffs: [],
    agentSteps: [],
    connectionId: connection.id,
    modelId: session.dualModelEnabled ? session.executorModelId : session.modelId,
    reasoningEffort: session.dualModelEnabled ? session.executorReasoningEffort : session.reasoningEffort,
    status: "streaming",
    steered: false,
    createdAt: now + 1,
    updatedAt: now + 1,
  };

  host.db.insertMessage(newUser);
  host.db.insertMessage(newAssistant);

  return host.launchAssistantStream({
    session,
    connection,
    apiKey,
    plannerConnection,
    plannerApiKey,
    executorConnection,
    executorApiKey,
    assistantMessage: newAssistant,
    userMessageForStartEvent: newUser,
    historyForProvider: [...ancestors, newUser],
  });
}

export async function runResumeInterrupted(
host: SessionBranchHost,

  sessionId: string,
  assistantMessageId?: string,
): Promise<{ runId: string; sessionId: string; assistantMessageId: string }> {
  if (host.activeRuns.has(sessionId)) {
    throw new Error("当前会话已在运行中。");
  }

  const {
    session,
    connection,
    apiKey,
    plannerConnection,
    plannerApiKey,
    executorConnection,
    executorApiKey,
  } = await host.resolveSessionExecutionTarget(sessionId);
  const allMessages = host.db.listMessages(sessionId);
  const branchView = resolveBranchView(allMessages, session.activeLeafId);

  const targetAssistant =
    (assistantMessageId
      ? allMessages.find((m) => m.id === assistantMessageId && m.status === "interrupted")
      : branchView.visibleMessages
          .slice()
          .reverse()
          .find((m) => m.role === "assistant" && m.status === "interrupted")) ??
    allMessages
      .slice()
      .reverse()
      .find((m) => m.role === "assistant" && m.status === "interrupted");

  if (!targetAssistant || !targetAssistant.parentId) {
    throw new Error("当前会话没有需要继续生成的未完成任务。");
  }

  const now = Date.now();
  const sealedSegments = targetAssistant.thinkingSegments.map((seg) =>
    seg.endedAt == null
      ? {
          ...seg,
          endedAt: targetAssistant.updatedAt || now,
          durationMs: Math.max(100, seg.durationMs),
        }
      : seg,
  );

  const hasPartialContent = targetAssistant.content.trim().length > 0;
  const resumedMessage: ChatMessage = {
    ...targetAssistant,
    thinkingSegments: sealedSegments,
    toolCalls: targetAssistant.toolCalls ?? [],
    agentSteps: targetAssistant.agentSteps ?? [],
    status: "streaming",
    errorText: undefined,
    updatedAt: now,
  };
  host.db.updateMessage(resumedMessage);

  let historyForProvider: ChatMessage[];
  if (!hasPartialContent) {
    historyForProvider = collectAncestorChain(allMessages, targetAssistant.parentId);
  } else {
    const chainUpToPartial = collectAncestorChain(allMessages, targetAssistant.id);
    const syntheticPrompt: ChatMessage = {
      id: `resume_${randomUUID()}`,
      sessionId,
      parentId: targetAssistant.id,
      role: "user",
      content: INTERRUPTED_CONTINUE_PROMPT,
      thinkingSegments: [],
      toolCalls: [],
      status: "completed",
      createdAt: now,
      updatedAt: now,
    };
    historyForProvider = [...chainUpToPartial, syntheticPrompt];
  }

  return host.launchAssistantStream({
    session,
    connection,
    apiKey,
    plannerConnection,
    plannerApiKey,
    executorConnection,
    executorApiKey,
    assistantMessage: resumedMessage,
    userMessageForStartEvent: null,
    historyForProvider,
  });
}

export async function runAutoResumeInterruptedSessions(host: SessionBranchHost): Promise<void> {
  if (host.isDisposed() || host.db.interruptedOnBoot.length === 0) return;

  for (const rec of host.db.interruptedOnBoot) {
    if (host.isDisposed()) return;
    if (host.activeRuns.has(rec.sessionId)) continue;

    const detail = host.db.getSessionDetail(rec.sessionId, host.runningSessionIds());
    if (!detail) continue;
    const connIds = detail.summary.dualModelEnabled
      ? [...new Set([detail.summary.plannerConnectionId, detail.summary.executorConnectionId])]
      : [detail.summary.connectionId];
    let readyToResume = true;
    for (const cid of connIds) {
      const conn = host.db.getConnection(cid);
      if (!conn) {
        readyToResume = false;
        break;
      }
      if (conn.isLocal) {
        const status = await probeConnectionStatus(conn);
        if (host.isDisposed() || !status.online) {
          readyToResume = false;
          break;
        }
      } else if (conn.requiresApiKey) {
        const key = await host.secrets.get(conn.id);
        if (host.isDisposed() || !key) {
          readyToResume = false;
          break;
        }
      }
    }
    if (!readyToResume) continue;

    if (!host.isDisposed() && !host.activeRuns.has(rec.sessionId)) {
      await runResumeInterrupted(host, rec.sessionId, rec.assistantMessageId).catch(() => undefined);
    }
  }
}

