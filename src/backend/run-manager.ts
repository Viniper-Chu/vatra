import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { collectAncestorChain, resolveBranchView } from "../shared/branch-tree";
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
import { scanDiscoveredSkills } from "./extensions-store";
import {
  BackgroundJobManager,
  JOB_KILL_TOOL_DEF,
  JOB_LIST_TOOL_DEF,
  JOB_OUTPUT_TOOL_DEF,
  JOB_START_TOOL_DEF,
} from "./job-manager";
import type { SecretStore } from "./keychain";
import { isLoopbackUrl, probeConnectionStatus, resolveLocalPolicy, type ResolvedLocalPolicy } from "./local-qwen-probe";
import { executeMathDocManage, MATH_DOC_MANAGE_TOOL_DEF } from "./math-doc-engine";
import { executeMathGeneratePlot, MATH_GENERATE_PLOT_TOOL_DEF } from "./math-plot-engine";
import { executeMathSympySolve, MATH_SYMPY_SOLVE_TOOL_DEF } from "./math-solver";
import {
  callExternalMcpTool,
  closeStdioMcpSession,
  isReadOnlyExternalMcpTool,
  MCP_CALL_TOOL_DEF,
} from "./mcp-client";
import {
  buildClaudeStyleMemoryPrompt,
  executeMemoryManageTool,
  MEMORY_MANAGE_TOOL_DEF,
} from "./memory-store";
import { executeOfficeDocumentTool, OFFICE_DOCUMENT_TOOL_DEF } from "./office-doc-tools";
import { getProtocolAdapter } from "./providers";
import type { ToolSchemaDef } from "./providers/types";
import { SEARCH_QUESTION_BANK_TOOL_DEF, searchLocalQuestionBank } from "./question-bank";
import { executeShuyanqiaoOcrRepair, SHUYANQIAO_OCR_REPAIR_TOOL_DEF } from "./shuyanqiao-bridge";
import { DELEGATE_SUBAGENTS_TOOL_DEF, executeDelegateSubagents } from "./subagent-runner";
import {
  executeWebFetch,
  executeWebSearch,
  WEB_FETCH_TOOL_DEF,
  WEB_SEARCH_TOOL_DEF,
} from "./web-tools";
import {
  ASK_USER_QUESTION_TOOL_DEF,
  describeToolCall,
  ensureDefaultAgentWorkspace,
  ENTER_PLAN_MODE_TOOL_DEF,
  executeWorkspaceTool,
  EXIT_PLAN_MODE_TOOL_DEF,
  extractReferencedFiles,
  isHardBlockedDestructiveCommand,
  needsUserApproval,
  PUBLISH_ARTIFACT_TOOL_DEF,
  READ_ONLY_WORKSPACE_TOOL_DEFS,
  UPDATE_GOAL_STATE_TOOL_DEF,
  UPDATE_STEPS_TOOL_DEF,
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

export function microcompactStaleToolOutputs(
  messages: ChatMessage[],
  keepRecentAssistantTurns = 2,
  maxToolOutputChars = 1800,
): { messages: ChatMessage[]; compactedTools: number } {
  const assistantIndices: number[] = [];
  for (let i = 0; i < messages.length; i++) {
    if (messages[i]?.role === "assistant") {
      assistantIndices.push(i);
    }
  }
  if (keepRecentAssistantTurns >= assistantIndices.length) {
    return { messages, compactedTools: 0 };
  }
  const protectedSet = new Set(
    keepRecentAssistantTurns > 0 ? assistantIndices.slice(-keepRecentAssistantTurns) : [],
  );
  let compactedTools = 0;
  const nextMessages = messages.map((msg, idx) => {
    if (msg.role !== "assistant" || protectedSet.has(idx) || !msg.agentSteps || msg.agentSteps.length === 0) {
      return msg;
    }
    let msgChanged = false;
    const nextSteps = msg.agentSteps.map((step) => {
      if (!step.toolCalls || step.toolCalls.length === 0) return step;
      let stepChanged = false;
      const nextCalls = step.toolCalls.map((tc) => {
        if (typeof tc.output !== "string" || tc.output.length <= maxToolOutputChars) {
          return tc;
        }
        stepChanged = true;
        compactedTools++;
        const head = tc.output.slice(0, 900);
        const tail = tc.output.slice(-400);
        return {
          ...tc,
          output: `${head}\n...[历史工具输出已微压缩，原长 ${tc.output.length} 字符；如需最新全文可重新按行读取]...\n${tail}`,
        };
      });
      if (!stepChanged) return step;
      msgChanged = true;
      return { ...step, toolCalls: nextCalls };
    });
    return msgChanged ? { ...msg, agentSteps: nextSteps } : msg;
  });
  return {
    messages: compactedTools > 0 ? nextMessages : messages,
    compactedTools,
  };
}

export function deriveAutoTitle(text: string): string {
  const cleaned = text.replace(/^\/(plan|goal|grill-me|grill)\b\s*/iu, "").replace(/\s+/gu, " ").trim();
  const firstLine = cleaned || text.replace(/\s+/gu, " ").trim();
  if (!firstLine) return "新对话";
  return firstLine.length > 24 ? `${firstLine.slice(0, 24)}…` : firstLine;
}

function parseSlashPrefix(raw: string): { modeOverride?: WorkflowMode; cleanedContent: string } {
  const trimmed = raw.trim();
  const match = /^\/(plan|goal|grill-me|grill)(?=\s|$)([\s\S]*)$/iu.exec(trimmed);
  if (!match) {
    return { cleanedContent: trimmed };
  }
  const cmd = match[1].toLowerCase();
  const body = match[2].trim();
  if (cmd === "plan") {
    return {
      modeOverride: "plan",
      cleanedContent: body || "请先对当前问题或工作区只读勘察并产出分步执行方案，交给我确认后再落地。",
    };
  }
  if (cmd === "goal") {
    return {
      modeOverride: "goal",
      cleanedContent: body || "请明确验收清单并在工作区内持续推进和验证，直到达成目标。",
    };
  }
  return {
    modeOverride: "grill",
    cleanedContent: body || "请通过结构化提问帮我澄清当前任务的核心需求、约束与边界取舍。",
  };
}

function normalizeIncomingQuestions(rawArgs: Record<string, unknown>): {
  title?: string;
  questions: UserQuestionItem[];
} {
  const title = typeof rawArgs.title === "string" && rawArgs.title.trim() ? rawArgs.title.trim() : undefined;
  const rawList = Array.isArray(rawArgs.questions) ? rawArgs.questions : [];
  const questions: UserQuestionItem[] = rawList.slice(0, 4).map((item, qIdx) => {
    const rec = item && typeof item === "object" ? (item as Record<string, unknown>) : {};
    const qId = typeof rec.id === "string" && rec.id.trim() ? rec.id.trim() : `q_${qIdx + 1}`;
    const header = typeof rec.header === "string" && rec.header.trim() ? rec.header.trim() : undefined;
    const questionText =
      typeof rec.question === "string" && rec.question.trim()
        ? rec.question.trim()
        : `请确认第 ${qIdx + 1} 项选择`;
    const rawOpts = Array.isArray(rec.options) ? rec.options : [];
    const options = rawOpts.slice(0, 5).map((opt, oIdx) => {
      const o = opt && typeof opt === "object" ? (opt as Record<string, unknown>) : {};
      return {
        id: typeof o.id === "string" && o.id.trim() ? o.id.trim() : `opt_${oIdx + 1}`,
        label: typeof o.label === "string" && o.label.trim() ? o.label.trim() : `选项 ${oIdx + 1}`,
        ...(typeof o.description === "string" && o.description.trim()
          ? { description: o.description.trim() }
          : {}),
        ...(o.recommended ? { recommended: true } : {}),
      };
    });
    while (options.length < 2) {
      options.push({
        id: `opt_${options.length + 1}`,
        label: options.length === 0 ? "采用推荐方案" : "由我补充说明",
      });
    }
    return {
      id: qId,
      ...(header ? { header } : {}),
      question: questionText,
      multiSelect: Boolean(rec.multiSelect),
      allowCustom: rec.allowCustom === undefined ? true : Boolean(rec.allowCustom),
      options,
    };
  });

  if (questions.length === 0) {
    questions.push({
      id: "q_1",
      header: "方向确认",
      question: "请确认接下来希望优先推进的处理方式：",
      multiSelect: false,
      allowCustom: true,
      options: [
        { id: "opt_1", label: "按推荐默认路径推进", recommended: true },
        { id: "opt_2", label: "我补充更具体的约束说明" },
      ],
    });
  }
  return { title, questions };
}

function normalizeIncomingSteps(
  rawArgs: Record<string, unknown>,
  previous?: TaskStepItem[],
): TaskStepItem[] {
  const rawSteps = Array.isArray(rawArgs.steps) ? rawArgs.steps : [];
  const validStatuses = new Set<TaskStepStatus>(["pending", "in_progress", "done", "skipped", "failed"]);
  const out: TaskStepItem[] = [];
  for (let i = 0; i < rawSteps.length && out.length < 12; i++) {
    const item = rawSteps[i];
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const rawTitle = typeof rec.title === "string" ? rec.title.trim() : "";
    const cleanedTitle = rawTitle
      .replace(/^(?:\d+[.、)）]\s*|step\s*\d+[:：.\-\s]*|步骤[一二三四五六七八九十\d]+[:：.\-\s]*)/iu, "")
      .trim();
    const title = cleanedTitle || `步骤 ${out.length + 1}`;
    const statusRaw = typeof rec.status === "string" ? rec.status.trim() : "pending";
    const status: TaskStepStatus = validStatuses.has(statusRaw as TaskStepStatus)
      ? (statusRaw as TaskStepStatus)
      : "pending";
    const id =
      typeof rec.id === "string" && rec.id.trim()
        ? rec.id.trim()
        : previous?.[out.length]?.id ?? `step_${out.length + 1}`;
    out.push({ id, title, status });
  }
  return out;
}

interface PendingApprovalEntry {
  approval: PendingToolApproval;
  resolve: (decision: ApprovalDecision) => void;
}

interface PendingQuestionEntry {
  question: PendingUserQuestion;
  assistantMessage: ChatMessage;
  resolve: (record: CompletedQuestionRecord) => void;
  abortResolve: () => void;
}

interface ActiveRun {
  runId: string;
  sessionId: string;
  assistantMessageId: string;
  controller: AbortController;
  steerRequested: boolean;
  donePromise: Promise<void>;
}

const INTERRUPTED_CONTINUE_PROMPT =
  "上一条回答在生成中途中断，请紧接上文末尾直接续写剩余部分，不要重复已经输出的内容。";

const MAX_AGENT_STEPS = 32;
const MAX_PLAN_STEPS = 10;
const MAX_GOAL_ITERATIONS = 3;

export function extractInitialStepsFromPlanText(planText: string): TaskStepItem[] {
  const lines = String(planText ?? "").split(/\r?\n/u);
  const titles: string[] = [];
  const seen = new Set<string>();
  for (const line of lines) {
    const indentMatch = /^\s*/u.exec(line);
    const indentLen = indentMatch ? indentMatch[0].length : 0;
    if (indentLen > 2) continue;
    const itemMatch = /^\s*(?:\d{1,2}[.、)）]|[-*]\s*\[[ xX]\])\s+(.+)$/u.exec(line);
    if (!itemMatch) continue;
    let raw = itemMatch[1]
      .replace(/\*\*([^*]+)\*\*/gu, "$1")
      .replace(/__([^_]+)__/gu, "$1")
      .replace(/`([^`]+)`/gu, "$1")
      .replace(/\[([^\]]+)\]\([^)]+\)/gu, "$1")
      .replace(/^[:：\-\s]+/u, "")
      .trim();
    if (!raw || raw.length < 2) continue;
    if (raw.length > 60) raw = `${raw.slice(0, 58)}…`;
    if (seen.has(raw)) continue;
    seen.add(raw);
    titles.push(raw);
    if (titles.length >= 10) break;
  }
  if (titles.length < 2) return [];
  return titles.map((title, idx) => ({
    id: `step_${idx + 1}`,
    title,
    status: idx === 0 ? "in_progress" : "pending",
  }));
}

function buildChecklistProgressNote(steps?: TaskStepItem[]): string {
  if (!steps || steps.length === 0) return "";
  const doneCount = steps.filter((s) => s.status === "done" || s.status === "skipped").length;
  const current = steps.find((s) => s.status === "in_progress") ?? steps.find((s) => s.status === "pending");
  const pendingList = steps.filter((s) => s.status === "pending");
  if (!current && pendingList.length === 0) return "";
  const parts = [`已完成 ${doneCount}/${steps.length} 步`];
  if (current) parts.push(`当前执行：${current.title}`);
  if (pendingList.length > 0) {
    parts.push(`待执行：${pendingList.slice(0, 3).map((s) => s.title).join("、")}`);
  }
  return `\n\n[分步表单进度提醒：${parts.join(" | ")} — 完成本步或转入下一步时请调用 update_steps 更新表单状态]`;
}

function buildIncompleteStepsNudgePrompt(steps: TaskStepItem[]): string {
  const pending = steps.filter((s) => s.status === "pending" || s.status === "in_progress");
  const pendingNames = pending
    .slice(0, 5)
    .map((s) => `「${s.title}」(${s.status})`)
    .join("、");
  return `[系统分步执行校验] 当前分步表单中尚有未收口步骤：${pendingNames}。请不要提前结束回答，继续依次推进并执行剩余步骤；全部核验完成后请调用 update_steps 将步骤全部标为 done（或确不适用标为 skipped），然后再给出最终总结。`;
}

type LinearContinuationSegment =
  | { kind: "agent_step"; step: AgentStepRecord }
  | { kind: "nudge_exchange"; assistantText: string; userNudge: string };

function buildLinearContinuationMessages(
  frozenHistory: ChatMessage[],
  assistantTemplate: ChatMessage,
  segments: LinearContinuationSegment[],
): ChatMessage[] {
  if (segments.length === 0) return frozenHistory;
  const out: ChatMessage[] = [...frozenHistory];
  let agentBuf: AgentStepRecord[] = [];
  const flushAgentBuf = (suffix: string) => {
    if (agentBuf.length === 0) return;
    out.push({
      ...assistantTemplate,
      id: `${assistantTemplate.id}_seg_${suffix}`,
      content: "",
      reasoningRaw: "",
      agentSteps: agentBuf,
    });
    agentBuf = [];
  };
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    if (seg.kind === "agent_step") {
      agentBuf.push(seg.step);
    } else {
      flushAgentBuf(String(i));
      out.push({
        ...assistantTemplate,
        id: `${assistantTemplate.id}_nudge_a_${i}`,
        content: seg.assistantText.trim() || "已完成阶段性推进，准备继续下一步。",
        reasoningRaw: "",
        agentSteps: undefined,
      });
      out.push({
        id: `${assistantTemplate.id}_nudge_u_${i}`,
        sessionId: assistantTemplate.sessionId,
        parentId: assistantTemplate.id,
        role: "user",
        content: seg.userNudge,
        reasoningRaw: "",
        thinkingSegments: [],
        toolCalls: [],
        status: "completed",
        createdAt: Date.now(),
        updatedAt: Date.now(),
      });
    }
  }
  flushAgentBuf("tail");
  return out;
}

function extractLastBoxed(text: string): string | null {
  const idx = text.lastIndexOf("\\boxed{");
  if (idx < 0) return null;
  let depth = 0;
  let start = idx + "\\boxed{".length;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (ch === "{") depth++;
    else if (ch === "}") {
      if (depth === 0) return text.slice(start, i).trim();
      depth--;
    }
  }
  return null;
}

function extractConclusionCandidate(text: string): string | null {
  const boxed = extractLastBoxed(text);
  if (boxed) return boxed;

  const lines = text
    .split(/\r?\n/u)
    .map((l) => l.trim())
    .filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i];
    const m = /(?:结论|最终答案|答案|最大值|最小值|解集|取值范围|故)[^：:=]*[：:=]\s*(.+)$/u.exec(line);
    if (m && m[1]?.trim()) {
      return m[1].trim().replace(/[。；.;]+$/u, "");
    }
  }

  const mathMatches = [...text.matchAll(/\$\$([^$]+)\$\$|\$([^$\n]+)\$/gu)];
  const lastMath = mathMatches.at(-1);
  if (lastMath) {
    return (lastMath[1] || lastMath[2] || "").trim();
  }
  return null;
}

function normalizeComparableAnswer(raw: string): string {
  return raw
    .replace(/\$+/gu, "")
    .replace(/\\(left|right|mathrm|text|displaystyle)/gu, "")
    .replace(/\\dfrac/gu, "\\frac")
    .replace(/\s+/gu, "")
    .toLowerCase();
}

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

    const { referencedFiles, contextBlock } = extractReferencedFiles(
      session.effectiveWorkspaceDir,
      parsedSlash.cleanedContent,
    );

    const now = Date.now();
    const userMessage: ChatMessage = {
      id: `msg_${randomUUID()}`,
      sessionId,
      parentId: parentLeafId,
      role: "user",
      content: trimmed,
      ...(opts?.quotedText?.trim() ? { quotedText: opts.quotedText.trim() } : {}),
      referencedFiles,
      ...(contextBlock ? { referencedContextBlock: contextBlock } : {}),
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
      parsedSlash.cleanedContent !== trimmed
        ? { ...userMessage, content: parsedSlash.cleanedContent }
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
      shouldAutoRenameFrom: allMessages.length === 0 ? parsedSlash.cleanedContent : undefined,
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

  private waitForUserQuestion(opts: {
    sessionId: string;
    assistantMessage: ChatMessage;
    call: { id: string; argsJson: string };
    signal: AbortSignal;
  }): Promise<AgentStepRecord["toolCalls"][number]> {
    const { sessionId, assistantMessage, call, signal } = opts;
    const rawArgs = safeParseToolJson(call.argsJson);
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

  private executePublishArtifactCall(opts: {
    sessionId: string;
    assistantMessage: ChatMessage;
    workflowMode: WorkflowMode;
    call: { id: string; argsJson: string };
    maybeFlush: (force?: boolean) => void;
    onPublished?: (artifact: WorkbenchArtifact) => void;
  }): AgentStepRecord["toolCalls"][number] {
    const { sessionId, assistantMessage, workflowMode, call, maybeFlush, onPublished } = opts;
    const raw = safeParseToolJson(call.argsJson);
    const kindRaw = String(raw.kind ?? "markdown");
    const kind: ArtifactKind =
      kindRaw === "latex" || kindRaw === "math-canvas" || kindRaw === "svg" || kindRaw === "plan"
        ? kindRaw
        : "markdown";
    const title = typeof raw.title === "string" && raw.title.trim() ? raw.title.trim() : "工作台内容";
    const content = typeof raw.content === "string" ? raw.content : "";
    const awaitApproval =
      kind === "plan" ? raw.awaitApproval === true || workflowMode === "plan" : false;
    const mathSpec =
      kind === "math-canvas" && raw.mathSpec && typeof raw.mathSpec === "object"
        ? (raw.mathSpec as MathCanvasSpec)
        : undefined;

    const artifact = this.db.upsertArtifact({
      ...(typeof raw.id === "string" && raw.id.trim() ? { id: raw.id.trim() } : {}),
      sessionId,
      messageId: assistantMessage.id,
      kind,
      title,
      content,
      meta: {
        ...(awaitApproval ? { approvalStatus: "awaiting_approval" } : {}),
        ...(mathSpec ? { mathSpec } : {}),
      },
    });
    const prevIds = assistantMessage.artifactIds ?? [];
    if (!prevIds.includes(artifact.id)) {
      assistantMessage.artifactIds = [...prevIds, artifact.id];
      maybeFlush(true);
    }
    this.emit({
      type: "artifact.upserted",
      sessionId,
      messageId: assistantMessage.id,
      artifact,
    });
    onPublished?.(artifact);
    return {
      id: call.id,
      name: "publish_artifact",
      argsJson: call.argsJson,
      output: JSON.stringify({
        ok: true,
        artifactId: artifact.id,
        kind: artifact.kind,
        title: artifact.title,
        approvalStatus: artifact.meta.approvalStatus,
      }),
    };
  }

  private executeUpdateGoalCall(opts: {
    sessionId: string;
    currentGoal: SessionGoalState;
    call: { id: string; argsJson: string };
    onGoalChange: (next: SessionGoalState) => void;
  }): AgentStepRecord["toolCalls"][number] {
    const { sessionId, currentGoal, call, onGoalChange } = opts;
    const raw = safeParseToolJson(call.argsJson);
    const statusRaw = String(raw.status ?? currentGoal.status);
    const status: SessionGoalState["status"] =
      statusRaw === "verifying" ||
      statusRaw === "achieved" ||
      statusRaw === "paused" ||
      statusRaw === "failed" ||
      statusRaw === "active"
        ? statusRaw
        : currentGoal.status;
    const criteriaList: GoalCriterionItem[] = Array.isArray(raw.criteria)
      ? raw.criteria.map((c, idx) => {
          const item = c && typeof c === "object" ? (c as Record<string, unknown>) : {};
          const stRaw = String(item.status ?? "pending");
          const st: GoalCriterionItem["status"] =
            stRaw === "in_progress" || stRaw === "passed" || stRaw === "failed" || stRaw === "pending"
              ? stRaw
              : "pending";
          return {
            id: typeof item.id === "string" && item.id.trim() ? item.id.trim() : `c_${idx + 1}`,
            title:
              typeof item.title === "string" && item.title.trim()
                ? item.title.trim()
                : `验收项 ${idx + 1}`,
            status: st,
            ...(typeof item.evidence === "string" && item.evidence.trim()
              ? { evidence: item.evidence.trim() }
              : {}),
          };
        })
      : currentGoal.criteria;

    const nextGoal: SessionGoalState = {
      ...currentGoal,
      objective:
        typeof raw.objective === "string" && raw.objective.trim()
          ? raw.objective.trim()
          : currentGoal.objective,
      status,
      criteria: criteriaList,
      ...(typeof raw.summary === "string" ? { summary: raw.summary.trim() } : {}),
      updatedAt: Date.now(),
    };
    const updated = this.db.updateSessionGoalState(sessionId, nextGoal, this.runningSessionIds());
    onGoalChange(nextGoal);
    this.emit({
      type: "goal.updated",
      sessionId,
      goalState: nextGoal,
      workflowMode: updated?.workflowMode ?? "goal",
    });
    return {
      id: call.id,
      name: "update_goal_state",
      argsJson: call.argsJson,
      output: JSON.stringify(nextGoal),
    };
  }

  private executeUpdateStepsCall(opts: {
    sessionId: string;
    assistantMessage: ChatMessage;
    call: { id: string; argsJson: string };
    maybeFlush: (force?: boolean) => void;
  }): AgentStepRecord["toolCalls"][number] {
    const { sessionId, assistantMessage, call, maybeFlush } = opts;
    const raw = safeParseToolJson(call.argsJson);
    const nextSteps = normalizeIncomingSteps(raw, assistantMessage.taskSteps);
    if (nextSteps.length > 0) {
      assistantMessage.taskSteps = nextSteps;
      this.emit({
        type: "steps.updated",
        sessionId,
        messageId: assistantMessage.id,
        steps: nextSteps,
      });
      maybeFlush(true);
    }
    return {
      id: call.id,
      name: "update_steps",
      argsJson: call.argsJson,
      output: JSON.stringify({
        ok: true,
        total: nextSteps.length,
        done: nextSteps.filter((s) => s.status === "done").length,
        inProgress: nextSteps.filter((s) => s.status === "in_progress").length,
      }),
    };
  }

  private buildStage4RuntimeContext(
    boundWorkspaceRoot: string | null,
    agentCwd: string,
    projectId?: string | null,
    projectCustomInstructions?: string,
  ): {
    extraSystemPrompt?: string;
    stage4ReadOnlyTools: ToolSchemaDef[];
    stage4AllTools: ToolSchemaDef[];
    mcpServers: McpServerConfig[];
  } {
    const promptBlocks: string[] = [];
    const memoryAndRules = buildClaudeStyleMemoryPrompt({
      dataDir: this.db.dataDir,
      workspaceRoot: boundWorkspaceRoot,
      projectId,
      projectCustomInstructions,
    });
    if (memoryAndRules) promptBlocks.push(memoryAndRules);

    promptBlocks.push(
      boundWorkspaceRoot
        ? `[当前工作环境]\n已绑定工作目录：${boundWorkspaceRoot}\n可执行文件读写搜索（list_files / search_text / read_file / write_file / edit_file）与 zsh 终端命令（run_command）。`
        : `[当前默认 Agent 工作目录]\n尚未绑定指定项目目录，默认终端与文件工作区位于：${agentCwd}\n你依然具备完整通用 Agent 能力：可读取本机文件/技能（read_file）、执行截屏/脚本/CLI 等命令（run_command）、联网搜索与抓网页（web_search / web_fetch），并在权限网关授权下完成各类非数学与日常桌面任务。`,
    );

    const allEnabledSkills = scanDiscoveredSkills(this.db, boundWorkspaceRoot)
      .filter((s) => s.enabled)
      .sort((a, b) => {
        const rank = { workspace: 0, builtin: 1, user: 2 } as const;
        return rank[a.scope] - rank[b.scope];
      });
    const coreSkills = allEnabledSkills.filter((s) => !/^lark-/iu.test(s.name));
    const larkSkills = allEnabledSkills.filter((s) => /^lark-/iu.test(s.name));
    const larkPreferredOrder = ["lark-doc", "lark-sheets", "lark-drive", "lark-im", "lark-calendar", "lark-base"];
    const sortedLark = [...larkSkills].sort((a, b) => {
      const ia = larkPreferredOrder.indexOf(a.name);
      const ib = larkPreferredOrder.indexOf(b.name);
      return (ia >= 0 ? ia : 99) - (ib >= 0 ? ib : 99);
    });
    const enabledSkills = [...coreSkills, ...sortedLark.slice(0, 6)].slice(0, 28);

    if (enabledSkills.length > 0) {
      const skillLines = enabledSkills.map(
        (s) => `- **${s.name}** (${s.scope}) [SKILL.md: ${s.filePath}]: ${s.description.slice(0, 140)}`,
      );
      if (larkSkills.length > 6) {
        skillLines.push(
          `- （另有 ${larkSkills.length - 6} 项飞书 Lark 专项技能位于 ~/.agents/skills/，如需飞书集成可按名称 read_file 对应目录）`,
        );
      }
      promptBlocks.push(
        `[已激活技能清单（遇对应场景可直接用 read_file 读取 SKILL.md 按指引执行）]\n${skillLines.join("\n")}`,
      );
    }

    const settings = this.db.getSettings();
    const mcpServers = this.db.listMcpServers();
    const stage4ReadOnlyTools: ToolSchemaDef[] = [
      WEB_SEARCH_TOOL_DEF,
      WEB_FETCH_TOOL_DEF,
      DELEGATE_SUBAGENTS_TOOL_DEF,
      JOB_LIST_TOOL_DEF,
      JOB_OUTPUT_TOOL_DEF,
    ];
    const stage4AllTools: ToolSchemaDef[] = [
      WEB_SEARCH_TOOL_DEF,
      WEB_FETCH_TOOL_DEF,
      DELEGATE_SUBAGENTS_TOOL_DEF,
      JOB_START_TOOL_DEF,
      JOB_LIST_TOOL_DEF,
      JOB_OUTPUT_TOOL_DEF,
      JOB_KILL_TOOL_DEF,
    ];

    const mathSolverOn = mcpServers.some(
      (s) => s.builtinId === "vatre-math-solver" && s.enabled,
    );
    if (mathSolverOn) {
      stage4ReadOnlyTools.push(MATH_SYMPY_SOLVE_TOOL_DEF);
      stage4AllTools.push(MATH_SYMPY_SOLVE_TOOL_DEF, MATH_GENERATE_PLOT_TOOL_DEF);
    }

    const mathDocOn = mcpServers.some(
      (s) => s.builtinId === "vatre-math-doc" && s.enabled,
    );
    if (mathDocOn) {
      stage4AllTools.push(MATH_DOC_MANAGE_TOOL_DEF, OFFICE_DOCUMENT_TOOL_DEF);
    } else {
      // 通用办公文档读写转换对所有对话保持可用
      stage4AllTools.push(OFFICE_DOCUMENT_TOOL_DEF);
    }

    const shuyanqiaoOn = mcpServers.some(
      (s) => s.builtinId === "vatre-shuyanqiao" && s.enabled,
    );
    if (shuyanqiaoOn) {
      stage4AllTools.push(SHUYANQIAO_OCR_REPAIR_TOOL_DEF);
    }

    const questionBankOn = mcpServers.some(
      (s) => s.builtinId === "vatre-question-bank" && s.enabled,
    );
    const hasSearchDirs = settings.questionBankDirs.length > 0 || Boolean(boundWorkspaceRoot);
    if (questionBankOn && hasSearchDirs) {
      stage4ReadOnlyTools.push(SEARCH_QUESTION_BANK_TOOL_DEF);
      stage4AllTools.push(SEARCH_QUESTION_BANK_TOOL_DEF);
    }

    const readyExternalMcps = mcpServers.filter(
      (s) => s.transport !== "builtin" && s.enabled && s.toolNames.length > 0,
    );
    if (readyExternalMcps.length > 0) {
      stage4AllTools.push(MCP_CALL_TOOL_DEF);
      const mcpLines = readyExternalMcps.map(
        (s) => `- 服务 ID \`${s.id}\`（${s.name}）：暴露工具 ${s.toolNames.join("、")}`,
      );
      promptBlocks.push(`[已就绪外部 MCP 服务]\n${mcpLines.join("\n")}`);
    }

    promptBlocks.push(
      [
        "[自适应分步表单与长输出落地准则]",
        "- 1～2 步即可直接解答的简单提问或寒暄，直接给出答案，不要调用 update_steps；",
        "- 遇到需要 3 步及以上的复杂任务（如多步数学推导与 SymPy 验算、跨文件阅读编辑、图像/题库对照、讲义排版配图或系统排查），请在第 1 步先调用 update_steps 建立 2 至 10 步进度表单（第 1 步设为 in_progress，其余 pending），即使当前模型每次仅允许单工具调用也先建表，随后按表单逐步调用工具并在推进每一步时更新 update_steps（in_progress -> done）；",
        "- 参考 DSH 分段落地实践：编写长文档、讲义或长脚本时优先分段写入并读回末尾核对，防止单步截断；",
        "- 若回答涉及工作区生成或保存的图片与文件，请在正文中给出合法 Markdown 链接或图片语法（如 `![图注](相对路径或绝对路径)`、`[文件名](相对路径或绝对路径)`），前端将自动提供内嵌浏览、点击放大、工作台预览与访达定位。",
      ].join("\n"),
    );

    return {
      extraSystemPrompt: promptBlocks.length > 0 ? promptBlocks.join("\n\n") : undefined,
      stage4ReadOnlyTools,
      stage4AllTools,
      mcpServers,
    };
  }

  private async executeStage4ToolCall(opts: {
    sessionId: string;
    assistantMessage: ChatMessage;
    agentWorkspaceRoot: string;
    boundWorkspaceRoot: string | null;
    readOnlyWorkspace?: boolean;
    collector?: TurnCheckpointCollector;
    call: { id: string; name: ExecutableToolName; argsJson: string };
    controller: AbortController;
    maybeFlush: (force?: boolean) => void;
    onPublished?: (artifact: WorkbenchArtifact) => void;
  }): Promise<AgentStepRecord["toolCalls"][number]> {
    const {
      sessionId,
      assistantMessage,
      agentWorkspaceRoot,
      boundWorkspaceRoot,
      readOnlyWorkspace,
      collector,
      call,
      controller,
      maybeFlush,
      onPublished,
    } = opts;
    const args = safeParseToolJson(call.argsJson);
    const isExternalMcp = call.name === "mcp_call_tool";
    const actionTag = String(args.action ?? "");
    const title =
      call.name === "math_sympy_solve"
        ? `SymPy 符号验算（${String(args.operation ?? "simplify")}）`
        : call.name === "math_generate_plot"
          ? `SymPy 矢量配图（${String(args.mode ?? "function_2d")}）`
          : call.name === "math_doc_manage"
            ? `数学讲义排版引擎（${actionTag || "lint_typography"}）`
            : call.name === "office_document_tool"
              ? `办公文档与表格工具（${actionTag || "inspect"}）`
              : call.name === "shuyanqiao_ocr_repair"
                ? `数研桥 18765 对照修复（${actionTag || "health"}）`
                : call.name === "delegate_subagents"
                  ? `多子智能体协同（${Array.isArray(args.tasks) ? args.tasks.length : 0} 个角色）`
                  : call.name === "job_start"
                    ? `启动后台进程 ${String(args.command ?? "").slice(0, 32)}`
                    : call.name === "job_list"
                      ? "列出托管后台进程"
                      : call.name === "job_output"
                        ? `查看后台进程输出 (${String(args.jobId ?? "")})`
                        : call.name === "job_kill"
                          ? `终止后台进程 (${String(args.jobId ?? "")})`
                          : call.name === "search_question_bank"
                            ? `检索本地题库「${String(args.query ?? "").slice(0, 24)}」`
                            : call.name === "web_search"
                              ? `联网搜索「${String(args.query ?? "").slice(0, 24)}」`
                              : call.name === "web_fetch"
                                ? `抓取网页 ${String(args.url ?? "").slice(0, 42)}`
                                : `调用 MCP 工具 ${String(args.toolName ?? "")}`;

    const isJobMutating = call.name === "job_start" || call.name === "job_kill";
    const externalInspectSchema = isExternalMcp && Boolean(args.inspectSchema);
    const externalMcpRiskLevel: "read" | "command" =
      isExternalMcp && isReadOnlyExternalMcpTool(String(args.toolName ?? ""), externalInspectSchema)
        ? "read"
        : "command";
    const stage4FilePath =
      call.name === "math_doc_manage" ||
      call.name === "office_document_tool" ||
      call.name === "shuyanqiao_ocr_repair"
        ? String(args.filePath ?? args.outputPath ?? "").trim()
        : call.name === "math_generate_plot"
          ? String(args.outputPath ?? args.slug ?? "").trim()
          : "";
    const record: ToolCallRecord = {
      id: call.id,
      name: call.name,
      argsJson: call.argsJson,
      title,
      target:
        call.name === "math_sympy_solve"
          ? String(args.expression ?? "").slice(0, 60)
          : call.name === "math_generate_plot" || call.name === "math_doc_manage"
            ? String(args.title ?? args.slug ?? args.filePath ?? "").slice(0, 60)
            : call.name === "office_document_tool" || call.name === "shuyanqiao_ocr_repair"
              ? String(args.filePath ?? args.outputPath ?? actionTag).slice(0, 60)
              : call.name === "delegate_subagents"
                ? String(args.mode ?? "parallel")
                : call.name === "job_start"
                  ? String(args.command ?? "").slice(0, 80)
                  : call.name === "job_list" || call.name === "job_output" || call.name === "job_kill"
                    ? String(args.jobId ?? "all").slice(0, 60)
                    : call.name === "search_question_bank" || call.name === "web_search"
                      ? String(args.query ?? "").slice(0, 60)
                      : call.name === "web_fetch"
                        ? String(args.url ?? "").slice(0, 80)
                        : `${String(args.serverId ?? "")}:${String(args.toolName ?? "")}`,
      ...(stage4FilePath ? { filePath: stage4FilePath } : {}),
      ...(call.name === "search_question_bank" || call.name === "web_search"
        ? { searchQuery: String(args.query ?? "").slice(0, 80) }
        : {}),
      riskLevel: isJobMutating
        ? "command"
        : isExternalMcp
          ? externalMcpRiskLevel
          : call.name === "math_generate_plot" ||
              (call.name === "math_doc_manage" && actionTag !== "lint_typography") ||
              (call.name === "office_document_tool" &&
                (actionTag === "create_pdf" ||
                  actionTag === "create_docx" ||
                  actionTag === "create_xlsx" ||
                  actionTag === "create_pptx"))
            ? "write"
            : "read",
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

    if (isExternalMcp || isJobMutating) {
      const latestSession = this.db.getSessionSummary(sessionId, this.runningSessionIds());
      const permMode = latestSession?.permissionMode ?? "ask";
      const approvedCats = this.sessionApprovedCategories.get(sessionId);
      const jobCmd = call.name === "job_start" ? String(args.command ?? "") : undefined;
      if (jobCmd && isHardBlockedDestructiveCommand(jobCmd)) {
        record.status = "denied";
        record.isError = true;
        record.output = `安全拦截：命令「${jobCmd}」属于高危破坏性操作，禁止后台启动。`;
        record.endedAt = Date.now();
        this.emit({
          type: "tool.completed",
          sessionId,
          messageId: assistantMessage.id,
          toolCall: { ...record },
        });
        return {
          id: call.id,
          name: call.name,
          argsJson: call.argsJson,
          output: record.output,
          isError: true,
        };
      }
      const gateRiskLevel = isJobMutating ? "command" : externalMcpRiskLevel;
      if (needsUserApproval(permMode, gateRiskLevel, jobCmd, approvedCats)) {
        record.status = "awaiting_approval";
        this.emit({
          type: "tool.started",
          sessionId,
          messageId: assistantMessage.id,
          toolCall: { ...record },
        });
        maybeFlush(true);
        const approvalDesc = isJobMutating
          ? call.name === "job_start"
            ? `启动后台进程：\n工作目录：${agentWorkspaceRoot}\n命令：${String(args.command ?? "")}`
            : `终止后台进程：${String(args.jobId ?? "")}`
          : `MCP 服务：${String(args.serverId ?? "")}\n工具名：${String(args.toolName ?? "")}\n参数：\n${JSON.stringify(args.arguments ?? {}, null, 2)}`;
        const decision = await this.waitForUserApproval(
          sessionId,
          assistantMessage.id,
          record,
          approvalDesc,
          controller.signal,
        );
        if (controller.signal.aborted) {
          throw new DOMException("Aborted", "AbortError");
        }
        if (decision === "deny") {
          record.status = "denied";
          record.isError = true;
          record.output = isJobMutating ? "用户拒绝执行后台进程管理操作。" : "用户拒绝执行外部 MCP 工具调用。";
          record.endedAt = Date.now();
          this.emit({
            type: "tool.completed",
            sessionId,
            messageId: assistantMessage.id,
            toolCall: { ...record },
          });
          return {
            id: call.id,
            name: call.name,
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
          set.add("command");
        }
        record.status = "running";
        this.emit({
          type: "tool.started",
          sessionId,
          messageId: assistantMessage.id,
          toolCall: { ...record },
        });
      }
    }

    const pushArtifactToWorkbench = (input: {
      kind: ArtifactKind;
      title: string;
      content: string;
      meta?: Record<string, unknown>;
    }) => {
      const artifact = this.db.upsertArtifact({
        sessionId,
        messageId: assistantMessage.id,
        kind: input.kind,
        title: input.title,
        content: input.content,
        meta: input.meta,
      });
      const prevIds = assistantMessage.artifactIds ?? [];
      if (!prevIds.includes(artifact.id)) {
        assistantMessage.artifactIds = [...prevIds, artifact.id];
      }
      this.emit({
        type: "artifact.upserted",
        sessionId,
        messageId: assistantMessage.id,
        artifact,
      });
      onPublished?.(artifact);
    };

    let execRes: { output: string; isError?: boolean };
    if (call.name === "math_sympy_solve") {
      execRes = await executeMathSympySolve(args, controller.signal);
    } else if (call.name === "math_generate_plot") {
      const plotRes = await executeMathGeneratePlot({
        workspaceRoot: agentWorkspaceRoot,
        args,
        signal: controller.signal,
      });
      execRes = { output: plotRes.output, isError: !plotRes.ok };
      if (plotRes.ok && plotRes.svgContent) {
        pushArtifactToWorkbench({
          kind: "svg",
          title: plotRes.title || "数学矢量配图",
          content: plotRes.svgContent,
          meta: {
            ...(plotRes.pngPath ? { filePath: plotRes.pngPath } : plotRes.svgPath ? { filePath: plotRes.svgPath } : {}),
          },
        });
      }
    } else if (call.name === "math_doc_manage") {
      const docRes = await executeMathDocManage({
        dataDir: this.db.dataDir,
        workspaceRoot: agentWorkspaceRoot,
        args,
        signal: controller.signal,
      });
      execRes = { output: docRes.output, isError: !docRes.ok };
      if (docRes.ok && docRes.docBundle) {
        const firstEd = docRes.docBundle.editions[0];
        pushArtifactToWorkbench({
          kind: "doc-bundle",
          title: docRes.bundleTitle || "师生双版讲义",
          content: docRes.output,
          meta: {
            filePath: firstEd?.pdfPath || firstEd?.docxPath,
            docBundle: docRes.docBundle,
          },
        });
      }
    } else if (call.name === "office_document_tool") {
      const offRes = await executeOfficeDocumentTool({
        workspaceRoot: agentWorkspaceRoot,
        args,
        signal: controller.signal,
      });
      execRes = { output: offRes.output, isError: !offRes.ok };
      if (offRes.ok && offRes.docBundle) {
        const firstEd = offRes.docBundle.editions[0];
        pushArtifactToWorkbench({
          kind: "doc-bundle",
          title: offRes.bundleTitle || "文档与表格审校",
          content: offRes.docBundle.tableMarkdown || offRes.output,
          meta: {
            filePath: firstEd?.pdfPath || firstEd?.xlsxPath,
            docBundle: offRes.docBundle,
          },
        });
      }
    } else if (call.name === "shuyanqiao_ocr_repair") {
      const shuyanServer = this.db.listMcpServers().find((s) => s.builtinId === "vatre-shuyanqiao");
      const ocrRes = await executeShuyanqiaoOcrRepair({
        workspaceRoot: agentWorkspaceRoot,
        endpointUrl: shuyanServer?.url,
        args,
        signal: controller.signal,
      });
      execRes = { output: ocrRes.output, isError: !ocrRes.ok };
      if (ocrRes.ok && ocrRes.ocrRepair) {
        pushArtifactToWorkbench({
          kind: "ocr-repair",
          title: ocrRes.artifactTitle || "数研桥公式对照修复",
          content: ocrRes.ocrRepair.repairedText,
          meta: {
            filePath: ocrRes.ocrRepair.cropImagePath || ocrRes.ocrRepair.sourcePath,
            ocrRepair: ocrRes.ocrRepair,
          },
        });
      }
    } else if (call.name === "delegate_subagents") {
      const target = await this.resolveSessionExecutionTarget(sessionId);
      const usePlanner = Boolean(readOnlyWorkspace && target.session.dualModelEnabled);
      const subConn = usePlanner ? target.plannerConnection : target.connection;
      const subApiKey = usePlanner ? target.plannerApiKey : target.apiKey;
      const subModelId = usePlanner
        ? target.session.plannerModelId
        : target.session.dualModelEnabled
          ? target.session.executorModelId
          : target.session.modelId;
      const subEffort = usePlanner
        ? target.session.plannerReasoningEffort
        : target.session.dualModelEnabled
          ? target.session.executorReasoningEffort
          : target.session.reasoningEffort;
      const subApproved = this.sessionApprovedCategories.get(sessionId) ?? new Set<string>();
      if (!this.sessionApprovedCategories.has(sessionId)) {
        this.sessionApprovedCategories.set(sessionId, subApproved);
      }

      const subRes = await executeDelegateSubagents({
        sessionId,
        assistantMessageId: assistantMessage.id,
        parentToolCallId: call.id,
        parentPhase: usePlanner ? "plan" : target.session.dualModelEnabled ? "execute" : "single",
        permissionMode: target.session.permissionMode,
        readOnlyWorkspace,
        workspaceRoot: agentWorkspaceRoot,
        boundWorkspaceRoot,
        connection: subConn,
        apiKey: subApiKey,
        modelId: subModelId,
        reasoningEffort: subEffort,
        localPolicy: resolveLocalPolicy(subConn),
        collector,
        approvedCategories: subApproved,
        signal: controller.signal,
        db: this.db,
        jobManager: this.jobs,
        args,
        requestApproval: async (reqOpts) => {
          const subRec: ToolCallRecord = {
            id: reqOpts.toolCallId,
            name: reqOpts.toolName as ExecutableToolName,
            argsJson: "{}",
            title: reqOpts.title,
            target: reqOpts.target,
            riskLevel: reqOpts.riskLevel,
            status: "awaiting_approval",
            startedAt: Date.now(),
          };
          assistantMessage.toolCalls.push(subRec);
          this.emit({
            type: "tool.started",
            sessionId,
            messageId: assistantMessage.id,
            toolCall: { ...subRec },
          });
          maybeFlush(true);
          const decision = await this.waitForUserApproval(
            sessionId,
            assistantMessage.id,
            subRec,
            reqOpts.preview,
            controller.signal,
          );
          subRec.status = decision === "deny" ? "denied" : "completed";
          subRec.endedAt = Date.now();
          this.emit({
            type: "tool.completed",
            sessionId,
            messageId: assistantMessage.id,
            toolCall: { ...subRec },
          });
          return decision;
        },
        onSubagentUpdated: (sub) => {
          const list = assistantMessage.subagentRuns ? [...assistantMessage.subagentRuns] : [];
          const idx = list.findIndex((x) => x.id === sub.id);
          if (idx >= 0) list[idx] = sub;
          else list.push(sub);
          assistantMessage.subagentRuns = list;
          this.emit({
            type: "subagent.updated",
            sessionId,
            messageId: assistantMessage.id,
            subagent: sub,
          });
          this.db.updateMessageSubagentRuns(assistantMessage.id, list);
        },
        onArtifactPublished: (art) => pushArtifactToWorkbench(art),
        onCheckpointCreated: (cp) => {
          this.emit({
            type: cp.isNew ? "checkpoint.created" : "checkpoint.updated",
            sessionId,
            messageId: assistantMessage.id,
            checkpoint: cp.checkpoint,
          });
        },
      });
      execRes = { output: subRes.output, isError: !subRes.ok };
    } else if (call.name === "job_start") {
      const jr = this.jobs.startJob({
        sessionId,
        workspaceRoot: agentWorkspaceRoot,
        command: String(args.command ?? ""),
        cwd: typeof args.cwd === "string" ? args.cwd : undefined,
      });
      execRes = { output: jr.output, isError: !jr.ok };
    } else if (call.name === "job_list") {
      const list = this.jobs.listJobs(args.allSessions ? undefined : sessionId);
      execRes = { output: JSON.stringify(list, null, 2) };
    } else if (call.name === "job_output") {
      const jr = this.jobs.getJobOutput(String(args.jobId ?? ""), Number(args.tailChars ?? 4000));
      execRes = { output: jr.output, isError: !jr.ok };
    } else if (call.name === "job_kill") {
      const jr = await this.jobs.killJob(String(args.jobId ?? ""));
      execRes = { output: jr.output, isError: !jr.ok };
    } else if (call.name === "search_question_bank") {
      const dirs = [
        ...this.db.getSettings().questionBankDirs,
        ...(boundWorkspaceRoot ? [boundWorkspaceRoot] : []),
      ];
      const searchRes = searchLocalQuestionBank({
        query: String(args.query ?? ""),
        dirs,
        limit: Number(args.limit ?? 8) || 8,
      });
      execRes = {
        output: JSON.stringify(searchRes, null, 2),
      };
    } else if (call.name === "web_search") {
      execRes = await executeWebSearch(args, controller.signal);
    } else if (call.name === "web_fetch") {
      execRes = await executeWebFetch(args, controller.signal);
    } else {
      const serverId = String(args.serverId ?? "").trim();
      const toolName = String(args.toolName ?? "").trim();
      const server = this.db.getMcpServer(serverId);
      if (!server || !server.enabled) {
        execRes = {
          output: `未找到或未启用 ID 为「${serverId}」的 MCP 服务。`,
          isError: true,
        };
      } else {
        const toolArgs =
          args.arguments && typeof args.arguments === "object" && !Array.isArray(args.arguments)
            ? (args.arguments as Record<string, unknown>)
            : {};
        execRes = await callExternalMcpTool(
          server,
          toolName,
          toolArgs,
          controller.signal,
          externalInspectSchema,
        );
      }
    }

    record.status = execRes.isError ? "error" : "completed";
    record.isError = execRes.isError;
    record.output = execRes.output;
    record.endedAt = Date.now();
    this.emit({
      type: "tool.completed",
      sessionId,
      messageId: assistantMessage.id,
      toolCall: { ...record },
    });

    return {
      id: call.id,
      name: call.name,
      argsJson: call.argsJson,
      output: execRes.output,
      ...(execRes.isError ? { isError: true } : {}),
    };
  }

  private async executeStage3OrWorkspaceCall(opts: {
    sessionId: string;
    assistantMessage: ChatMessage;
    workspaceRoot: string;
    hasBoundWorkspace: boolean;
    boundWorkspaceRoot: string | null;
    projectId?: string | null;
    readOnlyWorkspace?: boolean;
    workflowMode: WorkflowMode;
    collector?: TurnCheckpointCollector;
    call: { id: string; name: AgentToolName; argsJson: string };
    controller: AbortController;
    maybeFlush: (force?: boolean) => void;
    currentGoal?: SessionGoalState;
    onGoalChange?: (next: SessionGoalState) => void;
    onPublished?: (artifact: WorkbenchArtifact) => void;
  }): Promise<AgentStepRecord["toolCalls"][number]> {
    const {
      sessionId,
      assistantMessage,
      workspaceRoot,
      hasBoundWorkspace,
      boundWorkspaceRoot,
      projectId,
      readOnlyWorkspace,
      workflowMode,
      collector,
      call,
      controller,
      maybeFlush,
      currentGoal,
      onGoalChange,
      onPublished,
    } = opts;

    if (call.name === "ask_user_question") {
      return this.waitForUserQuestion({
        sessionId,
        assistantMessage,
        call,
        signal: controller.signal,
      });
    }
    if (call.name === "publish_artifact") {
      return this.executePublishArtifactCall({
        sessionId,
        assistantMessage,
        workflowMode,
        call,
        maybeFlush,
        onPublished,
      });
    }
    if (call.name === "update_steps") {
      return this.executeUpdateStepsCall({
        sessionId,
        assistantMessage,
        call,
        maybeFlush,
      });
    }
    if (call.name === "update_goal_state" && currentGoal && onGoalChange) {
      return this.executeUpdateGoalCall({
        sessionId,
        currentGoal,
        call,
        onGoalChange,
      });
    }
    if (call.name === "memory_manage") {
      const memArgs = safeParseToolJson(call.argsJson);
      const memAction = String(memArgs.action ?? "list");
      if (readOnlyWorkspace && (memAction === "save" || memAction === "delete")) {
        return {
          id: call.id,
          name: call.name,
          argsJson: call.argsJson,
          output: `当前处于只读规划/访谈阶段，禁止直接执行记忆写入/删除（memory_manage ${memAction}），请先读取（list/read）或待进入执行阶段后保存。`,
          isError: true,
        };
      }
      const memRecord: ToolCallRecord = {
        id: call.id,
        name: "memory_manage",
        argsJson: call.argsJson,
        title: `整理持久记忆 (${memAction})`,
        target: String(memArgs.slug ?? memArgs.name ?? memArgs.scope ?? "global").slice(0, 50),
        riskLevel: memAction === "save" || memAction === "delete" ? "write" : "read",
        status: "running",
        startedAt: Date.now(),
      };
      assistantMessage.toolCalls.push(memRecord);
      this.emit({
        type: "tool.started",
        sessionId,
        messageId: assistantMessage.id,
        toolCall: { ...memRecord },
      });
      const res = executeMemoryManageTool({
        dataDir: this.db.dataDir,
        workspaceRoot: boundWorkspaceRoot,
        projectId,
        args: memArgs,
      });
      memRecord.status = res.isError ? "error" : "completed";
      memRecord.isError = res.isError;
      memRecord.output = res.output;
      memRecord.endedAt = Date.now();
      this.emit({
        type: "tool.completed",
        sessionId,
        messageId: assistantMessage.id,
        toolCall: { ...memRecord },
      });
      maybeFlush();
      return {
        id: call.id,
        name: call.name,
        argsJson: call.argsJson,
        output: res.output,
        ...(res.isError ? { isError: true } : {}),
      };
    }
    if (
      call.name === "math_sympy_solve" ||
      call.name === "math_generate_plot" ||
      call.name === "math_doc_manage" ||
      call.name === "office_document_tool" ||
      call.name === "shuyanqiao_ocr_repair" ||
      call.name === "delegate_subagents" ||
      call.name === "job_start" ||
      call.name === "job_list" ||
      call.name === "job_output" ||
      call.name === "job_kill" ||
      call.name === "search_question_bank" ||
      call.name === "mcp_call_tool" ||
      call.name === "web_search" ||
      call.name === "web_fetch"
    ) {
      if (readOnlyWorkspace) {
        const parsedArgs = safeParseToolJson(call.argsJson);
        const parsedAction = String(parsedArgs.action ?? "");
        const parsedMcpTool = String(parsedArgs.toolName ?? "");
        const isMutatingStage5Or6 =
          call.name === "math_generate_plot" ||
          (call.name === "math_doc_manage" && parsedAction !== "lint_typography") ||
          (call.name === "office_document_tool" &&
            (parsedAction === "create_pdf" ||
              parsedAction === "create_docx" ||
              parsedAction === "create_xlsx" ||
              parsedAction === "create_pptx")) ||
          (call.name === "shuyanqiao_ocr_repair" && parsedAction === "ocr_and_normalize") ||
          (call.name === "mcp_call_tool" &&
            !isReadOnlyExternalMcpTool(parsedMcpTool, Boolean(parsedArgs.inspectSchema))) ||
          call.name === "job_start" ||
          call.name === "job_kill";
        if (isMutatingStage5Or6) {
          return {
            id: call.id,
            name: call.name,
            argsJson: call.argsJson,
            output: `当前处于只读规划/访谈阶段，禁止直接执行生成、进程写控制或落盘工具（${call.name} ${parsedAction}）。`,
            isError: true,
          };
        }
      }
      return this.executeStage4ToolCall({
        sessionId,
        assistantMessage,
        agentWorkspaceRoot: workspaceRoot,
        boundWorkspaceRoot,
        readOnlyWorkspace,
        collector,
        call: { id: call.id, name: call.name, argsJson: call.argsJson },
        controller,
        maybeFlush,
        onPublished,
      });
    }
    if (
      readOnlyWorkspace &&
      (call.name === "write_file" || call.name === "edit_file" || call.name === "run_command")
    ) {
      return {
        id: call.id,
        name: call.name,
        argsJson: call.argsJson,
        output: `当前处于只读规划/访谈阶段，禁止直接执行修改或命令工具（${call.name}）。`,
        isError: true,
      };
    }
    return this.executeWorkspaceToolCall({
      sessionId,
      assistantMessage,
      workspaceRoot,
      hasBoundWorkspace,
      collector: hasBoundWorkspace ? collector : undefined,
      call,
      controller,
      maybeFlush,
    });
  }

  private async executeWorkspaceToolCall(opts: {
    sessionId: string;
    assistantMessage: ChatMessage;
    workspaceRoot: string;
    hasBoundWorkspace: boolean;
    collector?: TurnCheckpointCollector;
    call: { id: string; name: AgentToolName; argsJson: string };
    controller: AbortController;
    maybeFlush: (force?: boolean) => void;
  }): Promise<AgentStepRecord["toolCalls"][number]> {
    const { sessionId, assistantMessage, workspaceRoot, hasBoundWorkspace, collector, call, controller, maybeFlush } =
      opts;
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
    const meta = describeToolCall(workspaceRoot, wsName, call.argsJson, hasBoundWorkspace);
    const record: ToolCallRecord = {
      id: call.id,
      name: wsName,
      argsJson: call.argsJson,
      title: meta.title,
      target: meta.target,
      ...(meta.filePath ? { filePath: meta.filePath } : {}),
      ...(meta.lineRange ? { lineRange: meta.lineRange } : {}),
      ...(meta.searchQuery ? { searchQuery: meta.searchQuery } : {}),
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
    if (execRes.meta?.filePath) record.filePath = execRes.meta.filePath;
    if (execRes.meta?.lineRange) record.lineRange = execRes.meta.lineRange;
    if (execRes.meta?.diffStat) record.diffStat = execRes.meta.diffStat;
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
    workflowMode: WorkflowMode;
    approvedPlanArtifact?: WorkbenchArtifact;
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
      workflowMode,
      approvedPlanArtifact,
      resolveDone,
    } = args;
    const { sessionId, controller } = activeRun;

    let activeModelErrorConn = connection;
    let currentSegment: ThinkingSegment | null = null;
    let lastFlushAt = Date.now();
    let completedNormally = false;

    const boundWorkspaceRoot =
      session.effectiveWorkspaceDir && existsSync(session.effectiveWorkspaceDir)
        ? session.effectiveWorkspaceDir
        : null;
    const agentCwd = boundWorkspaceRoot ?? ensureDefaultAgentWorkspace(this.db.dataDir);
    const hasBoundWorkspace = Boolean(boundWorkspaceRoot);
    const project = session.projectId ? this.db.getProject(session.projectId) : undefined;
    const { extraSystemPrompt, stage4ReadOnlyTools, stage4AllTools, mcpServers } =
      this.buildStage4RuntimeContext(
        boundWorkspaceRoot,
        agentCwd,
        session.projectId,
        project?.customInstructions,
      );
    const collector = boundWorkspaceRoot
      ? new TurnCheckpointCollector(this.db, sessionId, assistantMessage.id, boundWorkspaceRoot)
      : undefined;

    // 读取历史上下文压缩摘要，并在 >55% 时先微压缩陈旧工具输出，仍 >75% 时自动折叠较早轮次
    const sessionSnap = this.db.getSessionDetail(sessionId, this.runningSessionIds());
    let compactedHistory = historyForProvider;
    if (sessionSnap?.contextSummary && sessionSnap.compactedUntilMessageId) {
      const cutIdx = compactedHistory.findIndex((m) => m.id === sessionSnap.compactedUntilMessageId);
      const tail =
        cutIdx >= 0 && cutIdx < compactedHistory.length - 1
          ? compactedHistory.slice(cutIdx + 1)
          : compactedHistory.slice(-2);
      const summaryMsg: ChatMessage = {
        id: `ctx_sum_${sessionId}`,
        sessionId,
        parentId: null,
        role: "user",
        content: `[已压缩的历史对话记忆摘要]\n${sessionSnap.contextSummary}`,
        thinkingSegments: [],
        toolCalls: [],
        status: "completed",
        createdAt: Date.now(),
        updatedAt: Date.now(),
      };
      compactedHistory = [summaryMsg, ...tail];
    }

    const activeModelTokens =
      connection.models.find((m) => m.id === modelId)?.contextTokens ??
      localPolicy?.contextTokens ??
      65536;
    const compactionTrigger =
      localPolicy?.compactionTriggerTokens ?? Math.floor(activeModelTokens * 0.75);
    const microTrigger = Math.min(compactionTrigger, Math.floor(activeModelTokens * 0.70));
    const sysOverheadTokens = estimateTokens(extraSystemPrompt ?? "") + 1200;
    let estTotalTokens =
      sysOverheadTokens + compactedHistory.reduce((sum, m) => sum + estimateMessageContextTokens(m), 0);
    if (estTotalTokens > microTrigger) {
      const micro = microcompactStaleToolOutputs(compactedHistory, 2);
      if (micro.compactedTools > 0) {
        for (let i = 0; i < compactedHistory.length; i++) {
          const nextMsg = micro.messages[i];
          if (nextMsg && nextMsg !== compactedHistory[i] && nextMsg.role === "assistant") {
            this.db.updateMessage(nextMsg);
          }
        }
        compactedHistory = micro.messages;
        estTotalTokens =
          sysOverheadTokens + compactedHistory.reduce((sum, m) => sum + estimateMessageContextTokens(m), 0);
      }
    }
    if (
      compactedHistory.length > 4 &&
      estTotalTokens > compactionTrigger
    ) {
      try {
        const keepTail = Math.min(4, Math.max(2, compactedHistory.length - 2));
        const autoRes = await this.compactMessagesInternal({
          sessionId,
          messages: compactedHistory,
          keepTail,
          connection,
          apiKey,
          modelId,
        });
        if (autoRes.summaryText && autoRes.tailMessages.length > 0) {
          compactedHistory = [
            {
              id: `ctx_sum_${sessionId}`,
              sessionId,
              parentId: null,
              role: "user",
              content: `[已自动压缩的历史对话记忆摘要]\n${autoRes.summaryText}`,
              thinkingSegments: [],
              toolCalls: [],
              status: "completed",
              createdAt: Date.now(),
              updatedAt: Date.now(),
            },
            ...autoRes.tailMessages,
          ];
        }
      } catch {
        // 自动压缩失败不影响正常执行
      }
    }

    // @file 快照已写入 referencedContextBlock 并由适配器固定渲染；仅旧消息缺失该字段时一次性兜底解析
    const frozenHistory = compactedHistory.map((msg, idx) => {
      if (
        idx === compactedHistory.length - 1 &&
        msg.role === "user" &&
        boundWorkspaceRoot &&
        !msg.referencedContextBlock &&
        !msg.content.includes("[用户通过 @ 引用的工作区文件内容]")
      ) {
        const extracted = extractReferencedFiles(boundWorkspaceRoot, msg.content);
        if (extracted.contextBlock) {
          return {
            ...msg,
            referencedContextBlock: extracted.contextBlock,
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
      stepToolChoice?: "auto" | "none";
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
        stepToolChoice,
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
        toolChoice: stepToolChoice,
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

        if (stepUsage) {
          cumInputTokens = stepIn;
          cumCacheRead = stepCache;
        }
        cumOutputTokens += estOut;
        cumReasoningTokens += estReason;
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
      const lastUserContent = [...frozenHistory].reverse().find((m) => m.role === "user")?.content ?? "";
      const resetSessionWorkflowToDefault = () => {
        const updated = this.db.updateSessionWorkflow(
          sessionId,
          { workflowMode: "default" },
          this.runningSessionIds(),
        );
        if (updated) {
          this.emit({
            type: "goal.updated",
            sessionId,
            goalState: updated.goalState,
            workflowMode: "default",
          });
        }
      };

      if (workflowMode === "plan" && !approvedPlanArtifact) {
        const useConn = session.dualModelEnabled ? plannerConnection : connection;
        const useKey = session.dualModelEnabled ? plannerApiKey : apiKey;
        const useModel = session.dualModelEnabled ? session.plannerModelId : modelId;
        const useEffort = session.dualModelEnabled ? session.plannerReasoningEffort : reasoningEffort;
        const useLocal = session.dualModelEnabled ? plannerLocalPolicy : localPolicy;

        const planTools: ToolSchemaDef[] = [
          ...READ_ONLY_WORKSPACE_TOOL_DEFS,
          ...stage4ReadOnlyTools,
          MEMORY_MANAGE_TOOL_DEF,
          UPDATE_STEPS_TOOL_DEF,
          ASK_USER_QUESTION_TOOL_DEF,
          PUBLISH_ARTIFACT_TOOL_DEF,
          EXIT_PLAN_MODE_TOOL_DEF,
        ];
        const planPrompt = [
          extraSystemPrompt,
          `[规划模式 /plan]\n当前处于只读调研与方案制定阶段，严禁修改文件或执行写入命令。请按需使用 list_files / search_text / read_file / web_search 只读查探现场；如有关键需求或设计取舍需对齐，可调用 ask_user_question 向用户展示单选/多选问询卡；最后请调用 publish_artifact（kind: "plan", awaitApproval: true）产出清晰可执行的分步方案，供用户在右侧「计划」面板确认后再执行。`,
        ]
          .filter(Boolean)
          .join("\n\n");

        let publishedPlan: WorkbenchArtifact | null = null;
        let exitPlanText = "";
        let lastPlanText = "";
        const stepsSoFar = assistantMessage.agentSteps ?? [];

        for (let stepIdx = 0; stepIdx <= MAX_AGENT_STEPS; stepIdx++) {
          if (controller.signal.aborted) {
            throw new DOMException("Aborted", "AbortError");
          }
          const isForcedEnd = stepIdx === MAX_AGENT_STEPS;
          const stepMessages: ChatMessage[] =
            stepsSoFar.length > 0
              ? [
                  ...frozenHistory,
                  { ...assistantMessage, content: "", reasoningRaw: "", agentSteps: stepsSoFar },
                ]
              : frozenHistory;

          const { stepReasoning, stepText, incomingToolCalls } = await streamOneStep({
            phase: session.dualModelEnabled ? "plan" : "single",
            stepConnection: useConn,
            stepApiKey: useKey,
            stepModelId: useModel,
            stepEffort: useEffort,
            stepLocalPolicy: useLocal,
            stepMessages,
            stepTools: planTools,
            stepToolChoice: isForcedEnd ? "none" : undefined,
            stepSystemPrompt: planPrompt,
          });
          if (stepText.trim()) lastPlanText = stepText;

          const exitCall = incomingToolCalls.find((c) => c.name === "exit_plan_mode");
          const nonExitCalls = incomingToolCalls.filter((c) => c.name !== "exit_plan_mode");

          if (nonExitCalls.length === 0 && !exitCall) {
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
          for (const call of nonExitCalls) {
            if (controller.signal.aborted) {
              throw new DOMException("Aborted", "AbortError");
            }
            stepToolResults.push(
              await this.executeStage3OrWorkspaceCall({
                sessionId,
                assistantMessage,
                workspaceRoot: agentCwd,
                hasBoundWorkspace,
                boundWorkspaceRoot,
                projectId: session.projectId,
                readOnlyWorkspace: true,
                workflowMode: "plan",
                collector,
                call,
                controller,
                maybeFlush,
                onPublished: (art) => {
                  if (art.kind === "plan") publishedPlan = art;
                },
              }),
            );
          }

          if (exitCall) {
            const parsed = safeParseToolJson(exitCall.argsJson);
            exitPlanText = String(parsed.plan ?? "").trim() || stepText.trim();
            stepToolResults.push({
              id: exitCall.id,
              name: "exit_plan_mode",
              argsJson: exitCall.argsJson,
              output: "方案已生成，正在推送至工作台等待用户批准执行。",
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

          if (exitCall || publishedPlan) {
            break;
          }
        }

        if (!publishedPlan) {
          const fallbackPlanBody = (exitPlanText || lastPlanText || assistantMessage.content).trim();
          if (fallbackPlanBody) {
            const createdPlan = this.db.upsertArtifact({
              sessionId,
              messageId: assistantMessage.id,
              kind: "plan",
              title: `${deriveAutoTitle(lastUserContent)} — 执行方案`,
              content: fallbackPlanBody,
              meta: { approvalStatus: "awaiting_approval" },
            });
            const prevIds = assistantMessage.artifactIds ?? [];
            if (!prevIds.includes(createdPlan.id)) {
              assistantMessage.artifactIds = [...prevIds, createdPlan.id];
            }
            this.emit({
              type: "artifact.upserted",
              sessionId,
              messageId: assistantMessage.id,
              artifact: createdPlan,
            });
            if (!assistantMessage.content.trim()) {
              const summaryText = `已为你整理方案「${createdPlan.title}」，并固定到右侧工作台「计划」标签页等待你审阅与批准执行。`;
              assistantMessage.content = summaryText;
              this.emit({ type: "text.delta", sessionId, messageId: assistantMessage.id, delta: summaryText });
            }
          }
        } else if (!assistantMessage.content.trim()) {
          const doneText = `规划方案「${(publishedPlan as WorkbenchArtifact).title}」已生成并送达右侧工作台，请点击「批准并开始执行」。`;
          assistantMessage.content = doneText;
          this.emit({ type: "text.delta", sessionId, messageId: assistantMessage.id, delta: doneText });
        }
        resetSessionWorkflowToDefault();
      } else if (workflowMode === "grill" && !approvedPlanArtifact) {
        const useConn = session.dualModelEnabled ? plannerConnection : connection;
        const useKey = session.dualModelEnabled ? plannerApiKey : apiKey;
        const useModel = session.dualModelEnabled ? session.plannerModelId : modelId;
        const useEffort = session.dualModelEnabled ? session.plannerReasoningEffort : reasoningEffort;
        const useLocal = session.dualModelEnabled ? plannerLocalPolicy : localPolicy;

        const grillTools: ToolSchemaDef[] = [
          ...READ_ONLY_WORKSPACE_TOOL_DEFS,
          ...stage4ReadOnlyTools,
          MEMORY_MANAGE_TOOL_DEF,
          UPDATE_STEPS_TOOL_DEF,
          ASK_USER_QUESTION_TOOL_DEF,
          PUBLISH_ARTIFACT_TOOL_DEF,
        ];
        const grillPrompt = [
          extraSystemPrompt,
          `[问询模式 /grill-me]\n在动手前，通过多轮结构化提问逐项厘清用户的真实意图、约束条件、范围取舍与验收标准。\n- 请调用 ask_user_question 每轮提出 1 至 3 个高质量选择题（每题 2 至 4 个有区分度的选项，优先推荐项标 recommended: true，不要发无意义的是/否）；\n- 根据用户回答必要时只读核查代码、文件与网页资料，继续追问或收敛结论；\n- 完全对齐后调用 publish_artifact（kind: "markdown"）保存清晰的需求与决策纪要至工作台，并给出简洁总结。`,
        ]
          .filter(Boolean)
          .join("\n\n");

        const stepsSoFar = assistantMessage.agentSteps ?? [];
        for (let stepIdx = 0; stepIdx <= MAX_AGENT_STEPS; stepIdx++) {
          if (controller.signal.aborted) {
            throw new DOMException("Aborted", "AbortError");
          }
          const isForcedEnd = stepIdx === MAX_AGENT_STEPS;
          const stepMessages: ChatMessage[] =
            stepsSoFar.length > 0
              ? [
                  ...frozenHistory,
                  { ...assistantMessage, content: "", reasoningRaw: "", agentSteps: stepsSoFar },
                ]
              : frozenHistory;

          if (stepsSoFar.length > 0 && assistantMessage.content.trim()) {
            assistantMessage.content += "\n\n";
            this.emit({ type: "text.delta", sessionId, messageId: assistantMessage.id, delta: "\n\n" });
          }

          const { stepReasoning, stepText, incomingToolCalls } = await streamOneStep({
            phase: session.dualModelEnabled ? "plan" : "single",
            stepConnection: useConn,
            stepApiKey: useKey,
            stepModelId: useModel,
            stepEffort: useEffort,
            stepLocalPolicy: useLocal,
            stepMessages,
            stepTools: grillTools,
            stepToolChoice: isForcedEnd ? "none" : undefined,
            stepSystemPrompt: grillPrompt,
          });

          if (incomingToolCalls.length === 0) {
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
              await this.executeStage3OrWorkspaceCall({
                sessionId,
                assistantMessage,
                workspaceRoot: agentCwd,
                hasBoundWorkspace,
                boundWorkspaceRoot,
                projectId: session.projectId,
                readOnlyWorkspace: true,
                workflowMode: "grill",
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
        resetSessionWorkflowToDefault();
      } else if (workflowMode === "goal" && !approvedPlanArtifact) {
        let currentGoal: SessionGoalState = session.goalState && session.goalState.status !== "achieved"
          ? {
              ...session.goalState,
              status: "active",
              updatedAt: Date.now(),
            }
          : {
              id: `goal_${randomUUID().slice(0, 8)}`,
              objective: deriveAutoTitle(lastUserContent),
              status: "active",
              criteria: [],
              currentIteration: 1,
              maxIterations: MAX_GOAL_ITERATIONS,
              updatedAt: Date.now(),
            };
        this.db.updateSessionGoalState(sessionId, currentGoal, this.runningSessionIds());
        this.emit({
          type: "goal.updated",
          sessionId,
          goalState: currentGoal,
          workflowMode: "goal",
        });

        const goalTools: ToolSchemaDef[] = [
          ...WORKSPACE_TOOL_DEFS,
          ...stage4AllTools,
          MEMORY_MANAGE_TOOL_DEF,
          UPDATE_STEPS_TOOL_DEF,
          UPDATE_GOAL_STATE_TOOL_DEF,
          ASK_USER_QUESTION_TOOL_DEF,
          PUBLISH_ARTIFACT_TOOL_DEF,
        ];
        const stepsSoFar = assistantMessage.agentSteps ?? [];

        for (let iter = currentGoal.currentIteration; iter <= currentGoal.maxIterations; iter++) {
          if (controller.signal.aborted) {
            throw new DOMException("Aborted", "AbortError");
          }
          const goalPrompt = [
            extraSystemPrompt,
            `[目标模式 /goal - 第 ${iter}/${currentGoal.maxIterations} 轮]\n总目标：${currentGoal.objective}\n- 请先通过 update_goal_state 建立清晰可验证的标准清单；\n- 每完成关键实现与核验后更新 criteria 状态与依据；\n- 全部验收标准均已实测通过时，务必调用 update_goal_state 将 status 设为 "achieved" 后再做最终答复。`,
          ]
            .filter(Boolean)
            .join("\n\n");

          for (let stepIdx = 0; stepIdx <= MAX_AGENT_STEPS; stepIdx++) {
            if (controller.signal.aborted) {
              throw new DOMException("Aborted", "AbortError");
            }
            const isForcedEnd = stepIdx === MAX_AGENT_STEPS;
            const stepMessages: ChatMessage[] =
              stepsSoFar.length > 0
                ? [
                    ...frozenHistory,
                    { ...assistantMessage, content: "", reasoningRaw: "", agentSteps: stepsSoFar },
                  ]
                : frozenHistory;

            if (stepsSoFar.length > 0 && assistantMessage.content.trim()) {
              assistantMessage.content += "\n\n";
              this.emit({ type: "text.delta", sessionId, messageId: assistantMessage.id, delta: "\n\n" });
            }

            const { stepReasoning, stepText, incomingToolCalls } = await streamOneStep({
              phase: "single",
              stepConnection: connection,
              stepApiKey: apiKey,
              stepModelId: modelId,
              stepEffort: reasoningEffort,
              stepLocalPolicy: localPolicy,
              stepMessages,
              stepTools: goalTools,
              stepToolChoice: isForcedEnd ? "none" : undefined,
              stepSystemPrompt: goalPrompt,
            });

            if (incomingToolCalls.length === 0) {
              if (stepsSoFar.length > 0 || iter < currentGoal.maxIterations) {
                stepsSoFar.push({
                  stepIndex: stepsSoFar.length,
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
                await this.executeStage3OrWorkspaceCall({
                  sessionId,
                  assistantMessage,
                  workspaceRoot: agentCwd,
                  hasBoundWorkspace,
                  boundWorkspaceRoot,
                  projectId: session.projectId,
                  workflowMode: "goal",
                  collector,
                  call,
                  controller,
                  maybeFlush,
                  currentGoal,
                  onGoalChange: (next) => {
                    currentGoal = next;
                  },
                }),
              );
            }
            stepsSoFar.push({
              stepIndex: stepsSoFar.length,
              ...(stepReasoning ? { reasoning: stepReasoning } : {}),
              content: stepText,
              toolCalls: stepToolResults,
            });
            assistantMessage.agentSteps = stepsSoFar;
            maybeFlush(true);
          }

          if (
            currentGoal.status === "achieved" ||
            currentGoal.status === "failed" ||
            currentGoal.status === "paused"
          ) {
            break;
          }
          if (iter < currentGoal.maxIterations) {
            currentGoal = {
              ...currentGoal,
              status: "verifying",
              currentIteration: iter + 1,
              updatedAt: Date.now(),
            };
            this.db.updateSessionGoalState(sessionId, currentGoal, this.runningSessionIds());
            this.emit({
              type: "goal.updated",
              sessionId,
              goalState: currentGoal,
              workflowMode: "goal",
            });
            stepsSoFar.push({
              stepIndex: stepsSoFar.length,
              content: `自动续核验：当前目标尚未标记 achieved，进入第 ${iter + 1} 轮复核与推进。`,
              toolCalls: [],
            });
            assistantMessage.agentSteps = stepsSoFar;
          }
        }

        if (currentGoal.status === "achieved") {
          resetSessionWorkflowToDefault();
        }
      } else if (!session.dualModelEnabled || approvedPlanArtifact) {
        // 保持同一会话多轮间的工具清单结构恒定，既便于自适应调用 update_steps、通用执行与长期记忆管理，也守护本地/云端 KV 前缀缓存
        const baseTools: ToolSchemaDef[] = [
          ...WORKSPACE_TOOL_DEFS,
          ...stage4AllTools,
          MEMORY_MANAGE_TOOL_DEF,
          UPDATE_STEPS_TOOL_DEF,
          ASK_USER_QUESTION_TOOL_DEF,
          PUBLISH_ARTIFACT_TOOL_DEF,
        ];
        const stepSystem = [
          extraSystemPrompt,
          approvedPlanArtifact
            ? `[按已批准方案执行]\n请严格按照下方用户已批准的执行方案落实操作、核验结果并作总结：\n\n<approved_plan>\n${approvedPlanArtifact.content}\n</approved_plan>`
            : undefined,
        ]
          .filter(Boolean)
          .join("\n\n") || undefined;

        if (
          approvedPlanArtifact &&
          (!assistantMessage.taskSteps || assistantMessage.taskSteps.length === 0)
        ) {
          const initialSteps = extractInitialStepsFromPlanText(approvedPlanArtifact.content);
          if (initialSteps.length > 0) {
            assistantMessage.taskSteps = initialSteps;
            this.emit({
              type: "steps.updated",
              sessionId,
              messageId: assistantMessage.id,
              steps: initialSteps,
            });
            maybeFlush(true);
          }
        }

        const continuationSegments: LinearContinuationSegment[] = [];
        let incompleteStepNudges = 0;

        for (let stepIdx = 0; stepIdx <= MAX_AGENT_STEPS; stepIdx++) {
          if (controller.signal.aborted) {
            throw new DOMException("Aborted", "AbortError");
          }

          const isForcedSummary = stepIdx === MAX_AGENT_STEPS;
          const stepTools = baseTools;
          const stepsSoFar = assistantMessage.agentSteps ?? [];

          const stepMessages = buildLinearContinuationMessages(
            frozenHistory,
            assistantMessage,
            continuationSegments,
          );

          if (continuationSegments.length > 0 && assistantMessage.content.trim()) {
            assistantMessage.content += "\n\n";
            this.emit({
              type: "text.delta",
              sessionId,
              messageId: assistantMessage.id,
              delta: "\n\n",
            });
          }

          const { stepReasoning, stepText, incomingToolCalls } = await streamOneStep({
            phase: approvedPlanArtifact ? "execute" : "single",
            stepConnection: connection,
            stepApiKey: apiKey,
            stepModelId: modelId,
            stepEffort: reasoningEffort,
            stepLocalPolicy: localPolicy,
            stepMessages,
            stepTools,
            stepToolChoice: isForcedSummary ? "none" : undefined,
            stepSystemPrompt: stepSystem,
          });

          if (incomingToolCalls.length === 0) {
            const explicitStepsUsed = stepsSoFar.some((st) =>
              st.toolCalls.some((tc) => tc.name === "update_steps"),
            );
            const hasRemainingPending =
              !isForcedSummary &&
              explicitStepsUsed &&
              incompleteStepNudges < 2 &&
              Boolean(assistantMessage.taskSteps?.some((s) => s.status === "pending")) &&
              !assistantMessage.taskSteps?.some((s) => s.status === "failed") &&
              !this.pendingApprovals.has(sessionId) &&
              !this.pendingQuestions.has(sessionId);
            if (hasRemainingPending && assistantMessage.taskSteps) {
              incompleteStepNudges += 1;
              continuationSegments.push({
                kind: "nudge_exchange",
                assistantText: stepText,
                userNudge: buildIncompleteStepsNudgePrompt(assistantMessage.taskSteps),
              });
              maybeFlush(true);
              continue;
            }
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
            const resItem = await this.executeStage3OrWorkspaceCall({
              sessionId,
              assistantMessage,
              workspaceRoot: agentCwd,
              hasBoundWorkspace,
              boundWorkspaceRoot,
              projectId: session.projectId,
              workflowMode: "default",
              collector,
              call,
              controller,
              maybeFlush,
            });
            if (call.name !== "update_steps" && assistantMessage.taskSteps?.length) {
              const progressNote = buildChecklistProgressNote(assistantMessage.taskSteps);
              if (progressNote) {
                resItem.output += progressNote;
              }
            }
            stepToolResults.push(resItem);
          }

          const nextAgentStep: AgentStepRecord = {
            stepIndex: stepIdx,
            ...(stepReasoning ? { reasoning: stepReasoning } : {}),
            content: stepText,
            toolCalls: stepToolResults,
          };
          stepsSoFar.push(nextAgentStep);
          continuationSegments.push({ kind: "agent_step", step: nextAgentStep });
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
              ? `[协同模式：规划阶段]\n当前由「规划模型（${plannerLabel}）」负责制定方案，稍后将交由「执行模型（${executorLabel}）」落地执行并生成完整回答。如需查探文件或网页现状，可使用只读工具（list_files / search_text / read_file / web_search / web_fetch）。\n- 仅当问题是纯寒暄或一句简短常识可直接回复时，才无需调用 exit_plan_mode 而直接回答；\n- 凡涉及数学求解推导、文档/代码修改或复杂桌面分析，请整理分步方案后调用 exit_plan_mode({ plan }) 正式移交执行模型，不要在此阶段代写终稿。`
              : `[协同模式：重审再规划]\n执行模型基于现场情况退回方案，原因：\n${pendingReplanReason}\n\n请修订方案后再次调用 exit_plan_mode({ plan }) 移交执行。`;

          const planTools: ToolSchemaDef[] = [
            ...READ_ONLY_WORKSPACE_TOOL_DEFS,
            ...stage4ReadOnlyTools,
            MEMORY_MANAGE_TOOL_DEF,
            UPDATE_STEPS_TOOL_DEF,
            ASK_USER_QUESTION_TOOL_DEF,
            PUBLISH_ARTIFACT_TOOL_DEF,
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
            const otherPlanCalls = incomingToolCalls.filter((c) => c.name !== "exit_plan_mode");

            if (otherPlanCalls.length > 0) {
              const stepToolResults: AgentStepRecord["toolCalls"] = [];
              for (const call of otherPlanCalls) {
                stepToolResults.push(
                  await this.executeStage3OrWorkspaceCall({
                    sessionId,
                    assistantMessage,
                    workspaceRoot: agentCwd,
                    hasBoundWorkspace,
                    boundWorkspaceRoot,
                    projectId: session.projectId,
                    readOnlyWorkspace: true,
                    workflowMode: "default",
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

            if (otherPlanCalls.length === 0) {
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
            ...WORKSPACE_TOOL_DEFS,
            ...stage4AllTools,
            MEMORY_MANAGE_TOOL_DEF,
            UPDATE_STEPS_TOOL_DEF,
            ASK_USER_QUESTION_TOOL_DEF,
            PUBLISH_ARTIFACT_TOOL_DEF,
            ...(replanCount < 1 ? [ENTER_PLAN_MODE_TOOL_DEF] : []),
          ];
          const execPrompt = [
            extraSystemPrompt,
            `[协同模式：执行阶段]\n当前由「执行模型（${executorLabel}）」按下方规划方案向用户呈现最终完整解答或执行工作区与桌面操作核验。${replanCount < 1 ? "仅在原方案前提完全失效无法继续时，方可调用 enter_plan_mode({ reason }) 退回规划模型重审。" : ""}\n\n<execution_plan>\n${handoff.plan}\n</execution_plan>`,
          ]
            .filter(Boolean)
            .join("\n\n");

          if (!assistantMessage.taskSteps || assistantMessage.taskSteps.length === 0) {
            const initialSteps = extractInitialStepsFromPlanText(handoff.plan);
            if (initialSteps.length > 0) {
              assistantMessage.taskSteps = initialSteps;
              this.emit({
                type: "steps.updated",
                sessionId,
                messageId: assistantMessage.id,
                steps: initialSteps,
              });
              maybeFlush(true);
            }
          }

          const execStepsSoFar: AgentStepRecord[] = [];
          const execContinuationSegments: LinearContinuationSegment[] = [];
          let execIncompleteNudges = 0;
          let requestedReplan = false;

          for (let eStep = 0; eStep <= MAX_AGENT_STEPS; eStep++) {
            if (controller.signal.aborted) {
              throw new DOMException("Aborted", "AbortError");
            }
            const isForcedSummary = eStep === MAX_AGENT_STEPS;
            const stepTools = execBaseTools.length > 0 ? execBaseTools : undefined;

            const stepMessages = buildLinearContinuationMessages(
              frozenHistory,
              assistantMessage,
              execContinuationSegments,
            );

            if (execContinuationSegments.length > 0 && assistantMessage.content.trim()) {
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
              stepToolChoice: isForcedSummary && execBaseTools.length > 0 ? "none" : undefined,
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

            if (incomingToolCalls.length === 0) {
              const execExplicitStepsUsed = execStepsSoFar.some((st) =>
                st.toolCalls.some((tc) => tc.name === "update_steps"),
              );
              const hasRemainingPending =
                !isForcedSummary &&
                execExplicitStepsUsed &&
                execIncompleteNudges < 2 &&
                Boolean(assistantMessage.taskSteps?.some((s) => s.status === "pending")) &&
                !assistantMessage.taskSteps?.some((s) => s.status === "failed") &&
                !this.pendingApprovals.has(sessionId) &&
                !this.pendingQuestions.has(sessionId);
              if (hasRemainingPending && assistantMessage.taskSteps) {
                execIncompleteNudges += 1;
                execContinuationSegments.push({
                  kind: "nudge_exchange",
                  assistantText: stepText,
                  userNudge: buildIncompleteStepsNudgePrompt(assistantMessage.taskSteps),
                });
                maybeFlush(true);
                continue;
              }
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
              const resItem = await this.executeStage3OrWorkspaceCall({
                sessionId,
                assistantMessage,
                workspaceRoot: agentCwd,
                hasBoundWorkspace,
                boundWorkspaceRoot,
                projectId: session.projectId,
                workflowMode: "default",
                collector,
                call,
                controller,
                maybeFlush,
              });
              if (call.name !== "update_steps" && assistantMessage.taskSteps?.length) {
                const progressNote = buildChecklistProgressNote(assistantMessage.taskSteps);
                if (progressNote) {
                  resItem.output += progressNote;
                }
              }
              stepToolResults.push(resItem);
            }

            const nextExecStep: AgentStepRecord = {
              stepIndex: eStep,
              ...(stepReasoning ? { reasoning: stepReasoning } : {}),
              content: stepText,
              toolCalls: stepToolResults,
            };
            execStepsSoFar.push(nextExecStep);
            execContinuationSegments.push({ kind: "agent_step", step: nextExecStep });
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

      // 正常结束时：若是方案自动预填清单或仅剩进行中步骤且无失败项，统一收敛为完成状态
      const usedExplicitSteps = Boolean(
        assistantMessage.agentSteps?.some((st) => st.toolCalls.some((tc) => tc.name === "update_steps")),
      );
      if (
        assistantMessage.taskSteps &&
        assistantMessage.taskSteps.length > 0 &&
        !assistantMessage.taskSteps.some((s) => s.status === "failed") &&
        (!usedExplicitSteps
          ? assistantMessage.taskSteps.some((s) => s.status === "in_progress" || s.status === "pending")
          : !assistantMessage.taskSteps.some((s) => s.status === "pending") &&
            assistantMessage.taskSteps.some((s) => s.status === "in_progress"))
      ) {
        assistantMessage.taskSteps = assistantMessage.taskSteps.map((s) =>
          s.status === "in_progress" || (!usedExplicitSteps && s.status === "pending")
            ? { ...s, status: "done" }
            : s,
        );
        this.emit({
          type: "steps.updated",
          sessionId,
          messageId: assistantMessage.id,
          steps: assistantMessage.taskSteps,
        });
      }

      assistantMessage.status = "completed";
      assistantMessage.updatedAt = Date.now();
      this.db.updateMessage(assistantMessage);
      completedNormally = true;
      if (approvedPlanArtifact) {
        const doneArtifact = this.db.upsertArtifact({
          id: approvedPlanArtifact.id,
          sessionId,
          messageId: approvedPlanArtifact.messageId,
          kind: approvedPlanArtifact.kind,
          title: approvedPlanArtifact.title,
          content: approvedPlanArtifact.content,
          meta: {
            ...approvedPlanArtifact.meta,
            approvalStatus: "completed",
          },
        });
        this.emit({
          type: "artifact.upserted",
          sessionId,
          messageId: doneArtifact.messageId,
          artifact: doneArtifact,
        });
      }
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

  async blindVerify(
    sessionId: string,
    assistantMessageId: string,
  ): Promise<BlindVerificationRecord> {
    if (this.activeBlindVerifications.has(assistantMessageId)) {
      throw new Error("该条回答正在进行盲算复核，请稍候。");
    }

    const { session, connection, apiKey, plannerConnection, plannerApiKey } =
      await this.resolveSessionExecutionTarget(sessionId);
    const allMessages = this.db.listMessages(sessionId);
    const targetAssistant = allMessages.find(
      (m) => m.id === assistantMessageId && m.role === "assistant",
    );
    if (!targetAssistant || !targetAssistant.content.trim()) {
      throw new Error("未找到有效的助手回答内容，无法启动盲算复核。");
    }
    if (!targetAssistant.parentId) {
      throw new Error("未找到对应的用户原题，无法启动盲算复核。");
    }

    const parentUser = allMessages.find(
      (m) => m.id === targetAssistant.parentId && m.role === "user",
    );
    if (!parentUser) {
      throw new Error("未找到对应的用户提问记录。");
    }

    // 绝对零原回答上下文：只取至用户原题结束的纯净祖先链，彻底剥离原回答及其推导与思考
    const rawAncestors = collectAncestorChain(allMessages, parentUser.id);
    const workspaceRoot =
      session.effectiveWorkspaceDir && existsSync(session.effectiveWorkspaceDir)
        ? session.effectiveWorkspaceDir
        : null;
    const blindHistory: ChatMessage[] = rawAncestors.map((m, idx) => {
      if (m.role === "assistant") {
        return {
          ...m,
          reasoningRaw: undefined,
          thinkingSegments: [],
          toolCalls: [],
          planHandoffs: undefined,
          agentSteps: undefined,
          blindVerifications: undefined,
        };
      }
      if (idx === rawAncestors.length - 1 && workspaceRoot && !m.referencedContextBlock) {
        const extracted = extractReferencedFiles(workspaceRoot, m.content);
        if (extracted.contextBlock) {
          return { ...m, referencedContextBlock: extracted.contextBlock };
        }
      }
      return m;
    });

    const verifierConn = session.dualModelEnabled ? plannerConnection : connection;
    const verifierApiKey = session.dualModelEnabled ? plannerApiKey : apiKey;
    const verifierModelId = session.dualModelEnabled ? session.plannerModelId : session.modelId;
    const modelMeta = verifierConn.models.find((m) => m.id === verifierModelId);
    const efforts = modelMeta?.supportedEfforts ?? ["low"];
    const verifierEffort = efforts.includes("high")
      ? "high"
      : efforts.includes("medium")
        ? "medium"
        : efforts[efforts.length - 1];
    const verifierLocalPolicy = resolveLocalPolicy(verifierConn);
    const verifierLabel = resolveModelLabel(verifierConn, verifierModelId);

    const record: BlindVerificationRecord = {
      id: `bv_${randomUUID().slice(0, 8)}`,
      status: "running",
      verifierModelLabel: verifierLabel,
      reasoning: "",
      blindAnswer: "",
      comparisonSummary: "正在零上下文独立重算原题并核验结论…",
      startedAt: Date.now(),
    };

    const existingList = [...(targetAssistant.blindVerifications ?? []), record];
    targetAssistant.blindVerifications = existingList;
    this.db.updateMessageBlindVerifications(assistantMessageId, existingList);
    this.emit({
      type: "blind.updated",
      sessionId,
      messageId: assistantMessageId,
      verification: { ...record },
    });

    this.activeBlindVerifications.add(assistantMessageId);
    const controller = new AbortController();
    const mcpServers = this.db.listMcpServers();
    const mathSolverOn = mcpServers.some(
      (s) => s.builtinId === "vatre-math-solver" && s.enabled,
    );
    const blindTools = mathSolverOn ? [MATH_SYMPY_SOLVE_TOOL_DEF] : undefined;
    const blindSystemPrompt =
      "[独立盲算复核]\n你正在执行完全独立的零上下文盲算核验。上方未展示任何既有回答或中间结论，请仅根据用户原题干从零独立推导；重要导数、极值、根与积分结果建议调用 math_sympy_solve 符号验算；并在回答结尾务必用 $\\boxed{...}$ 明确给出最终结论。";

    let lastPushAt = Date.now();
    const emitProgress = (force = false) => {
      const now = Date.now();
      if (!force && now - lastPushAt < 350) return;
      lastPushAt = now;
      this.emit({
        type: "blind.updated",
        sessionId,
        messageId: assistantMessageId,
        verification: { ...record },
      });
    };

    try {
      const adapter = getProtocolAdapter(verifierConn.protocol);
      const blindSteps: AgentStepRecord[] = [];
      let totalIn = 0;
      let totalOut = 0;
      let totalReason = 0;
      let totalCache = 0;

      for (let step = 0; step < 4; step++) {
        const stepMsgs: ChatMessage[] =
          blindSteps.length > 0
            ? [
                ...blindHistory,
                {
                  id: `bv_msg_${randomUUID()}`,
                  sessionId,
                  parentId: parentUser.id,
                  role: "assistant",
                  content: "",
                  thinkingSegments: [],
                  toolCalls: [],
                  agentSteps: blindSteps,
                  status: "streaming",
                  createdAt: Date.now(),
                  updatedAt: Date.now(),
                },
              ]
            : blindHistory;

        let stepReason = "";
        let stepText = "";
        let stepUsage: TurnUsage | undefined;
        const calls: Array<{ id: string; name: AgentToolName; argsJson: string }> = [];

        for await (const ev of adapter.stream({
          connection: verifierConn,
          apiKey: verifierApiKey,
          modelId: verifierModelId,
          reasoningEffort: verifierEffort,
          messages: stepMsgs,
          tools: step === 3 ? undefined : blindTools,
          extraSystemPrompt: blindSystemPrompt,
          localPolicy: verifierLocalPolicy,
          signal: controller.signal,
        })) {
          if (ev.type === "reasoning-delta") {
            stepReason += ev.text;
            record.reasoning += ev.text;
            emitProgress();
          } else if (ev.type === "text-delta") {
            stepText += ev.text;
            record.blindAnswer += ev.text;
            emitProgress();
          } else if (ev.type === "tool-call") {
            calls.push({ id: ev.id, name: ev.name, argsJson: ev.argsJson });
          } else if (ev.type === "usage") {
            stepUsage = ev.usage;
          }
        }

        if (stepUsage || stepText || stepReason) {
          totalIn = stepUsage?.inputTokens || totalIn;
          totalOut += stepUsage?.outputTokens || estimateTokens(stepText);
          totalReason += stepUsage?.reasoningTokens || estimateTokens(stepReason);
          totalCache = stepUsage?.cacheReadTokens || totalCache;
        }

        const mathCalls = calls.filter((c) => c.name === "math_sympy_solve");
        if (mathCalls.length === 0) break;

        const toolResults: AgentStepRecord["toolCalls"] = [];
        for (const c of mathCalls) {
          const res = await executeMathSympySolve(safeParseToolJson(c.argsJson), controller.signal);
          record.sympySummary = res.output.slice(0, 600);
          toolResults.push({
            id: c.id,
            name: c.name,
            argsJson: c.argsJson,
            output: res.output,
            ...(res.isError ? { isError: true } : {}),
          });
        }
        blindSteps.push({
          stepIndex: step,
          ...(stepReason ? { reasoning: stepReason } : {}),
          content: stepText,
          toolCalls: toolResults,
        });
      }

      if (totalIn || totalOut || totalReason) {
        this.db.recordUsageEvent({
          id: `ue_${randomUUID()}`,
          sessionId,
          messageId: assistantMessageId,
          connectionId: verifierConn.id,
          connectionName: verifierConn.name,
          modelId: verifierModelId,
          phase: "single",
          inputTokens: totalIn,
          outputTokens: totalOut,
          reasoningTokens: totalReason,
          cacheReadTokens: totalCache,
          promptMs: null,
          tokensPerSecond: null,
        });
      }

      const origCand = extractConclusionCandidate(targetAssistant.content);
      const blindCand = extractConclusionCandidate(record.blindAnswer);
      let status: BlindVerificationRecord["status"] = "matched";
      let summary = "独立盲算已完成推演并生成对照解答";

      if (origCand && blindCand) {
        if (normalizeComparableAnswer(origCand) === normalizeComparableAnswer(blindCand)) {
          status = "matched";
          summary = `结论一致：原解答与独立盲算均指向 ${blindCand}`;
        } else {
          const eqCheck = await executeMathSympySolve(
            {
              operation: "check_equivalence",
              expression: origCand,
              targetExpression: blindCand,
            },
            controller.signal,
          );
          if (eqCheck.data?.equivalent === true) {
            status = "matched";
            summary = `符号验算等价：原结果（${origCand}）与盲算结果（${blindCand}）数学等价`;
          } else {
            status = "diverged";
            summary = `发现分歧：原解答结论「${origCand}」与独立盲算「${blindCand}」不一致，建议复核`;
          }
        }
      }

      record.status = status;
      record.comparisonSummary = summary;
      record.completedAt = Date.now();
    } catch (error) {
      record.status = "error";
      record.comparisonSummary = formatConnectionError(error, verifierConn);
      record.completedAt = Date.now();
    } finally {
      this.activeBlindVerifications.delete(assistantMessageId);
      const nextList = existingList.map((item) => (item.id === record.id ? record : item));
      this.db.updateMessageBlindVerifications(assistantMessageId, nextList);
      this.emit({
        type: "blind.updated",
        sessionId,
        messageId: assistantMessageId,
        verification: { ...record },
      });
    }

    return record;
  }

  private async compactMessagesInternal(params: {
    sessionId: string;
    messages: ChatMessage[];
    keepTail: number;
    focusHint?: string;
    connection?: ConnectionConfig;
    apiKey?: string;
    modelId?: string;
  }): Promise<{ summaryText: string; compactedCount: number; tailMessages: ChatMessage[] }> {
    const { sessionId, messages, keepTail, focusHint, connection, apiKey, modelId } = params;
    const cutCount = Math.max(0, messages.length - keepTail);
    const toCompact = cutCount > 0 ? messages.slice(0, cutCount) : messages;
    const tailMessages = cutCount > 0 ? messages.slice(cutCount) : [];

    const transcript = toCompact
      .map((m) => {
        const who = m.role === "user" ? "用户" : "助手";
        const tools = (m.toolCalls ?? []).map((t) => `${t.title}(${t.status})`).join("、");
        return `[${who}] ${m.content.slice(0, 1200)}${tools ? `\n  工具记录：${tools}` : ""}`;
      })
      .join("\n\n")
      .slice(0, 18000);

    let summaryText = "";
    if (connection && modelId) {
      try {
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), 16000);
        try {
          const adapter = getProtocolAdapter(connection.protocol);
          const syntheticUser: ChatMessage = {
            id: `compact_req_${Date.now()}`,
            sessionId,
            parentId: null,
            role: "user",
            content:
              `请将以下历史对话浓缩成结构化上下文记忆摘要（保留核心目标、确认决策、关键公式与结论、文件/工具路径、报错与待办${focusHint ? `；重点关注：${focusHint}` : ""}，1200 字以内）：\n\n` +
              transcript,
            thinkingSegments: [],
            toolCalls: [],
            status: "completed",
            createdAt: Date.now(),
            updatedAt: Date.now(),
          };
          for await (const ev of adapter.stream({
            connection,
            apiKey,
            modelId,
            reasoningEffort: "off",
            messages: [syntheticUser],
            extraSystemPrompt: "[上下文压缩助手] 只输出精炼的中文摘要正文，不寒暄，不使用工具。",
            signal: ctrl.signal,
          })) {
            if (ev.type === "text-delta") summaryText += ev.text;
          }
        } finally {
          clearTimeout(timer);
        }
      } catch {
        summaryText = "";
      }
    }

    summaryText = summaryText.trim();
    if (!summaryText) {
      const userGoals = toCompact
        .filter((m) => m.role === "user")
        .map((m) => `- ${m.content.replace(/\s+/gu, " ").slice(0, 140)}`);
      const assistantConclusions = toCompact
        .filter((m) => m.role === "assistant" && m.content.trim())
        .map((m) => `- ${m.content.replace(/\s+/gu, " ").slice(0, 180)}`);
      const touchedTools = toCompact
        .flatMap((m) => m.toolCalls ?? [])
        .map((t) => `${t.title}${t.target ? ` [${t.target}]` : ""}`);
      summaryText = [
        focusHint ? `重点聚焦：${focusHint}` : "",
        userGoals.length ? `核心诉求（${userGoals.length} 条）：\n${userGoals.slice(-5).join("\n")}` : "",
        assistantConclusions.length
          ? `阶段结论（${assistantConclusions.length} 条）：\n${assistantConclusions.slice(-5).join("\n")}`
          : "",
        touchedTools.length ? `已调用工具与文件：${[...new Set(touchedTools)].slice(-8).join("；")}` : "",
      ]
        .filter(Boolean)
        .join("\n\n") || "已完成前期多轮上下文归纳。";
    }

    const lastCompacted = toCompact.at(-1);
    this.db.saveSessionCompaction(sessionId, summaryText, lastCompacted?.id ?? null);
    return { summaryText, compactedCount: toCompact.length, tailMessages };
  }

  async compactSession(
    sessionId: string,
    focusHint?: string,
  ): Promise<{
    ok: boolean;
    summaryText: string;
    compactedCount: number;
    session: NonNullable<ReturnType<VatreDatabase["getSessionDetail"]>>;
  }> {
    if (this.activeRuns.has(sessionId)) {
      throw new Error("当前会话正在生成中，请先停止或等待完成后再压缩上下文。");
    }
    const detail = this.db.getSessionDetail(sessionId, this.runningSessionIds());
    if (!detail) throw new Error("会话不存在。");
    const visible = detail.messages.filter((m) => !m.id.startsWith("ctx_sum_"));
    if (visible.length === 0) {
      throw new Error("当前对话尚无历史消息，无需压缩。");
    }
    const conn = this.db.getConnection(detail.summary.connectionId);
    const apiKey = conn ? (await this.secrets.get(conn.id)) ?? undefined : undefined;
    const keepTail = visible.length > 4 ? 4 : Math.max(1, visible.length - 1);
    const res = await this.compactMessagesInternal({
      sessionId,
      messages: visible,
      keepTail,
      focusHint,
      connection: conn ?? undefined,
      apiKey,
      modelId: detail.summary.modelId,
    });
    const updated = this.db.getSessionDetail(sessionId, this.runningSessionIds())!;
    return {
      ok: true,
      summaryText: res.summaryText,
      compactedCount: res.compactedCount,
      session: updated,
    };
  }

  private async pickAutomationConnection(projectId: string | null): Promise<{
    connection: ConnectionConfig;
    modelId: string;
    reasoningEffort: ChatMessage["reasoningEffort"];
  }> {
    const runningIds = this.runningSessionIds();
    const sessions = this.db.listSessions(runningIds);
    const preferredSession =
      (projectId ? sessions.find((s) => s.projectId === projectId) : undefined) ?? sessions[0];
    if (preferredSession) {
      const conn = this.db.getConnection(preferredSession.connectionId);
      if (conn && conn.enabled) {
        const keyReady = !conn.requiresApiKey || Boolean(await this.secrets.get(conn.id));
        if (keyReady) {
          return {
            connection: conn,
            modelId: preferredSession.modelId,
            reasoningEffort: preferredSession.reasoningEffort,
          };
        }
      }
    }

    const enabledConns = this.db.listConnections().filter((c) => c.enabled);
    const ordered = [
      ...enabledConns.filter((c) => !c.isLocal),
      ...enabledConns.filter((c) => c.isLocal),
    ];
    for (const conn of ordered) {
      const keyReady = !conn.requiresApiKey || Boolean(await this.secrets.get(conn.id));
      if (!keyReady) continue;
      const model = conn.models.find((m) => m.id === conn.defaultModelId) ?? conn.models[0];
      const efforts = model?.supportedEfforts ?? ["low"];
      return {
        connection: conn,
        modelId: model?.id ?? conn.defaultModelId,
        reasoningEffort: efforts.includes("low") ? "low" : efforts[0],
      };
    }
    throw new Error("当前没有可用的在线模型连接，无法执行自动化任务。");
  }

  async triggerAutomationNow(
    automationId: string,
    opts?: { scheduled?: boolean; nowMs?: number },
  ): Promise<{
    run: AutomationRunItem;
    automations: AutomationItem[];
    automationRuns: AutomationRunItem[];
    sessions: ReturnType<VatreDatabase["listSessions"]>;
  } | null> {
    if (this.disposed) return null;
    const auto = this.db.getAutomation(automationId);
    if (!auto) {
      throw new Error("找不到指定的自动化任务。");
    }
    if (opts?.scheduled && auto.lastStatus === "running") {
      return null;
    }

    const target = await this.pickAutomationConnection(auto.projectId);
    const isLocalConn =
      Boolean(target.connection.isLocal) ||
      (!target.connection.requiresApiKey && isLoopbackUrl(target.connection.baseUrl));
    if (opts?.scheduled && isLocalConn && this.activeRuns.size > 0) {
      // 礼让用户正在进行的本地单槽推理，待空闲再巡检
      return null;
    }

    const now = opts?.nowMs ?? Date.now();
    const proj = auto.projectId ? this.db.getProject(auto.projectId) : undefined;
    const session = this.db.createSession({
      id: `sess_${randomUUID().slice(0, 8)}`,
      title: `[自动化] ${auto.name}`,
      connectionId: target.connection.id,
      modelId: target.modelId,
      reasoningEffort: target.reasoningEffort ?? "low",
      projectId: proj ? proj.id : null,
      workspaceDir: proj?.folderPath ?? null,
      permissionMode: "auto",
    });

    const runId = `arun_${randomUUID().slice(0, 8)}`;
    const initialRun: AutomationRunItem = {
      id: runId,
      automationId: auto.id,
      automationName: auto.name,
      sessionId: session.id,
      projectId: session.projectId,
      status: "running",
      summary: "正在后台执行巡检与结果汇总…",
      unread: true,
      startedAt: now,
    };
    this.db.insertAutomationRun(initialRun);
    const nextDue = computeNextAutomationRun(auto.frequency, auto.scheduleText, now);
    this.db.updateAutomationRuntime(auto.id, {
      lastRunAt: now,
      nextRunAt: auto.enabled ? nextDue : null,
      lastStatus: "running",
    });
    this.emitAutomationState();

    const safetyPrompt = [
      `[定时自动化巡检任务：${auto.name}]`,
      auto.prompt,
      "",
      "执行边界：结果统一归集于本会话与自动化收件箱摘要，严禁执行对外发送消息、上传发布或破坏性删除。",
    ].join("\n");

    try {
      const started = await this.startRun(session.id, safetyPrompt, { clearDraft: false });
      const activeRun = this.activeRuns.get(started.sessionId);
      if (activeRun) {
        void activeRun.donePromise.finally(() => {
          if (this.disposed) return;
          const msg = this.db.getMessage(started.assistantMessageId);
          const completedAt = Date.now();
          const finalStatus: AutomationRunItem["status"] =
            !msg || msg.status === "error" || msg.status === "stopped" ? "error" : "completed";
          const rawSummary =
            finalStatus === "error"
              ? msg?.errorText || "自动化任务执行中断或发生异常"
              : (msg?.content || "").trim() || "已完成巡检（无文本摘要，请打开会话查看工具记录）。";
          const clippedSummary =
            rawSummary.length > 360 ? `${rawSummary.slice(0, 360)}…` : rawSummary;

          this.db.updateAutomationRun(runId, {
            status: finalStatus,
            summary: clippedSummary,
            unread: true,
            completedAt,
          });
          this.db.updateAutomationRuntime(auto.id, {
            lastStatus: finalStatus,
            lastRunAt: completedAt,
          });
          this.emitAutomationState();
        });
      }
    } catch (err) {
      const completedAt = Date.now();
      const errMsg = err instanceof Error ? err.message : String(err);
      this.db.updateAutomationRun(runId, {
        status: "error",
        summary: errMsg,
        unread: true,
        completedAt,
      });
      this.db.updateAutomationRuntime(auto.id, {
        lastStatus: "error",
        lastRunAt: completedAt,
      });
      this.emitAutomationState();
    }

    const latestRun =
      this.db.listAutomationRuns(60).find((r) => r.id === runId) ?? initialRun;
    return {
      run: latestRun,
      automations: this.db.listAutomations(),
      automationRuns: this.db.listAutomationRuns(),
      sessions: this.db.listSessions(this.runningSessionIds()),
    };
  }

  async tickDueAutomations(nowMs = Date.now()): Promise<number> {
    if (this.disposed) return 0;
    const all = this.db.listAutomations().filter((a) => a.enabled);
    let triggered = 0;
    for (const auto of all) {
      if (auto.lastStatus === "running") continue;
      if (auto.nextRunAt && auto.nextRunAt <= nowMs) {
        try {
          const res = await this.triggerAutomationNow(auto.id, { scheduled: true, nowMs });
          if (res) triggered += 1;
        } catch {
          // 单条自动化调度失败不影响其他规则
        }
      }
    }
    return triggered;
  }
}

function formatConnectionError(
  error: unknown,
  connection: NonNullable<ReturnType<VatreDatabase["getConnection"]>>,
): string {
  const raw = error instanceof Error ? error.message : String(error);
  const causeCode = (error as { cause?: { code?: string } } | undefined)?.cause?.code;
  const isLocal = connection.isLocal || (!connection.requiresApiKey && isLoopbackUrl(connection.baseUrl));
  if (
    isLocal &&
    (causeCode === "ECONNREFUSED" || /ECONNREFUSED|fetch failed/iu.test(raw))
  ) {
    let host = connection.baseUrl.replace(/\/+$/u, "");
    try {
      host = new URL(connection.baseUrl).host || host;
    } catch {
      // fallback
    }
    return `本地模型当前未启动（${host} 离线）。请在外部「本地模型」控制窗口手动启动模型后再发送，Vatre 不会自动拉起模型。`;
  }
  return raw;
}
