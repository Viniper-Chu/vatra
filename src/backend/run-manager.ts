import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { collectAncestorChain, resolveBranchView } from "../shared/branch-tree";
import type {
  AgentStepRecord,
  ApprovalDecision,
  ChatMessage,
  ChatStreamEvent,
  PendingToolApproval,
  QueuedMessage,
  ThinkingSegment,
  ToolCallRecord,
  TurnUsage,
} from "../shared/protocol";
import { TurnCheckpointCollector } from "./checkpoint-store";
import type { VatreDatabase } from "./db";
import type { SecretStore } from "./keychain";
import { probeConnectionStatus, resolveLocalPolicy } from "./local-qwen-probe";
import { getProtocolAdapter } from "./providers";
import {
  describeToolCall,
  executeWorkspaceTool,
  extractReferencedFiles,
  isHardBlockedDestructiveCommand,
  loadWorkspaceInstructions,
  needsUserApproval,
  WORKSPACE_TOOL_DEFS,
} from "./workspace-tools";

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

  private async resolveSessionExecutionTarget(sessionId: string) {
    const session = this.db.getSessionSummary(sessionId, this.runningSessionIds());
    if (!session) {
      throw new Error("找不到指定会话。");
    }
    const connection = this.db.getConnection(session.connectionId);
    if (!connection) {
      throw new Error("当前会话关联的模型连接不存在，请在设置中重新选择。");
    }
    const apiKey = connection.requiresApiKey ? await this.secrets.get(connection.id) : undefined;
    if (connection.requiresApiKey && !apiKey) {
      throw new Error(`「${connection.name}」尚未配置 API Key，请先在设置中填写。`);
    }
    return { session, connection, apiKey };
  }

  private launchAssistantStream(args: {
    session: NonNullable<ReturnType<VatreDatabase["getSessionSummary"]>>;
    connection: NonNullable<ReturnType<VatreDatabase["getConnection"]>>;
    apiKey?: string;
    assistantMessage: ChatMessage;
    userMessageForStartEvent: ChatMessage | null;
    historyForProvider: ChatMessage[];
    shouldAutoRenameFrom?: string;
  }): { runId: string; sessionId: string; assistantMessageId: string } {
    const {
      session,
      connection,
      apiKey,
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

    void this.executeRun({
      activeRun,
      session,
      assistantMessage,
      historyForProvider,
      connection,
      apiKey,
      modelId: session.modelId,
      reasoningEffort: session.reasoningEffort,
      localPolicy,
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

    const { session, connection, apiKey } = await this.resolveSessionExecutionTarget(sessionId);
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
      agentSteps: [],
      connectionId: connection.id,
      modelId: session.modelId,
      reasoningEffort: session.reasoningEffort,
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

    const { session, connection, apiKey } = await this.resolveSessionExecutionTarget(sessionId);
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
      agentSteps: [],
      connectionId: connection.id,
      modelId: session.modelId,
      reasoningEffort: session.reasoningEffort,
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

    const { session, connection, apiKey } = await this.resolveSessionExecutionTarget(sessionId);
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
      agentSteps: [],
      connectionId: connection.id,
      modelId: session.modelId,
      reasoningEffort: session.reasoningEffort,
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

    const { session, connection, apiKey } = await this.resolveSessionExecutionTarget(sessionId);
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
      const conn = this.db.getConnection(detail.summary.connectionId);
      if (!conn) continue;

      if (conn.isLocal) {
        const status = await probeConnectionStatus(conn);
        if (this.disposed || !status.online) continue;
      } else if (conn.requiresApiKey) {
        const key = await this.secrets.get(conn.id);
        if (this.disposed || !key) continue;
      }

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

  private async executeRun(args: {
    activeRun: ActiveRun;
    session: NonNullable<ReturnType<VatreDatabase["getSessionSummary"]>>;
    assistantMessage: ChatMessage;
    historyForProvider: ChatMessage[];
    connection: NonNullable<ReturnType<VatreDatabase["getConnection"]>>;
    apiKey?: string;
    modelId: string;
    reasoningEffort: ChatMessage["reasoningEffort"];
    localPolicy?: ReturnType<typeof resolveLocalPolicy>;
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
      resolveDone,
    } = args;
    const { sessionId, controller } = activeRun;

    const adapter = getProtocolAdapter(connection.protocol);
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
    const baseTools = workspaceRoot ? WORKSPACE_TOOL_DEFS : undefined;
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

    try {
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

        let stepReasoning = "";
        let stepText = "";
        const incomingToolCalls: Array<{ id: string; name: ToolCallRecord["name"]; argsJson: string }> = [];

        const stream = adapter.stream({
          connection,
          apiKey,
          modelId,
          reasoningEffort: reasoningEffort ?? "low",
          messages: stepMessages,
          tools: stepTools,
          extraSystemPrompt,
          localPolicy,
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
            cumInputTokens = ev.usage.inputTokens || cumInputTokens;
            cumOutputTokens += ev.usage.outputTokens;
            cumReasoningTokens += ev.usage.reasoningTokens;
            cumCacheRead = ev.usage.cacheReadTokens;
            lastUsageSnapshot = {
              inputTokens: cumInputTokens,
              outputTokens: cumOutputTokens || estimateTokens(assistantMessage.content),
              reasoningTokens: cumReasoningTokens || estimateTokens(assistantMessage.reasoningRaw ?? ""),
              cacheReadTokens: cumCacheRead,
              cacheHitRate: ev.usage.cacheHitRate,
              promptMs: ev.usage.promptMs,
              tokensPerSecond: ev.usage.tokensPerSecond,
            };
          }
        }

        closeThinkingSegment();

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

        // 执行本步模型申请的工作区工具（实时经过四档权限网关与检查点快照）
        const stepToolResults: AgentStepRecord["toolCalls"] = [];
        const latestSession = this.db.getSessionSummary(sessionId, this.runningSessionIds()) ?? session;
        const permMode = latestSession.permissionMode;
        const approvedCats = this.sessionApprovedCategories.get(sessionId);

        for (const call of incomingToolCalls) {
          if (controller.signal.aborted) {
            throw new DOMException("Aborted", "AbortError");
          }

          const meta = describeToolCall(workspaceRoot, call.name, call.argsJson);
          const record: ToolCallRecord = {
            id: call.id,
            name: call.name,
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

          const cmdStr = call.name === "run_command" ? String(meta.args.command ?? "") : undefined;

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
            stepToolResults.push({
              id: call.id,
              name: call.name,
              argsJson: call.argsJson,
              output: record.output,
              isError: true,
            });
            continue;
          }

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
              stepToolResults.push({
                id: call.id,
                name: call.name,
                argsJson: call.argsJson,
                output: record.output,
                isError: true,
              });
              continue;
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
            name: call.name,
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

          stepToolResults.push({
            id: call.id,
            name: call.name,
            argsJson: call.argsJson,
            output: execRes.output,
            ...(execRes.isError ? { isError: true } : {}),
          });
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
        const msg = formatConnectionError(error, connection);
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
