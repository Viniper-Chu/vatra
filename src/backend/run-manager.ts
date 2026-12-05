import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { collectAncestorChain, resolveBranchView } from "../shared/branch-tree";
import type {
  AgentPhase,
  AgentStepRecord,
  AgentToolName,
  ApprovalDecision,
  ChatMessage,
  ChatStreamEvent,
  ConnectionConfig,
  PendingToolApproval,
  PlanHandoffRecord,
  QueuedMessage,
  ThinkingSegment,
  ToolCallRecord,
  TurnUsage,
  WorkspaceToolName,
} from "../shared/protocol";
import { TurnCheckpointCollector } from "./checkpoint-store";
import type { VatreDatabase } from "./db";
import type { SecretStore } from "./keychain";
import { probeConnectionStatus, resolveLocalPolicy, type ResolvedLocalPolicy } from "./local-qwen-probe";
import { getProtocolAdapter } from "./providers";
import type { ToolSchemaDef } from "./providers/types";
import {
  describeToolCall,
  ENTER_PLAN_MODE_TOOL_DEF,
  executeWorkspaceTool,
  EXIT_PLAN_MODE_TOOL_DEF,
  extractReferencedFiles,
  isHardBlockedDestructiveCommand,
  loadWorkspaceInstructions,
  needsUserApproval,
  READ_ONLY_WORKSPACE_TOOL_DEFS,
  WORKSPACE_TOOL_DEFS,
} from "./workspace-tools";

function resolveModelLabel(connection: ConnectionConfig, modelId: string): string {
  return connection.models.find((m) => m.id === modelId)?.label ?? modelId;
}

function safeParseToolJson(raw: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(raw || "{}");
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

const WORKSPACE_TOOL_NAMES = new Set<string>([
  "list_files",
  "search_text",
  "read_file",
  "write_file",
  "edit_file",
  "run_command",
]);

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

export function deriveAutoTitle(text: string): string {
  const firstLine = text.replace(/\s+/gu, " ").trim();
  if (!firstLine) return "新对话";
  return firstLine.length > 24 ? `${firstLine.slice(0, 24)}…` : firstLine;
}

interface ActiveRun {
  runId: string;
  sessionId: string;
  assistantMessageId: string;
  controller: AbortController;
  steerRequested: boolean;
  donePromise: Promise<void>;
}

interface PendingApprovalEntry {
  approval: PendingToolApproval;
  resolve: (decision: ApprovalDecision) => void;
}

const INTERRUPTED_CONTINUE_PROMPT =
  "上一条回答在生成中途中断，请紧接上文末尾直接续写剩余部分，不要重复已经输出的内容。";

const MAX_AGENT_STEPS = 12;
const MAX_PLAN_STEPS = 6;

export class RunManager {
  private readonly activeRuns = new Map<string, ActiveRun>();
  private readonly listeners = new Map<string, Set<(event: ChatStreamEvent) => void>>();
  private readonly pendingApprovals = new Map<string, PendingApprovalEntry>();
  private readonly sessionApprovedCategories = new Map<string, Set<string>>();
  private disposed = false;

  constructor(
    private readonly db: VatreDatabase,
    private readonly secrets: SecretStore,
  ) {}

  runningSessionIds(): ReadonlySet<string> {
    return new Set(this.activeRuns.keys());
  }

  isRunning(sessionId: string): boolean {
    return this.activeRuns.has(sessionId);
  }

  getPendingApproval(sessionId: string): PendingToolApproval | null {
    return this.pendingApprovals.get(sessionId)?.approval ?? null;
  }

  respondApproval(sessionId: string, approvalId: string, decision: ApprovalDecision): void {
    const entry = this.pendingApprovals.get(sessionId);
    if (!entry || entry.approval.id !== approvalId) {
      throw new Error("未找到对应的审批请求，可能已超时或被停止。");
    }
    this.pendingApprovals.delete(sessionId);
    entry.resolve(decision);
  }

  dispose(): void {
    this.disposed = true;
    for (const [sid, pending] of this.pendingApprovals.entries()) {
      this.pendingApprovals.delete(sid);
      pending.resolve("deny");
    }
    for (const active of this.activeRuns.values()) {
      active.steerRequested = false;
      active.controller.abort();
    }
  }

  subscribe(sessionId: string, listener: (event: ChatStreamEvent) => void): () => void {
    let bucket = this.listeners.get(sessionId);
    if (!bucket) {
      bucket = new Set();
      this.listeners.set(sessionId, bucket);
    }
    bucket.add(listener);

    const activeList =
      sessionId === "*"
        ? [...this.activeRuns.values()]
        : this.activeRuns.has(sessionId)
          ? [this.activeRuns.get(sessionId)!]
          : [];

    for (const active of activeList) {
      const msgs = this.db.listMessages(active.sessionId);
      const assistant = msgs.find((m) => m.id === active.assistantMessageId);
      const user = assistant?.parentId
        ? msgs.find((m) => m.id === assistant.parentId) ?? null
        : msgs.filter((m) => m.role === "user").at(-1) ?? null;
      const summary = this.db.getSessionSummary(active.sessionId, this.runningSessionIds());
      if (assistant) {
        try {
          listener({
            type: "run.started",
            sessionId: active.sessionId,
            runId: active.runId,
            userMessage: user,
            assistantMessage: assistant,
            activeLeafId: summary?.activeLeafId ?? assistant.id,
          });
        } catch {
          // 忽略回调异常
        }
      }
      const pending = this.pendingApprovals.get(active.sessionId)?.approval;
      if (pending) {
        try {
          listener({
            type: "tool.approval.requested",
            sessionId: active.sessionId,
            messageId: pending.messageId,
            approval: pending,
          });
        } catch {
          // 忽略回调异常
        }
      }
    }

    return () => {
      bucket?.delete(listener);
      if (bucket && bucket.size === 0) {
        this.listeners.delete(sessionId);
      }
    };
  }

  private emit(event: ChatStreamEvent): void {
    const targets = [this.listeners.get(event.sessionId), this.listeners.get("*")];
    for (const bucket of targets) {
      if (!bucket) continue;
      for (const cb of bucket) {
        try {
          cb(event);
        } catch {
          // 忽略单个监听回调异常
        }
      }
    }
  }

  private async resolveConnectionWithKey(connectionId: string, roleLabel: string): Promise<{
    connection: ConnectionConfig;
    apiKey?: string;
  }> {
    const connection = this.db.getConnection(connectionId);
    if (!connection) {
      throw new Error(`${roleLabel}关联的模型连接不存在，请在设置中重新选择。`);
    }
    const apiKey = connection.requiresApiKey ? await this.secrets.get(connection.id) : undefined;
    if (connection.requiresApiKey && !apiKey) {
      throw new Error(`「${connection.name}」（${roleLabel}）尚未配置 API Key，请先在设置中填写。`);
    }
    return { connection, apiKey };
  }

  private async resolveSessionExecutionTarget(sessionId: string) {
    const session = this.db.getSessionSummary(sessionId, this.runningSessionIds());
    if (!session) {
      throw new Error("找不到指定会话。");
    }
    if (session.dualModelEnabled) {
      const planner = await this.resolveConnectionWithKey(session.plannerConnectionId, "规划模型");
      const executor = await this.resolveConnectionWithKey(session.executorConnectionId, "执行模型");
      return {
        session,
        connection: executor.connection,
        apiKey: executor.apiKey,
        plannerConnection: planner.connection,
        plannerApiKey: planner.apiKey,
        executorConnection: executor.connection,
        executorApiKey: executor.apiKey,
      };
    }
    const single = await this.resolveConnectionWithKey(session.connectionId, "当前会话");
    return {
      session,
      connection: single.connection,
      apiKey: single.apiKey,
      plannerConnection: single.connection,
      plannerApiKey: single.apiKey,
      executorConnection: single.connection,
      executorApiKey: single.apiKey,
    };
  }

  private launchAssistantStream(args: {
    session: NonNullable<ReturnType<VatreDatabase["getSessionSummary"]>>;
    connection: ConnectionConfig;
    apiKey?: string;
    plannerConnection?: ConnectionConfig;
    plannerApiKey?: string;
    executorConnection?: ConnectionConfig;
    executorApiKey?: string;
    assistantMessage: ChatMessage;
    userMessageForStartEvent: ChatMessage | null;
    historyForProvider: ChatMessage[];
    shouldAutoRenameFrom?: string;
  }): { runId: string; sessionId: string; assistantMessageId: string } {
    const {
      session,
      connection,
      apiKey,
      plannerConnection,
      plannerApiKey,
      executorConnection,
      executorApiKey,
      assistantMessage,
      userMessageForStartEvent,
      historyForProvider,
      shouldAutoRenameFrom,
    } = args;

    const sessionId = session.id;
    const runId = `run_${randomUUID()}`;
    const controller = new AbortController();

    this.db.setActiveLeaf(sessionId, assistantMessage.id);

    if (shouldAutoRenameFrom && session.title === "新对话") {
      const nextTitle = deriveAutoTitle(shouldAutoRenameFrom);
      this.db.renameSession(sessionId, nextTitle, this.runningSessionIds());
      this.emit({ type: "session.renamed", sessionId, title: nextTitle });
    }

    let resolveDone!: () => void;
    const donePromise = new Promise<void>((resolve) => {
      resolveDone = resolve;
    });

    const activeRun: ActiveRun = {
      runId,
      sessionId,
      assistantMessageId: assistantMessage.id,
      controller,
      steerRequested: false,
      donePromise,
    };
    this.activeRuns.set(sessionId, activeRun);

    this.emit({
      type: "run.started",
      sessionId,
      runId,
      userMessage: userMessageForStartEvent,
      assistantMessage,
      activeLeafId: assistantMessage.id,
    });

    const localPolicy = resolveLocalPolicy(connection);
    const plannerConn = plannerConnection ?? connection;
    const executorConn = executorConnection ?? connection;
    const plannerLocalPolicy = resolveLocalPolicy(plannerConn);
    const executorLocalPolicy = resolveLocalPolicy(executorConn);

    void this.executeRun({
      activeRun,
      session,
      assistantMessage,
      historyForProvider,
      connection,
      apiKey,
      modelId: session.dualModelEnabled ? session.executorModelId : session.modelId,
      reasoningEffort: session.dualModelEnabled ? session.executorReasoningEffort : session.reasoningEffort,
      localPolicy,
      plannerConnection: plannerConn,
      plannerApiKey: plannerApiKey ?? apiKey,
      plannerLocalPolicy,
      executorConnection: executorConn,
      executorApiKey: executorApiKey ?? apiKey,
      executorLocalPolicy,
      resolveDone,
    });

    return {
      runId,
      sessionId,
      assistantMessageId: assistantMessage.id,
    };
  }

  async startRun(
    sessionId: string,
    rawContent: string,
    opts?: { parentLeafId?: string | null; clearDraft?: boolean; quotedText?: string },
  ): Promise<{ runId: string; sessionId: string; assistantMessageId: string }> {
    const content = rawContent.trim();
    if (!content) {
      throw new Error("请输入消息内容后再发送。");
    }
    if (this.activeRuns.has(sessionId)) {
      throw new Error("当前对话正在生成中，可按 Enter 加入队列或按 ⌘+Enter 引导回答。");
    }

    const {
      session,
      connection,
      apiKey,
      plannerConnection,
      plannerApiKey,
      executorConnection,
      executorApiKey,
    } = await this.resolveSessionExecutionTarget(sessionId);
    const allMessages = this.db.listMessages(sessionId);
    const branchView = resolveBranchView(allMessages, session.activeLeafId);
    const parentLeafId =
      opts?.parentLeafId !== undefined ? opts.parentLeafId : branchView.effectiveLeafId;

    const historyBeforeNewUser = parentLeafId
      ? collectAncestorChain(allMessages, parentLeafId)
      : [];

    const { referencedFiles } = extractReferencedFiles(session.effectiveWorkspaceDir, content);

    const now = Date.now();
    const userMessage: ChatMessage = {
      id: `msg_${randomUUID()}`,
      sessionId,
      parentId: parentLeafId,
      role: "user",
      content,
      ...(opts?.quotedText?.trim() ? { quotedText: opts.quotedText.trim() } : {}),
      referencedFiles,
      thinkingSegments: [],
      toolCalls: [],
      status: "completed",
      createdAt: now,
      updatedAt: now,
    };

    const assistantMessage: ChatMessage = {
      id: `msg_${randomUUID()}`,
      sessionId,
      parentId: userMessage.id,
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

    this.db.insertMessage(userMessage);
    this.db.insertMessage(assistantMessage);
    if (opts?.clearDraft !== false) {
      this.db.saveDraft(sessionId, "");
    }

    return this.launchAssistantStream({
      session,
      connection,
      apiKey,
      plannerConnection,
      plannerApiKey,
      executorConnection,
      executorApiKey,
      assistantMessage,
      userMessageForStartEvent: userMessage,
      historyForProvider: [...historyBeforeNewUser, userMessage],
      shouldAutoRenameFrom: allMessages.length === 0 ? content : undefined,
    });
  }

  stopRun(sessionId: string): { stopped: boolean } {
    const active = this.activeRuns.get(sessionId);
    if (!active) return { stopped: false };
    active.steerRequested = false;
    const pending = this.pendingApprovals.get(sessionId);
    if (pending) {
      this.pendingApprovals.delete(sessionId);
      pending.resolve("deny");
    }
    active.controller.abort();
    return { stopped: true };
  }

  async enqueue(sessionId: string, rawContent: string): Promise<QueuedMessage[]> {
    const content = rawContent.trim();
    if (!content) {
      throw new Error("请输入消息内容后再加入队列。");
    }
    const session = this.db.getSessionSummary(sessionId, this.runningSessionIds());
    if (!session) {
      throw new Error("找不到指定会话。");
    }
    if (!this.activeRuns.has(sessionId)) {
      await this.startRun(sessionId, content);
      return this.db.listQueuedMessages(sessionId);
    }
    const queuedMessages = this.db.enqueueMessage(sessionId, `q_${randomUUID()}`, content);
    this.db.saveDraft(sessionId, "");
    this.emit({ type: "queue.updated", sessionId, queuedMessages });
    return queuedMessages;
  }

  updateQueue(
    sessionId: string,
    action: "remove" | "clear",
    queueItemId?: string,
  ): QueuedMessage[] {
    const queuedMessages =
      action === "clear"
        ? this.db.clearQueuedMessages(sessionId)
        : queueItemId
          ? this.db.removeQueuedMessage(sessionId, queueItemId)
          : this.db.listQueuedMessages(sessionId);
    this.emit({ type: "queue.updated", sessionId, queuedMessages });
    return queuedMessages;
  }

  async steer(
    sessionId: string,
    params: { content?: string; queueItemId?: string; quotedText?: string },
  ): Promise<{ runId: string; sessionId: string; assistantMessageId: string }> {
    let text = "";
    if (params.queueItemId) {
      const item = this.db.getQueuedMessage(sessionId, params.queueItemId);
      if (!item) {
        throw new Error("队列中未找到要引导的消息。");
      }
      text = item.content;
      const queuedMessages = this.db.removeQueuedMessage(sessionId, params.queueItemId);
      this.emit({ type: "queue.updated", sessionId, queuedMessages });
    } else {
      text = (params.content ?? "").trim();
      if (!text) {
        throw new Error("请输入引导指令后再发送。");
      }
      this.db.saveDraft(sessionId, "");
    }

    const active = this.activeRuns.get(sessionId);
    let parentLeafId: string | null | undefined;
    if (active) {
      active.steerRequested = true;
      const pending = this.pendingApprovals.get(sessionId);
      if (pending) {
        this.pendingApprovals.delete(sessionId);
        pending.resolve("deny");
      }
      active.controller.abort();
      await active.donePromise;
      parentLeafId = active.assistantMessageId;
    }

    return this.startRun(sessionId, text, {
      ...(parentLeafId !== undefined ? { parentLeafId } : {}),
      clearDraft: false,
      ...(params.quotedText ? { quotedText: params.quotedText } : {}),
    });
  }

  async regenerate(
    sessionId: string,
    assistantMessageId: string,
  ): Promise<{ runId: string; sessionId: string; assistantMessageId: string }> {
    if (this.activeRuns.has(sessionId)) {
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
    } = await this.resolveSessionExecutionTarget(sessionId);
    const allMessages = this.db.listMessages(sessionId);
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
    this.db.insertMessage(newAssistant);

    return this.launchAssistantStream({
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

  async editAndResend(
    sessionId: string,
    userMessageId: string,
    rawContent: string,
  ): Promise<{ runId: string; sessionId: string; assistantMessageId: string }> {
    if (this.activeRuns.has(sessionId)) {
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
    } = await this.resolveSessionExecutionTarget(sessionId);
    const allMessages = this.db.listMessages(sessionId);
    const originalUser = allMessages.find((m) => m.id === userMessageId && m.role === "user");
    if (!originalUser) {
      throw new Error("找不到要编辑的用户消息。");
    }

    const ancestors = originalUser.parentId
      ? collectAncestorChain(allMessages, originalUser.parentId)
      : [];

    const { referencedFiles } = extractReferencedFiles(session.effectiveWorkspaceDir, content);

    const now = Date.now();
    const newUser: ChatMessage = {
      id: `msg_${randomUUID()}`,
      sessionId,
      parentId: originalUser.parentId,
      role: "user",
      content,
      ...(originalUser.quotedText ? { quotedText: originalUser.quotedText } : {}),
      referencedFiles,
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

    this.db.insertMessage(newUser);
    this.db.insertMessage(newAssistant);

    return this.launchAssistantStream({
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

  async resumeInterrupted(
    sessionId: string,
    assistantMessageId?: string,
  ): Promise<{ runId: string; sessionId: string; assistantMessageId: string }> {
    if (this.activeRuns.has(sessionId)) {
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
    } = await this.resolveSessionExecutionTarget(sessionId);
    const allMessages = this.db.listMessages(sessionId);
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
    this.db.updateMessage(resumedMessage);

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

    return this.launchAssistantStream({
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

  async autoResumeInterruptedSessions(): Promise<void> {
    if (this.disposed || this.db.interruptedOnBoot.length === 0) return;

    for (const rec of this.db.interruptedOnBoot) {
      if (this.disposed) return;
      if (this.activeRuns.has(rec.sessionId)) continue;

      const detail = this.db.getSessionDetail(rec.sessionId, this.runningSessionIds());
      if (!detail) continue;
      const connIds = detail.summary.dualModelEnabled
        ? [...new Set([detail.summary.plannerConnectionId, detail.summary.executorConnectionId])]
        : [detail.summary.connectionId];
      let readyToResume = true;
      for (const cid of connIds) {
        const conn = this.db.getConnection(cid);
        if (!conn) {
          readyToResume = false;
          break;
        }
        if (conn.isLocal) {
          const status = await probeConnectionStatus(conn);
          if (this.disposed || !status.online) {
            readyToResume = false;
            break;
          }
        } else if (conn.requiresApiKey) {
          const key = await this.secrets.get(conn.id);
          if (this.disposed || !key) {
            readyToResume = false;
            break;
          }
        }
      }
      if (!readyToResume) continue;

      if (!this.disposed && !this.activeRuns.has(rec.sessionId)) {
        await this.resumeInterrupted(rec.sessionId, rec.assistantMessageId).catch(() => undefined);
      }
    }
  }

  private waitForUserApproval(
    sessionId: string,
    messageId: string,
    toolCall: ToolCallRecord,
    preview: string,
    signal: AbortSignal,
  ): Promise<ApprovalDecision> {
    const approval: PendingToolApproval = {
      id: `apr_${randomUUID().slice(0, 8)}`,
      sessionId,
      messageId,
      toolCallId: toolCall.id,
      toolName: toolCall.name,
      title: toolCall.title,
      target: toolCall.target,
      preview,
      riskLevel: toolCall.riskLevel === "read" ? "write" : toolCall.riskLevel,
      createdAt: Date.now(),
    };

    return new Promise<ApprovalDecision>((resolve) => {
      const cleanup = () => {
        signal.removeEventListener("abort", onAbort);
        this.pendingApprovals.delete(sessionId);
      };
      const onAbort = () => {
        cleanup();
        this.emit({
          type: "tool.approval.resolved",
          sessionId,
          messageId,
          approvalId: approval.id,
          decision: "deny",
        });
        resolve("deny");
      };

      this.pendingApprovals.set(sessionId, {
        approval,
        resolve: (decision) => {
          cleanup();
          this.emit({
            type: "tool.approval.resolved",
            sessionId,
            messageId,
            approvalId: approval.id,
            decision,
          });
          resolve(decision);
        },
      });
      signal.addEventListener("abort", onAbort, { once: true });

      this.emit({
        type: "tool.approval.requested",
        sessionId,
        messageId,
        approval,
      });
    });
  }

  private async executeWorkspaceToolCall(opts: {
    sessionId: string;
    assistantMessage: ChatMessage;
    workspaceRoot: string;
    collector?: TurnCheckpointCollector;
    call: { id: string; name: AgentToolName; argsJson: string };
    controller: AbortController;
    maybeFlush: (force?: boolean) => void;
  }): Promise<AgentStepRecord["toolCalls"][number]> {
    const { sessionId, assistantMessage, workspaceRoot, collector, call, controller, maybeFlush } = opts;
    if (!WORKSPACE_TOOL_NAMES.has(call.name)) {
      return {
        id: call.id,
        name: call.name,
        argsJson: call.argsJson,
        output: `未识别的工作区工具：${call.name}`,
        isError: true,
      };
    }

    const wsName = call.name as WorkspaceToolName;
    const meta = describeToolCall(workspaceRoot, wsName, call.argsJson);
    const record: ToolCallRecord = {
      id: call.id,
      name: wsName,
      argsJson: call.argsJson,
      title: meta.title,
      target: meta.target,
      riskLevel: meta.riskLevel,
      status: "running",
      startedAt: Date.now(),
    };
    assistantMessage.toolCalls.push(record);
    this.emit({
      type: "tool.started",
      sessionId,
      messageId: assistantMessage.id,
      toolCall: { ...record },
    });

    const cmdStr = wsName === "run_command" ? String(meta.args.command ?? "") : undefined;

    if (cmdStr && isHardBlockedDestructiveCommand(cmdStr)) {
      record.status = "denied";
      record.isError = true;
      record.output = "系统安全策略拦截：禁止执行高危系统级破坏命令。";
      record.endedAt = Date.now();
      this.emit({
        type: "tool.completed",
        sessionId,
        messageId: assistantMessage.id,
        toolCall: { ...record },
      });
      return {
        id: call.id,
        name: wsName,
        argsJson: call.argsJson,
        output: record.output,
        isError: true,
      };
    }

    const latestSession = this.db.getSessionSummary(sessionId, this.runningSessionIds());
    const permMode = latestSession?.permissionMode ?? "ask";
    const approvedCats = this.sessionApprovedCategories.get(sessionId);

    if (needsUserApproval(permMode, meta.riskLevel, cmdStr, approvedCats)) {
      record.status = "awaiting_approval";
      this.emit({
        type: "tool.started",
        sessionId,
        messageId: assistantMessage.id,
        toolCall: { ...record },
      });
      maybeFlush(true);

      const decision = await this.waitForUserApproval(
        sessionId,
        assistantMessage.id,
        record,
        meta.preview,
        controller.signal,
      );

      if (controller.signal.aborted) {
        throw new DOMException("Aborted", "AbortError");
      }

      if (decision === "deny") {
        record.status = "denied";
        record.isError = true;
        record.output = "用户拒绝执行此工作区操作。";
        record.endedAt = Date.now();
        this.emit({
          type: "tool.completed",
          sessionId,
          messageId: assistantMessage.id,
          toolCall: { ...record },
        });
        return {
          id: call.id,
          name: wsName,
          argsJson: call.argsJson,
          output: record.output,
          isError: true,
        };
      }

      if (decision === "approve_session") {
        let set = this.sessionApprovedCategories.get(sessionId);
        if (!set) {
          set = new Set<string>();
          this.sessionApprovedCategories.set(sessionId, set);
        }
        set.add(meta.riskLevel);
      }

      record.status = "running";
      this.emit({
        type: "tool.started",
        sessionId,
        messageId: assistantMessage.id,
        toolCall: { ...record },
      });
    }

    const execRes = await executeWorkspaceTool({
      workspaceRoot,
      name: wsName,
      parsedArgs: meta.args,
      collector,
      signal: controller.signal,
    });

    record.status = execRes.isError ? "error" : "completed";
    record.isError = execRes.isError;
    record.output = execRes.output;
    record.endedAt = Date.now();
    if (execRes.checkpointUpdate) {
      record.checkpointId = execRes.checkpointUpdate.checkpoint.id;
      this.emit({
        type: execRes.checkpointUpdate.isNew ? "checkpoint.created" : "checkpoint.updated",
        sessionId,
        messageId: assistantMessage.id,
        checkpoint: execRes.checkpointUpdate.checkpoint,
      });
    }

    this.emit({
      type: "tool.completed",
      sessionId,
      messageId: assistantMessage.id,
      toolCall: { ...record },
    });

    return {
      id: call.id,
      name: wsName,
      argsJson: call.argsJson,
      output: execRes.output,
      ...(execRes.isError ? { isError: true } : {}),
    };
  }

  private async executeRun(args: {
    activeRun: ActiveRun;
    session: NonNullable<ReturnType<VatreDatabase["getSessionSummary"]>>;
    assistantMessage: ChatMessage;
    historyForProvider: ChatMessage[];
    connection: ConnectionConfig;
    apiKey?: string;
    modelId: string;
    reasoningEffort: ChatMessage["reasoningEffort"];
    localPolicy?: ResolvedLocalPolicy;
    plannerConnection: ConnectionConfig;
    plannerApiKey?: string;
    plannerLocalPolicy?: ResolvedLocalPolicy;
    executorConnection: ConnectionConfig;
    executorApiKey?: string;
    executorLocalPolicy?: ResolvedLocalPolicy;
    resolveDone: () => void;
  }): Promise<void> {
    const {
      activeRun,
      session,
      assistantMessage,
      historyForProvider,
      connection,
      apiKey,
      modelId,
      reasoningEffort,
      localPolicy,
      plannerConnection,
      plannerApiKey,
      plannerLocalPolicy,
      executorConnection,
      executorApiKey,
      executorLocalPolicy,
      resolveDone,
    } = args;
    const { sessionId, controller } = activeRun;

    let activeModelErrorConn = connection;
    let currentSegment: ThinkingSegment | null = null;
    let lastFlushAt = Date.now();
    let completedNormally = false;

    const workspaceRoot =
      session.effectiveWorkspaceDir && existsSync(session.effectiveWorkspaceDir)
        ? session.effectiveWorkspaceDir
        : null;
    const project = session.projectId ? this.db.getProject(session.projectId) : undefined;
    const extraSystemPrompt =
      workspaceRoot || project?.customInstructions
        ? loadWorkspaceInstructions(workspaceRoot, project?.customInstructions)
        : undefined;
    const collector = workspaceRoot
      ? new TurnCheckpointCollector(this.db, sessionId, assistantMessage.id, workspaceRoot)
      : undefined;

    // 在多步循环开始前一次性解析尾条用户消息的 @文件 引用，确保同轮多步前缀缓存稳定命中
    const frozenHistory = historyForProvider.map((msg, idx) => {
      if (idx === historyForProvider.length - 1 && msg.role === "user" && workspaceRoot) {
        const extracted = extractReferencedFiles(workspaceRoot, msg.content);
        if (extracted.contextBlock) {
          return {
            ...msg,
            content: `${msg.content}\n\n${extracted.contextBlock}`,
          };
        }
      }
      return msg;
    });

    const closeThinkingSegment = () => {
      if (!currentSegment) return;
      const endedAt = Date.now();
      currentSegment.endedAt = endedAt;
      currentSegment.durationMs = Math.max(100, endedAt - currentSegment.startedAt);
      currentSegment.tokens = estimateTokens(currentSegment.text);
      const closed = { ...currentSegment };
      currentSegment = null;
      this.emit({
        type: "thinking.segment.completed",
        sessionId,
        messageId: assistantMessage.id,
        segmentIndex: closed.index,
        durationMs: closed.durationMs,
        tokens: closed.tokens,
      });
    };

    const maybeFlush = (force = false) => {
      const now = Date.now();
      if (!force && now - lastFlushAt < 600) return;
      lastFlushAt = now;
      assistantMessage.updatedAt = now;
      this.db.updateMessage(assistantMessage);
    };

    let cumInputTokens = 0;
    let cumOutputTokens = 0;
    let cumReasoningTokens = 0;
    let cumCacheRead = 0;
    let lastUsageSnapshot: TurnUsage | undefined;

    const streamOneStep = async (opts: {
      phase: AgentPhase;
      stepConnection: ConnectionConfig;
      stepApiKey?: string;
      stepModelId: string;
      stepEffort: ChatMessage["reasoningEffort"];
      stepLocalPolicy?: ResolvedLocalPolicy;
      stepMessages: ChatMessage[];
      stepTools?: ToolSchemaDef[];
      stepSystemPrompt?: string;
    }) => {
      const {
        phase,
        stepConnection,
        stepApiKey,
        stepModelId,
        stepEffort,
        stepLocalPolicy,
        stepMessages,
        stepTools,
        stepSystemPrompt,
      } = opts;
      activeModelErrorConn = stepConnection;
      const adapter = getProtocolAdapter(stepConnection.protocol);
      const modelLabel = resolveModelLabel(stepConnection, stepModelId);
      let stepReasoning = "";
      let stepText = "";
      let stepUsage: TurnUsage | undefined;
      const incomingToolCalls: Array<{ id: string; name: AgentToolName; argsJson: string }> = [];

      const stream = adapter.stream({
        connection: stepConnection,
        apiKey: stepApiKey,
        modelId: stepModelId,
        reasoningEffort: stepEffort ?? "low",
        messages: stepMessages,
        tools: stepTools,
        extraSystemPrompt: stepSystemPrompt,
        localPolicy: stepLocalPolicy,
        signal: controller.signal,
      });

      for await (const ev of stream) {
        if (controller.signal.aborted) {
          throw new DOMException("Aborted", "AbortError");
        }
        if (ev.type === "reasoning-delta") {
          if (!currentSegment) {
            const startedAt = Date.now();
            currentSegment = {
              index: assistantMessage.thinkingSegments.length,
              text: "",
              phase,
              modelLabel,
              startedAt,
              durationMs: 0,
              tokens: 0,
            };
            assistantMessage.thinkingSegments.push(currentSegment);
            this.emit({
              type: "thinking.segment.started",
              sessionId,
              messageId: assistantMessage.id,
              segmentIndex: currentSegment.index,
              startedAt,
              phase,
              modelLabel,
            });
          }
          stepReasoning += ev.text;
          currentSegment.text += ev.text;
          assistantMessage.reasoningRaw = (assistantMessage.reasoningRaw ?? "") + ev.text;
          const elapsedMs = Date.now() - currentSegment.startedAt;
          const estimated = estimateTokens(currentSegment.text);
          currentSegment.durationMs = elapsedMs;
          currentSegment.tokens = estimated;
          this.emit({
            type: "thinking.delta",
            sessionId,
            messageId: assistantMessage.id,
            segmentIndex: currentSegment.index,
            delta: ev.text,
            elapsedMs,
            estimatedTokens: estimated,
          });
          maybeFlush();
        } else if (ev.type === "text-delta") {
          closeThinkingSegment();
          stepText += ev.text;
          assistantMessage.content += ev.text;
          this.emit({
            type: "text.delta",
            sessionId,
            messageId: assistantMessage.id,
            delta: ev.text,
          });
          maybeFlush();
        } else if (ev.type === "tool-call") {
          closeThinkingSegment();
          incomingToolCalls.push({ id: ev.id, name: ev.name, argsJson: ev.argsJson });
        } else if (ev.type === "usage") {
          stepUsage = ev.usage;
        }
      }

      closeThinkingSegment();

      if (stepUsage || stepText || stepReasoning || incomingToolCalls.length > 0) {
        const estOut = stepUsage?.outputTokens || estimateTokens(stepText);
        const estReason = stepUsage?.reasoningTokens || estimateTokens(stepReasoning);
        const stepIn = stepUsage?.inputTokens ?? 0;
        const stepCache = stepUsage?.cacheReadTokens ?? 0;
        this.db.recordUsageEvent({
          id: `ue_${randomUUID()}`,
          sessionId,
          messageId: assistantMessage.id,
          connectionId: stepConnection.id,
          connectionName: stepConnection.name,
          modelId: stepModelId,
          phase,
          inputTokens: stepIn,
          outputTokens: estOut,
          reasoningTokens: estReason,
          cacheReadTokens: stepCache,
          promptMs: stepUsage?.promptMs ?? null,
          tokensPerSecond: stepUsage?.tokensPerSecond ?? null,
        });

        cumInputTokens = stepIn || cumInputTokens;
        cumOutputTokens += estOut;
        cumReasoningTokens += estReason;
        cumCacheRead = stepCache || cumCacheRead;
        lastUsageSnapshot = {
          inputTokens: cumInputTokens,
          outputTokens: cumOutputTokens,
          reasoningTokens: cumReasoningTokens,
          cacheReadTokens: cumCacheRead,
          cacheHitRate: stepUsage?.cacheHitRate ?? (cumInputTokens > 0 ? Math.min(1, cumCacheRead / cumInputTokens) : null),
          promptMs: stepUsage?.promptMs ?? null,
          tokensPerSecond: stepUsage?.tokensPerSecond ?? null,
        };
      }

      return { stepReasoning, stepText, incomingToolCalls };
    };

    try {
      if (!session.dualModelEnabled) {
        const baseTools = workspaceRoot ? WORKSPACE_TOOL_DEFS : undefined;
        for (let stepIdx = 0; stepIdx <= MAX_AGENT_STEPS; stepIdx++) {
          if (controller.signal.aborted) {
            throw new DOMException("Aborted", "AbortError");
          }

          const isForcedSummary = stepIdx === MAX_AGENT_STEPS;
          const stepTools = isForcedSummary ? undefined : baseTools;
          const stepsSoFar = assistantMessage.agentSteps ?? [];

          const stepMessages: ChatMessage[] =
            stepsSoFar.length > 0
              ? [
                  ...frozenHistory,
                  {
                    ...assistantMessage,
                    content: "",
                    reasoningRaw: "",
                    agentSteps: stepsSoFar,
                  },
                ]
              : frozenHistory;

          if (stepsSoFar.length > 0 && assistantMessage.content.trim()) {
            assistantMessage.content += "\n\n";
            this.emit({
              type: "text.delta",
              sessionId,
              messageId: assistantMessage.id,
              delta: "\n\n",
            });
          }

          const { stepReasoning, stepText, incomingToolCalls } = await streamOneStep({
            phase: "single",
            stepConnection: connection,
            stepApiKey: apiKey,
            stepModelId: modelId,
            stepEffort: reasoningEffort,
            stepLocalPolicy: localPolicy,
            stepMessages,
            stepTools,
            stepSystemPrompt: extraSystemPrompt,
          });

          if (incomingToolCalls.length === 0 || !workspaceRoot) {
            if (stepsSoFar.length > 0) {
              stepsSoFar.push({
                stepIndex: stepIdx,
                ...(stepReasoning ? { reasoning: stepReasoning } : {}),
                content: stepText,
                toolCalls: [],
              });
              assistantMessage.agentSteps = stepsSoFar;
            }
            break;
          }

          const stepToolResults: AgentStepRecord["toolCalls"] = [];
          for (const call of incomingToolCalls) {
            if (controller.signal.aborted) {
              throw new DOMException("Aborted", "AbortError");
            }
            stepToolResults.push(
              await this.executeWorkspaceToolCall({
                sessionId,
                assistantMessage,
                workspaceRoot,
                collector,
                call,
                controller,
                maybeFlush,
              }),
            );
          }

          stepsSoFar.push({
            stepIndex: stepIdx,
            ...(stepReasoning ? { reasoning: stepReasoning } : {}),
            content: stepText,
            toolCalls: stepToolResults,
          });
          assistantMessage.agentSteps = stepsSoFar;
          maybeFlush(true);
        }
      } else {
        // Antigravity 式内嵌「规划 + 执行」双模型协同引擎（支持最多 1 次退回重审）
        const plannerModelId = session.plannerModelId;
        const plannerEffort = session.plannerReasoningEffort;
        const executorModelId = session.executorModelId;
        const executorEffort = session.executorReasoningEffort;
        const plannerLabel = resolveModelLabel(plannerConnection, plannerModelId);
        const executorLabel = resolveModelLabel(executorConnection, executorModelId);

        const handoffs: PlanHandoffRecord[] = assistantMessage.planHandoffs ?? [];
        assistantMessage.planHandoffs = handoffs;
        let replanCount = 0;
        let pendingReplanReason: string | undefined;

        for (let outerIdx = 0; outerIdx < 2; outerIdx++) {
          if (controller.signal.aborted) {
            throw new DOMException("Aborted", "AbortError");
          }

          const handoff: PlanHandoffRecord = {
            index: handoffs.length,
            plannerConnectionId: plannerConnection.id,
            plannerModelId,
            plannerModelLabel: plannerLabel,
            plannerEffort,
            executorConnectionId: executorConnection.id,
            executorModelId,
            executorModelLabel: executorLabel,
            executorEffort,
            plan: "",
            ...(pendingReplanReason ? { replanReason: pendingReplanReason } : {}),
            status: "planning",
            startedAt: Date.now(),
          };
          handoffs.push(handoff);
          this.emit({
            type: "plan.started",
            sessionId,
            messageId: assistantMessage.id,
            handoff: { ...handoff },
          });
          maybeFlush(true);

          const basePlanNotice =
            outerIdx === 0
              ? `[协同模式：规划阶段]\n当前由「规划模型（${plannerLabel}）」负责制定方案，稍后将交由「执行模型（${executorLabel}）」落地执行并生成完整回答。${workspaceRoot ? "如需查探文件现状，可使用只读工具（list_files / search_text / read_file）。" : ""}\n- 仅当问题是纯寒暄或一句简短常识可直接回复时，才无需调用 exit_plan_mode 而直接回答；\n- 凡涉及数学求解推导、文档/代码修改或复杂分析，请整理分步方案后调用 exit_plan_mode({ plan }) 正式移交执行模型，不要在此阶段代写终稿。`
              : `[协同模式：重审再规划]\n执行模型基于现场情况退回方案，原因：\n${pendingReplanReason}\n\n请修订方案后再次调用 exit_plan_mode({ plan }) 移交执行。`;

          const planTools: ToolSchemaDef[] = [
            ...(workspaceRoot ? READ_ONLY_WORKSPACE_TOOL_DEFS : []),
            EXIT_PLAN_MODE_TOOL_DEF,
          ];
          const planStepsSoFar: AgentStepRecord[] = [];
          let planTransferred = false;

          for (let pStep = 0; pStep <= MAX_PLAN_STEPS; pStep++) {
            if (controller.signal.aborted) {
              throw new DOMException("Aborted", "AbortError");
            }
            const stepTools = pStep === MAX_PLAN_STEPS ? [EXIT_PLAN_MODE_TOOL_DEF] : planTools;
            const stepMessages: ChatMessage[] =
              planStepsSoFar.length > 0
                ? [
                    ...frozenHistory,
                    {
                      ...assistantMessage,
                      content: "",
                      reasoningRaw: "",
                      agentSteps: planStepsSoFar,
                    },
                  ]
                : frozenHistory;

            const stepSystemPrompt = [extraSystemPrompt, basePlanNotice].filter(Boolean).join("\n\n");
            const { stepReasoning, stepText, incomingToolCalls } = await streamOneStep({
              phase: "plan",
              stepConnection: plannerConnection,
              stepApiKey: plannerApiKey,
              stepModelId: plannerModelId,
              stepEffort: plannerEffort,
              stepLocalPolicy: plannerLocalPolicy,
              stepMessages,
              stepTools,
              stepSystemPrompt,
            });

            const exitCall = incomingToolCalls.find((c) => c.name === "exit_plan_mode");
            const workspaceReadCalls = incomingToolCalls.filter(
              (c) => c.name !== "exit_plan_mode" && WORKSPACE_TOOL_NAMES.has(c.name) && workspaceRoot,
            );

            if (workspaceReadCalls.length > 0 && workspaceRoot) {
              const stepToolResults: AgentStepRecord["toolCalls"] = [];
              for (const call of workspaceReadCalls) {
                stepToolResults.push(
                  await this.executeWorkspaceToolCall({
                    sessionId,
                    assistantMessage,
                    workspaceRoot,
                    collector,
                    call,
                    controller,
                    maybeFlush,
                  }),
                );
              }
              if (exitCall) {
                stepToolResults.push({
                  id: exitCall.id,
                  name: "exit_plan_mode",
                  argsJson: exitCall.argsJson,
                  output: "已移交执行模型",
                });
              }
              planStepsSoFar.push({
                stepIndex: pStep,
                ...(stepReasoning ? { reasoning: stepReasoning } : {}),
                content: stepText,
                toolCalls: stepToolResults,
              });
            }

            if (exitCall) {
              const parsed = safeParseToolJson(exitCall.argsJson);
              const planText =
                String(parsed.plan ?? "").trim() || stepText.trim() || "按用户目标分步完成并核验。";
              handoff.plan = planText;
              handoff.status = "handed_off";
              handoff.handedOffAt = Date.now();
              const hadProse = assistantMessage.content.length > 0;
              assistantMessage.content = "";
              this.emit({
                type: "plan.handoff",
                sessionId,
                messageId: assistantMessage.id,
                handoff: { ...handoff },
                resetContent: hadProse,
              });
              maybeFlush(true);
              planTransferred = true;
              break;
            }

            if (workspaceReadCalls.length === 0) {
              // 规划模型选择直接解答（如简单寒暄），无需二次调度执行模型
              handoff.plan = "简单提问，已由规划模型直接完成回答";
              handoff.status = "completed";
              handoff.completedAt = Date.now();
              this.emit({
                type: "plan.completed",
                sessionId,
                messageId: assistantMessage.id,
                handoffIndex: handoff.index,
                completedAt: handoff.completedAt,
              });
              maybeFlush(true);
              break;
            }
          }

          if (!planTransferred) {
            break;
          }

          // 进入阶段二：执行模型按方案落实执行
          const execBaseTools: ToolSchemaDef[] = [
            ...(workspaceRoot ? WORKSPACE_TOOL_DEFS : []),
            ...(replanCount < 1 ? [ENTER_PLAN_MODE_TOOL_DEF] : []),
          ];
          const execPrompt = [
            extraSystemPrompt,
            `[协同模式：执行阶段]\n当前由「执行模型（${executorLabel}）」按下方规划方案向用户呈现最终完整解答${workspaceRoot ? "或执行工作区修改与验证" : ""}。${replanCount < 1 ? "仅在原方案前提完全失效无法继续时，方可调用 enter_plan_mode({ reason }) 退回规划模型重审。" : ""}\n\n<execution_plan>\n${handoff.plan}\n</execution_plan>`,
          ]
            .filter(Boolean)
            .join("\n\n");

          const execStepsSoFar: AgentStepRecord[] = [];
          let requestedReplan = false;

          for (let eStep = 0; eStep <= MAX_AGENT_STEPS; eStep++) {
            if (controller.signal.aborted) {
              throw new DOMException("Aborted", "AbortError");
            }
            const isForcedSummary = eStep === MAX_AGENT_STEPS;
            const stepTools = isForcedSummary
              ? undefined
              : execBaseTools.length > 0
                ? execBaseTools
                : undefined;

            const stepMessages: ChatMessage[] =
              execStepsSoFar.length > 0
                ? [
                    ...frozenHistory,
                    {
                      ...assistantMessage,
                      content: "",
                      reasoningRaw: "",
                      agentSteps: execStepsSoFar,
                    },
                  ]
                : frozenHistory;

            if (execStepsSoFar.length > 0 && assistantMessage.content.trim()) {
              assistantMessage.content += "\n\n";
              this.emit({
                type: "text.delta",
                sessionId,
                messageId: assistantMessage.id,
                delta: "\n\n",
              });
            }

            const { stepReasoning, stepText, incomingToolCalls } = await streamOneStep({
              phase: "execute",
              stepConnection: executorConnection,
              stepApiKey: executorApiKey,
              stepModelId: executorModelId,
              stepEffort: executorEffort,
              stepLocalPolicy: executorLocalPolicy,
              stepMessages,
              stepTools,
              stepSystemPrompt: execPrompt,
            });

            const replanCall =
              replanCount < 1 ? incomingToolCalls.find((c) => c.name === "enter_plan_mode") : undefined;
            if (replanCall) {
              const parsed = safeParseToolJson(replanCall.argsJson);
              pendingReplanReason =
                String(parsed.reason ?? "").trim() || "现场状况与原方案前提不符，需要重审方案。";
              replanCount += 1;
              handoff.status = "completed";
              handoff.completedAt = Date.now();
              this.emit({
                type: "plan.completed",
                sessionId,
                messageId: assistantMessage.id,
                handoffIndex: handoff.index,
                completedAt: handoff.completedAt,
              });
              requestedReplan = true;
              break;
            }

            if (incomingToolCalls.length === 0 || !workspaceRoot) {
              if (execStepsSoFar.length > 0) {
                execStepsSoFar.push({
                  stepIndex: eStep,
                  ...(stepReasoning ? { reasoning: stepReasoning } : {}),
                  content: stepText,
                  toolCalls: [],
                });
                assistantMessage.agentSteps = execStepsSoFar;
              }
              break;
            }

            const stepToolResults: AgentStepRecord["toolCalls"] = [];
            for (const call of incomingToolCalls) {
              if (controller.signal.aborted) {
                throw new DOMException("Aborted", "AbortError");
              }
              stepToolResults.push(
                await this.executeWorkspaceToolCall({
                  sessionId,
                  assistantMessage,
                  workspaceRoot,
                  collector,
                  call,
                  controller,
                  maybeFlush,
                }),
              );
            }

            execStepsSoFar.push({
              stepIndex: eStep,
              ...(stepReasoning ? { reasoning: stepReasoning } : {}),
              content: stepText,
              toolCalls: stepToolResults,
            });
            assistantMessage.agentSteps = execStepsSoFar;
            maybeFlush(true);
          }

          if (requestedReplan) {
            assistantMessage.content = "";
            this.emit({
              type: "plan.handoff",
              sessionId,
              messageId: assistantMessage.id,
              handoff: { ...handoff },
              resetContent: true,
            });
            continue;
          }

          handoff.status = "completed";
          handoff.completedAt = Date.now();
          this.emit({
            type: "plan.completed",
            sessionId,
            messageId: assistantMessage.id,
            handoffIndex: handoff.index,
            completedAt: handoff.completedAt,
          });
          maybeFlush(true);
          break;
        }
      }

      if (lastUsageSnapshot) {
        assistantMessage.usage = lastUsageSnapshot;
        this.emit({
          type: "turn.usage",
          sessionId,
          messageId: assistantMessage.id,
          usage: lastUsageSnapshot,
        });
      }

      assistantMessage.status = "completed";
      assistantMessage.updatedAt = Date.now();
      this.db.updateMessage(assistantMessage);
      completedNormally = true;
      this.emit({
        type: "run.completed",
        sessionId,
        messageId: assistantMessage.id,
        message: assistantMessage,
      });
    } catch (error) {
      closeThinkingSegment();
      const aborted = controller.signal.aborted || (error instanceof Error && error.name === "AbortError");
      if (aborted) {
        assistantMessage.status = "stopped";
        if (activeRun.steerRequested) {
          assistantMessage.steered = true;
        }
        assistantMessage.updatedAt = Date.now();
        this.db.updateMessage(assistantMessage);
        this.emit({
          type: "run.stopped",
          sessionId,
          messageId: assistantMessage.id,
          message: assistantMessage,
        });
      } else {
        const msg = formatConnectionError(error, activeModelErrorConn);
        assistantMessage.status = "error";
        assistantMessage.errorText = msg;
        assistantMessage.updatedAt = Date.now();
        this.db.updateMessage(assistantMessage);
        this.emit({
          type: "run.error",
          sessionId,
          messageId: assistantMessage.id,
          errorText: msg,
          message: assistantMessage,
        });
      }
    } finally {
      this.activeRuns.delete(sessionId);
      resolveDone();
    }

    if (completedNormally && !activeRun.steerRequested && !this.disposed) {
      const { popped, remaining } = this.db.popNextQueuedMessage(sessionId);
      if (popped) {
        this.emit({ type: "queue.updated", sessionId, queuedMessages: remaining });
        void this.startRun(sessionId, popped.content).catch(() => undefined);
      }
    }
  }
}

function formatConnectionError(
  error: unknown,
  connection: NonNullable<ReturnType<VatreDatabase["getConnection"]>>,
): string {
  const raw = error instanceof Error ? error.message : String(error);
  const causeCode = (error as { cause?: { code?: string } } | undefined)?.cause?.code;
  if (
    connection.isLocal &&
    (causeCode === "ECONNREFUSED" || /ECONNREFUSED|fetch failed/iu.test(raw))
  ) {
    return `无法连接到本地模型（${connection.baseUrl}），请确认已在外部手动启动服务。`;
  }
  return raw;
}
