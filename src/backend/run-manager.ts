import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { collectAncestorChain, resolveBranchView } from "../shared/branch-tree";
import {
  buildChecklistProgressNote,
  buildIncompleteStepsNudgePrompt,
  buildLinearContinuationMessages,
  extractInitialStepsFromPlanText,
  normalizeIncomingQuestions,
  parseSlashPrefix,
  type LinearContinuationSegment,
} from "./runtime/step-checklist";
import {
  buildAgentRuntimeContext,
  executeRegisteredToolCall,
  type ToolRuntimeHost,
} from "./tools/tool-registry";
export { extractInitialStepsFromPlanText } from "./runtime/step-checklist";
import { safeJsonParseObj } from "../shared/path-utils";
import type {
  AgentPhase,
  AgentStepRecord,
  AgentToolName,
  ApprovalDecision,
  ArtifactKind,
  AutomationItem,
  AutomationRunItem,
  BlindVerificationRecord,
  ChatAttachment,
  ChatMessage,
  ChatStreamEvent,
  CompletedQuestionRecord,
  ConnectionConfig,
  ExecutableToolName,
  GoalCriterionItem,
  MathCanvasSpec,
  McpServerConfig,
  PendingToolApproval,
  PendingUserQuestion,
  PlanHandoffRecord,
  QueuedMessage,
  SessionGoalState,
  SubagentRunRecord,
  TaskStepItem,
  TaskStepStatus,
  ThinkingSegment,
  ToolCallRecord,
  TurnUsage,
  UserQuestionAnswer,
  UserQuestionItem,
  WorkbenchArtifact,
  WorkflowMode,
  WorkspaceToolName,
} from "../shared/protocol";
import { TurnCheckpointCollector } from "./checkpoint-store";
import { computeNextAutomationRun, type VatreDatabase } from "./db";
import {
  BackgroundJobManager,
} from "./job-manager";
import type { SecretStore } from "./keychain";
import { probeConnectionStatus, resolveLocalPolicy, type ResolvedLocalPolicy } from "./local-qwen-probe";
import { isLocalConnectionEndpoint } from "./net-policy";
import { executeMathSympySolve, MATH_SYMPY_SOLVE_TOOL_DEF } from "./math-solver";
import {
  closeStdioMcpSession,
} from "./mcp-client";
import {
  MEMORY_MANAGE_TOOL_DEF,
} from "./memory-store";
import { getProtocolAdapter } from "./providers";
import type { ToolSchemaDef } from "./providers/types";
import { expandCustomSlashCommand } from "./slash-commands-store";
import {
} from "./web-tools";
import {
  ASK_USER_QUESTION_TOOL_DEF,
  ensureDefaultAgentWorkspace,
  ENTER_PLAN_MODE_TOOL_DEF,
  EXIT_PLAN_MODE_TOOL_DEF,
  extractReferencedFiles,
  PUBLISH_ARTIFACT_TOOL_DEF,
  READ_ONLY_WORKSPACE_TOOL_DEFS,
  UPDATE_GOAL_STATE_TOOL_DEF,
  UPDATE_STEPS_TOOL_DEF,
  WORKSPACE_TOOL_DEFS,
} from "./workspace-tools";

export {
  estimateMessageContextTokens,
  estimateTokens,
  microcompactStaleToolOutputs,
} from "./runtime/context-compactor";
export { deriveAutoTitle } from "./runtime/runtime-helpers";
import {
  runTickDueAutomations,
  runTriggerAutomationNow,
  type AutomationSchedulerHost,
} from "./runtime/automation-scheduler";
import { runBlindVerification } from "./runtime/blind-verifier";
import {
  compactMessagesInternal,
  estimateMessageContextTokens,
  estimateTokens,
  microcompactStaleToolOutputs,
  runCompactSession,
} from "./runtime/context-compactor";
import { executeSessionRun } from "./runtime/turn-runner";
import {
  deriveAutoTitle,
  formatConnectionError,
  resolveModelLabel,
  type ActiveRun,
  type PendingApprovalEntry,
  type PendingQuestionEntry,
  type TurnModeRuntimeContext,
} from "./runtime/runtime-helpers";
import {
  runAutoResumeInterruptedSessions,
  runEditAndResend,
  runRegenerate,
  runResumeInterrupted,
  type SessionBranchHost,
} from "./runtime/session-branch-ops";
import { executeWorkflowOrSingleTurn } from "./runtime/turn-modes";
export class RunManager {
  readonly jobs: BackgroundJobManager;
  private readonly activeRuns = new Map<string, ActiveRun>();
  private readonly listeners = new Map<string, Set<(event: ChatStreamEvent) => void>>();
  private readonly pendingApprovals = new Map<string, PendingApprovalEntry>();
  private readonly pendingQuestions = new Map<string, PendingQuestionEntry>();
  private readonly sessionApprovedCategories = new Map<string, Set<string>>();
  private readonly activeBlindVerifications = new Set<string>();
  private automationTimer: ReturnType<typeof setInterval> | null = null;
  private disposed = false;

  constructor(
    private readonly db: VatreDatabase,
    private readonly secrets: SecretStore,
  ) {
    this.jobs = new BackgroundJobManager({
      onJobUpdated: (job) => {
        if (this.disposed) return;
        this.emit({
          type: "job.updated",
          sessionId: job.sessionId,
          job,
        });
      },
    });
    this.automationTimer = setInterval(() => {
      void this.tickDueAutomations();
    }, 20000);
    this.automationTimer.unref?.();
  }

  runningSessionIds(): ReadonlySet<string> {
    return new Set(this.activeRuns.keys());
  }

  isRunning(sessionId: string): boolean {
    return this.activeRuns.has(sessionId);
  }

  getPendingApproval(sessionId: string): PendingToolApproval | null {
    return this.pendingApprovals.get(sessionId)?.approval ?? null;
  }

  getPendingQuestion(sessionId: string): PendingUserQuestion | null {
    return this.pendingQuestions.get(sessionId)?.question ?? null;
  }

  respondApproval(sessionId: string, approvalId: string, decision: ApprovalDecision): void {
    const entry = this.pendingApprovals.get(sessionId);
    if (!entry || entry.approval.id !== approvalId) {
      throw new Error("未找到对应的审批请求，可能已超时或被停止。");
    }
    this.pendingApprovals.delete(sessionId);
    entry.resolve(decision);
  }

  respondQuestion(
    sessionId: string,
    questionRequestId: string,
    answers: UserQuestionAnswer[],
    skipped = false,
  ): CompletedQuestionRecord {
    const entry = this.pendingQuestions.get(sessionId);
    if (!entry || entry.question.id !== questionRequestId) {
      throw new Error("未找到对应的问询请求，可能已过期或生成已结束。");
    }
    this.pendingQuestions.delete(sessionId);
    const now = Date.now();
    const record: CompletedQuestionRecord = {
      id: entry.question.id,
      toolCallId: entry.question.toolCallId,
      ...(entry.question.title ? { title: entry.question.title } : {}),
      questions: entry.question.questions,
      answers: skipped ? [] : answers,
      ...(skipped ? { skipped: true } : {}),
      createdAt: entry.question.createdAt,
      answeredAt: now,
    };
    const existing = entry.assistantMessage.questionRecords ?? [];
    entry.assistantMessage.questionRecords = [...existing, record];
    entry.assistantMessage.updatedAt = now;
    this.db.updateMessage(entry.assistantMessage);
    this.emit({
      type: "question.resolved",
      sessionId,
      messageId: entry.question.messageId,
      record,
    });
    entry.resolve(record);
    return record;
  }

  dispose(): void {
    this.disposed = true;
    closeStdioMcpSession();
    if (this.automationTimer) {
      clearInterval(this.automationTimer);
      this.automationTimer = null;
    }
    this.jobs.dispose();
    for (const [sid, pending] of this.pendingApprovals.entries()) {
      this.pendingApprovals.delete(sid);
      pending.resolve("deny");
    }
    for (const [sid, qPending] of this.pendingQuestions.entries()) {
      this.pendingQuestions.delete(sid);
      qPending.abortResolve();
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
      const pendingQ = this.pendingQuestions.get(active.sessionId)?.question;
      if (pendingQ) {
        try {
          listener({
            type: "question.requested",
            sessionId: active.sessionId,
            messageId: pendingQ.messageId,
            question: pendingQ,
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

  emit(event: ChatStreamEvent): void {
    const sid = "sessionId" in event ? event.sessionId : undefined;
    const targets = sid ? [this.listeners.get(sid), this.listeners.get("*")] : [this.listeners.get("*")];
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

  emitAutomationState(): void {
    if (this.disposed) return;
    this.emit({
      type: "automation.updated",
      automations: this.db.listAutomations(),
      automationRuns: this.db.listAutomationRuns(),
      sessions: this.db.listSessions(this.runningSessionIds()),
    });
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
    workflowMode?: WorkflowMode;
    approvedPlanArtifact?: WorkbenchArtifact;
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
      workflowMode,
      approvedPlanArtifact,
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
      workflowMode: workflowMode ?? assistantMessage.workflowMode ?? session.workflowMode ?? "default",
      approvedPlanArtifact,
      resolveDone,
    });

    return {
      runId,
      sessionId,
      assistantMessageId: assistantMessage.id,
    };
  }

  async approvePlan(
    sessionId: string,
    artifactId: string,
    note?: string,
  ): Promise<{
    runId: string;
    sessionId: string;
    assistantMessageId: string;
    artifact: WorkbenchArtifact;
  }> {
    if (this.activeRuns.has(sessionId)) {
      throw new Error("当前对话仍在生成中，请稍候再批准执行。");
    }
    const existing = this.db.getArtifact(artifactId);
    if (!existing || existing.sessionId !== sessionId) {
      throw new Error("未找到对应的规划方案。");
    }
    const updatedArtifact = this.db.upsertArtifact({
      id: existing.id,
      sessionId,
      messageId: existing.messageId,
      kind: existing.kind,
      title: existing.title,
      content: existing.content,
      meta: {
        ...existing.meta,
        approvalStatus: "approved",
        approvedAt: Date.now(),
      },
    });
    this.emit({
      type: "artifact.upserted",
      sessionId,
      messageId: updatedArtifact.messageId,
      artifact: updatedArtifact,
    });

    const summary = this.db.updateSessionWorkflow(
      sessionId,
      { workflowMode: "default" },
      this.runningSessionIds(),
    );
    if (summary) {
      this.emit({
        type: "goal.updated",
        sessionId,
        goalState: summary.goalState,
        workflowMode: "default",
      });
    }

    const promptText = note?.trim()
      ? `已批准方案「${updatedArtifact.title}」，请按方案落地执行并注意补充说明：${note.trim()}`
      : `已批准方案「${updatedArtifact.title}」，请按方案开始落地执行与验证。`;
    const started = await this.startRun(sessionId, promptText, {
      workflowMode: "default",
      clearDraft: false,
      approvedPlanArtifact: updatedArtifact,
    });
    return {
      ...started,
      artifact: updatedArtifact,
    };
  }

  async startRun(
    sessionId: string,
    rawContent: string,
    opts?: {
      parentLeafId?: string | null;
      clearDraft?: boolean;
      quotedText?: string;
      workflowMode?: WorkflowMode;
      attachments?: ChatAttachment[];
      approvedPlanArtifact?: WorkbenchArtifact;
    },
  ): Promise<{ runId: string; sessionId: string; assistantMessageId: string }> {
    const trimmedRaw = rawContent.trim();
    const attachments = (opts?.attachments ?? []).filter(Boolean);
    const trimmed =
      trimmedRaw ||
      (attachments.length > 0
        ? `请结合附带的 ${attachments.map((a) => a.name).join("、")} 进行分析并解答。`
        : "");
    if (!trimmed) {
      throw new Error("请输入消息内容或添加附件后再发送。");
    }
    if (this.activeRuns.has(sessionId)) {
      throw new Error("当前对话正在生成中，可按 Enter 加入队列或按 ⌘+Enter 引导回答。");
    }

    const parsedSlash = parseSlashPrefix(trimmed);
    if (parsedSlash.modeOverride) {
      const updated = this.db.updateSessionWorkflow(
        sessionId,
        { workflowMode: parsedSlash.modeOverride },
        this.runningSessionIds(),
      );
      if (updated) {
        this.emit({
          type: "goal.updated",
          sessionId,
          goalState: updated.goalState,
          workflowMode: updated.workflowMode,
        });
      }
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
    const effectiveWorkflow: WorkflowMode = opts?.approvedPlanArtifact
      ? "default"
      : (parsedSlash.modeOverride ?? opts?.workflowMode ?? session.workflowMode ?? "default");
    const allMessages = this.db.listMessages(sessionId);
    const branchView = resolveBranchView(allMessages, session.activeLeafId);
    const parentLeafId =
      opts?.parentLeafId !== undefined ? opts.parentLeafId : branchView.effectiveLeafId;

    const historyBeforeNewUser = parentLeafId
      ? collectAncestorChain(allMessages, parentLeafId)
      : [];

    const expandedCustomPrompt = !parsedSlash.modeOverride
      ? expandCustomSlashCommand(trimmed, session.effectiveWorkspaceDir)
      : null;
    const effectiveUserPrompt = expandedCustomPrompt ?? parsedSlash.cleanedContent;

    const { referencedFiles } = extractReferencedFiles(session.effectiveWorkspaceDir, effectiveUserPrompt);

    const now = Date.now();
    const userMessage: ChatMessage = {
      id: `msg_${randomUUID()}`,
      sessionId,
      parentId: parentLeafId,
      role: "user",
      content: trimmed,
      ...(opts?.quotedText?.trim() ? { quotedText: opts.quotedText.trim() } : {}),
      referencedFiles,
      ...(attachments.length > 0 ? { attachments } : {}),
      thinkingSegments: [],
      toolCalls: [],
      workflowMode: effectiveWorkflow,
      status: "completed",
      createdAt: now,
      updatedAt: now,
    };

    const usePlannerIdentity =
      !opts?.approvedPlanArtifact &&
      session.dualModelEnabled &&
      (effectiveWorkflow === "plan" || effectiveWorkflow === "grill");
    const assistantConnId = usePlannerIdentity ? plannerConnection.id : connection.id;
    const assistantModelId = usePlannerIdentity
      ? session.plannerModelId
      : session.dualModelEnabled
        ? session.executorModelId
        : session.modelId;
    const assistantEffort = usePlannerIdentity
      ? session.plannerReasoningEffort
      : session.dualModelEnabled
        ? session.executorReasoningEffort
        : session.reasoningEffort;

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
      workflowMode: effectiveWorkflow,
      questionRecords: [],
      artifactIds: [],
      connectionId: assistantConnId,
      modelId: assistantModelId,
      reasoningEffort: assistantEffort,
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

    const userForProvider: ChatMessage =
      effectiveUserPrompt !== trimmed
        ? { ...userMessage, content: effectiveUserPrompt }
        : userMessage;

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
      historyForProvider: [...historyBeforeNewUser, userForProvider],
      shouldAutoRenameFrom: allMessages.length === 0 ? effectiveUserPrompt : undefined,
      workflowMode: effectiveWorkflow,
      approvedPlanArtifact: opts?.approvedPlanArtifact,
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
    const qPending = this.pendingQuestions.get(sessionId);
    if (qPending) {
      this.pendingQuestions.delete(sessionId);
      qPending.abortResolve();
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
    params: {
      content?: string;
      queueItemId?: string;
      quotedText?: string;
      workflowMode?: WorkflowMode;
      attachments?: ChatAttachment[];
    },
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
      if (!text && !(params.attachments && params.attachments.length > 0)) {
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
      const qPending = this.pendingQuestions.get(sessionId);
      if (qPending) {
        this.pendingQuestions.delete(sessionId);
        qPending.abortResolve();
      }
      active.controller.abort();
      await active.donePromise;
      parentLeafId = active.assistantMessageId;
    }

    return this.startRun(sessionId, text, {
      ...(parentLeafId !== undefined ? { parentLeafId } : {}),
      clearDraft: false,
      ...(params.quotedText ? { quotedText: params.quotedText } : {}),
      ...(params.workflowMode ? { workflowMode: params.workflowMode } : {}),
      ...(params.attachments?.length ? { attachments: params.attachments } : {}),
    });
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

  private waitForUserQuestion(opts: {
    sessionId: string;
    assistantMessage: ChatMessage;
    call: { id: string; argsJson: string };
    signal: AbortSignal;
  }): Promise<AgentStepRecord["toolCalls"][number]> {
    const { sessionId, assistantMessage, call, signal } = opts;
    const rawArgs = safeJsonParseObj(call.argsJson);
    const { title, questions } = normalizeIncomingQuestions(rawArgs);
    const now = Date.now();
    const pending: PendingUserQuestion = {
      id: `qst_${randomUUID().slice(0, 8)}`,
      sessionId,
      messageId: assistantMessage.id,
      toolCallId: call.id,
      ...(title ? { title } : {}),
      questions,
      createdAt: now,
    };

    return new Promise((resolve) => {
      let settled = false;
      const cleanup = () => {
        signal.removeEventListener("abort", onAbort);
        this.pendingQuestions.delete(sessionId);
      };
      const finishWith = (record: CompletedQuestionRecord) => {
        if (settled) return;
        settled = true;
        cleanup();
        const answerSummary = record.questions.map((q) => {
          const ans = record.answers.find((a) => a.questionId === q.id);
          const labels = (ans?.selectedOptionIds ?? [])
            .map((oid) => q.options.find((o) => o.id === oid)?.label ?? oid)
            .filter(Boolean);
          return {
            question: q.question,
            selected: labels,
            ...(ans?.customText ? { customText: ans.customText } : {}),
          };
        });
        resolve({
          id: call.id,
          name: "ask_user_question",
          argsJson: call.argsJson,
          output: JSON.stringify({
            skipped: Boolean(record.skipped),
            ...(record.title ? { title: record.title } : {}),
            answers: answerSummary,
          }),
        });
      };
      const onAbort = () => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve({
          id: call.id,
          name: "ask_user_question",
          argsJson: call.argsJson,
          output: "问询已中断",
          isError: true,
        });
      };

      this.pendingQuestions.set(sessionId, {
        question: pending,
        assistantMessage,
        resolve: finishWith,
        abortResolve: onAbort,
      });
      signal.addEventListener("abort", onAbort, { once: true });

      this.emit({
        type: "question.requested",
        sessionId,
        messageId: assistantMessage.id,
        question: pending,
      });
    });
  }

  private get toolHost(): ToolRuntimeHost {
    return {
      db: this.db,
      jobs: this.jobs,
      runningSessionIds: () => this.runningSessionIds(),
      emit: (event) => this.emit(event),
      sessionApprovedCategories: this.sessionApprovedCategories,
      resolveSessionExecutionTarget: (sessionId) => this.resolveSessionExecutionTarget(sessionId),
      waitForUserApproval: (sessionId, messageId, toolCall, preview, signal) =>
        this.waitForUserApproval(sessionId, messageId, toolCall, preview, signal),
      waitForUserQuestion: (opts) => this.waitForUserQuestion(opts),
    };
  }

  private async executeRun(args: Parameters<typeof executeSessionRun>[1]): Promise<void> {
    return executeSessionRun(
      {
        db: this.db,
        toolHost: this.toolHost,
        activeRuns: this.activeRuns,
        pendingApprovals: this.pendingApprovals,
        pendingQuestions: this.pendingQuestions,
        isDisposed: () => this.disposed,
        runningSessionIds: () => this.runningSessionIds(),
        emit: (ev) => this.emit(ev),
        startRun: (sid, text) => this.startRun(sid, text),
      },
      args,
    );
  }



  private get branchHost(): SessionBranchHost {
    return {
      db: this.db,
      secrets: this.secrets,
      activeRuns: this.activeRuns,
      isDisposed: () => this.disposed,
      runningSessionIds: () => this.runningSessionIds(),
      resolveSessionExecutionTarget: (sessionId) => this.resolveSessionExecutionTarget(sessionId),
      launchAssistantStream: (args) => this.launchAssistantStream(args),
    };
  }

  private get automationHost(): AutomationSchedulerHost {
    return {
      db: this.db,
      secrets: this.secrets,
      activeRuns: this.activeRuns,
      runningSessionIds: () => this.runningSessionIds(),
      isDisposed: () => this.disposed,
      emitAutomationState: () => this.emitAutomationState(),
      startRun: (sessionId, rawContent, opts) => this.startRun(sessionId, rawContent, opts),
    };
  }

  async regenerate(sessionId: string, assistantMessageId: string) {
    return runRegenerate(this.branchHost, sessionId, assistantMessageId);
  }

  async editAndResend(sessionId: string, userMessageId: string, rawContent: string) {
    return runEditAndResend(this.branchHost, sessionId, userMessageId, rawContent);
  }

  async resumeInterrupted(sessionId: string, assistantMessageId?: string) {
    return runResumeInterrupted(this.branchHost, sessionId, assistantMessageId);
  }

  async autoResumeInterruptedSessions(): Promise<void> {
    return runAutoResumeInterruptedSessions(this.branchHost);
  }

  async blindVerify(sessionId: string, assistantMessageId: string): Promise<BlindVerificationRecord> {
    return runBlindVerification(
      {
        db: this.db,
        activeBlindVerifications: this.activeBlindVerifications,
        resolveSessionExecutionTarget: (sid) => this.resolveSessionExecutionTarget(sid),
        emit: (ev) => this.emit(ev),
      },
      sessionId,
      assistantMessageId,
    );
  }

  async compactSession(sessionId: string, focusHint?: string) {
    return runCompactSession(
      {
        db: this.db,
        secrets: this.secrets,
        activeRuns: this.activeRuns,
        runningSessionIds: () => this.runningSessionIds(),
      },
      sessionId,
      focusHint,
    );
  }

  async triggerAutomationNow(
    automationId: string,
    opts?: { scheduled?: boolean; nowMs?: number },
  ) {
    return runTriggerAutomationNow(this.automationHost, automationId, opts);
  }

  async tickDueAutomations(nowMs = Date.now()): Promise<number> {
    return runTickDueAutomations(this.automationHost, nowMs);
  }
}
