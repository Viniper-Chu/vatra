import { safeJsonParseObj } from "../../shared/path-utils";
import type {
  AgentStepRecord,
  AgentToolName,
  ApprovalDecision,
  ArtifactKind,
  ChatMessage,
  ChatStreamEvent,
  ConnectionConfig,
  ExecutableToolName,
  GoalCriterionItem,
  MathCanvasSpec,
  McpServerConfig,
  SessionGoalState,
  SessionSummary,
  ToolCallRecord,
  WorkbenchArtifact,
  WorkflowMode,
  WorkspaceToolName,
} from "../../shared/protocol";
import type { TurnCheckpointCollector } from "../checkpoint-store";
import type { VatreDatabase } from "../db";
import { scanDiscoveredSkills } from "../extensions-store";
import {
  type BackgroundJobManager,
  JOB_KILL_TOOL_DEF,
  JOB_LIST_TOOL_DEF,
  JOB_OUTPUT_TOOL_DEF,
  JOB_START_TOOL_DEF,
} from "../job-manager";
import { resolveLocalPolicy } from "../local-qwen-probe";
import { executeMathDocManage, MATH_DOC_MANAGE_TOOL_DEF } from "../math-doc-engine";
import { executeMathGeneratePlot, MATH_GENERATE_PLOT_TOOL_DEF } from "../math-plot-engine";
import { executeMathSympySolve, MATH_SYMPY_SOLVE_TOOL_DEF } from "../math-solver";
import {
  callExternalMcpTool,
  isReadOnlyExternalMcpTool,
  MCP_CALL_TOOL_DEF,
} from "../mcp-client";
import { buildClaudeStyleMemoryPrompt, executeMemoryManageTool } from "../memory-store";
import { executeOfficeDocumentTool, OFFICE_DOCUMENT_TOOL_DEF } from "../office-doc-tools";
import type { ToolSchemaDef } from "../providers/types";
import { SEARCH_QUESTION_BANK_TOOL_DEF, searchLocalQuestionBank } from "../question-bank";
import { normalizeIncomingSteps } from "../runtime/step-checklist";
import { executeShuyanqiaoOcrRepair, SHUYANQIAO_OCR_REPAIR_TOOL_DEF } from "../shuyanqiao-bridge";
import { DELEGATE_SUBAGENTS_TOOL_DEF, executeDelegateSubagents } from "../subagent-runner";
import {
  executeWebFetch,
  executeWebSearch,
  WEB_FETCH_TOOL_DEF,
  WEB_SEARCH_TOOL_DEF,
} from "../web-tools";
import {
  describeToolCall,
  executeWorkspaceTool,
  isHardBlockedDestructiveCommand,
  needsUserApproval,
} from "../workspace-tools";

export const WORKSPACE_TOOL_NAMES = new Set<string>([
  "list_files",
  "search_text",
  "read_file",
  "write_file",
  "edit_file",
  "run_command",
]);

const EXTENDED_TOOL_NAMES = new Set<string>([
  "math_sympy_solve",
  "math_generate_plot",
  "math_doc_manage",
  "office_document_tool",
  "shuyanqiao_ocr_repair",
  "delegate_subagents",
  "job_start",
  "job_list",
  "job_output",
  "job_kill",
  "search_question_bank",
  "mcp_call_tool",
  "web_search",
  "web_fetch",
]);

export interface ToolRuntimeHost {
  db: VatreDatabase;
  jobs: BackgroundJobManager;
  runningSessionIds(): ReadonlySet<string>;
  emit(event: ChatStreamEvent): void;
  sessionApprovedCategories: Map<string, Set<string>>;
  resolveSessionExecutionTarget(sessionId: string): Promise<{
    session: SessionSummary;
    connection: ConnectionConfig;
    apiKey?: string;
    plannerConnection: ConnectionConfig;
    plannerApiKey?: string;
  }>;
  waitForUserApproval(
    sessionId: string,
    messageId: string,
    toolCall: ToolCallRecord,
    preview: string,
    signal: AbortSignal,
  ): Promise<ApprovalDecision>;
  waitForUserQuestion(opts: {
    sessionId: string;
    assistantMessage: ChatMessage;
    call: { id: string; argsJson: string };
    signal: AbortSignal;
  }): Promise<AgentStepRecord["toolCalls"][number]>;
}

/**
 * 构建单个运行轮次的动态上下文、可用只读工具集与全量工具集。
 */
export function buildAgentRuntimeContext(opts: {
  db: VatreDatabase;
  boundWorkspaceRoot: string | null;
  agentCwd: string;
  projectId?: string | null;
  projectCustomInstructions?: string;
}): {
  extraSystemPrompt?: string;
  extraReadOnlyTools: ToolSchemaDef[];
  extraAllTools: ToolSchemaDef[];
  mcpServers: McpServerConfig[];
} {
  const { db, boundWorkspaceRoot, agentCwd, projectId, projectCustomInstructions } = opts;
  const promptBlocks: string[] = [];
  const memoryAndRules = buildClaudeStyleMemoryPrompt({
    dataDir: db.dataDir,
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

  const enabledSkills = scanDiscoveredSkills(db, boundWorkspaceRoot)
    .filter((s) => s.enabled)
    .sort((a, b) => {
      const rank = { workspace: 0, builtin: 1, user: 2 } as const;
      return rank[a.scope] - rank[b.scope];
    })
    .slice(0, 28);

  if (enabledSkills.length > 0) {
    const skillLines = enabledSkills.map(
      (s) => `- **${s.name}** (${s.scope}) [SKILL.md: ${s.filePath}]: ${s.description.slice(0, 140)}`,
    );
    promptBlocks.push(
      `[已激活技能清单（遇对应场景可直接用 read_file 读取 SKILL.md 按指引执行）]\n${skillLines.join("\n")}`,
    );
  }

  const settings = db.getSettings();
  const mcpServers = db.listMcpServers();
  const extraReadOnlyTools: ToolSchemaDef[] = [
    WEB_SEARCH_TOOL_DEF,
    WEB_FETCH_TOOL_DEF,
    DELEGATE_SUBAGENTS_TOOL_DEF,
    JOB_LIST_TOOL_DEF,
    JOB_OUTPUT_TOOL_DEF,
  ];
  const extraAllTools: ToolSchemaDef[] = [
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
    extraReadOnlyTools.push(MATH_SYMPY_SOLVE_TOOL_DEF);
    extraAllTools.push(MATH_SYMPY_SOLVE_TOOL_DEF, MATH_GENERATE_PLOT_TOOL_DEF);
  }

  const mathDocOn = mcpServers.some(
    (s) => s.builtinId === "vatre-math-doc" && s.enabled,
  );
  if (mathDocOn) {
    extraAllTools.push(MATH_DOC_MANAGE_TOOL_DEF, OFFICE_DOCUMENT_TOOL_DEF);
  } else {
    extraAllTools.push(OFFICE_DOCUMENT_TOOL_DEF);
  }

  const shuyanqiaoOn = mcpServers.some(
    (s) => s.builtinId === "vatre-shuyanqiao" && s.enabled,
  );
  if (shuyanqiaoOn) {
    extraAllTools.push(SHUYANQIAO_OCR_REPAIR_TOOL_DEF);
  }

  const questionBankOn = mcpServers.some(
    (s) => s.builtinId === "vatre-question-bank" && s.enabled,
  );
  const hasSearchDirs = settings.questionBankDirs.length > 0 || Boolean(boundWorkspaceRoot);
  if (questionBankOn && hasSearchDirs) {
    extraReadOnlyTools.push(SEARCH_QUESTION_BANK_TOOL_DEF);
    extraAllTools.push(SEARCH_QUESTION_BANK_TOOL_DEF);
  }

  const readyExternalMcps = mcpServers.filter(
    (s) => s.transport !== "builtin" && s.enabled && s.toolNames.length > 0,
  );
  if (readyExternalMcps.length > 0) {
    extraAllTools.push(MCP_CALL_TOOL_DEF);
    const mcpLines = readyExternalMcps.map(
      (s) => `- 服务 ID \`${s.id}\`（${s.name}）：暴露工具 ${s.toolNames.join("、")}`,
    );
    if (readyExternalMcps.some((s) => s.id === "local-cua-driver")) {
      mcpLines.push(
        "- 桌面 GUI 操控（local-cua-driver）推荐闭环：先调 `get_accessibility_tree` 获取实时窗口元素快照 token，不确定参数可先设 `inspectSchema: true`，再执行点击/键入并再次核验窗口状态。",
      );
    }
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
    extraReadOnlyTools,
    extraAllTools,
    mcpServers,
  };
}

/**
 * 统一判定任意工具调用是否会产生写盘、进程或外部状态变更（只读规划/访谈阶段禁行）。
 */
export function isMutatingToolCall(name: string, parsedArgs: Record<string, unknown>): boolean {
  if (name === "write_file" || name === "edit_file" || name === "run_command") return true;
  const action = String(parsedArgs.action ?? "");
  if (name === "memory_manage") return action === "save" || action === "delete";
  if (name === "math_generate_plot") return true;
  if (name === "math_doc_manage") return action !== "lint_typography";
  if (name === "office_document_tool") {
    return (
      action === "create_pdf" ||
      action === "create_docx" ||
      action === "create_xlsx" ||
      action === "create_pptx"
    );
  }
  if (name === "shuyanqiao_ocr_repair") return action === "ocr_and_normalize";
  if (name === "mcp_call_tool") {
    return !isReadOnlyExternalMcpTool(
      String(parsedArgs.toolName ?? ""),
      Boolean(parsedArgs.inspectSchema),
    );
  }
  return name === "job_start" || name === "job_kill";
}

function executePublishArtifact(
  host: ToolRuntimeHost,
  opts: {
    sessionId: string;
    assistantMessage: ChatMessage;
    workflowMode: WorkflowMode;
    call: { id: string; argsJson: string };
    maybeFlush: (force?: boolean) => void;
    onPublished?: (artifact: WorkbenchArtifact) => void;
  },
): AgentStepRecord["toolCalls"][number] {
  const { sessionId, assistantMessage, workflowMode, call, maybeFlush, onPublished } = opts;
  const raw = safeJsonParseObj(call.argsJson);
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

  const artifact = host.db.upsertArtifact({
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
  host.emit({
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

function executeUpdateGoal(
  host: ToolRuntimeHost,
  opts: {
    sessionId: string;
    currentGoal: SessionGoalState;
    call: { id: string; argsJson: string };
    onGoalChange: (next: SessionGoalState) => void;
  },
): AgentStepRecord["toolCalls"][number] {
  const { sessionId, currentGoal, call, onGoalChange } = opts;
  const raw = safeJsonParseObj(call.argsJson);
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
  const updated = host.db.updateSessionGoalState(sessionId, nextGoal, host.runningSessionIds());
  onGoalChange(nextGoal);
  host.emit({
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

function executeUpdateSteps(
  host: ToolRuntimeHost,
  opts: {
    sessionId: string;
    assistantMessage: ChatMessage;
    call: { id: string; argsJson: string };
    maybeFlush: (force?: boolean) => void;
  },
): AgentStepRecord["toolCalls"][number] {
  const { sessionId, assistantMessage, call, maybeFlush } = opts;
  const raw = safeJsonParseObj(call.argsJson);
  const nextSteps = normalizeIncomingSteps(raw, assistantMessage.taskSteps);
  if (nextSteps.length > 0) {
    assistantMessage.taskSteps = nextSteps;
    host.emit({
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

async function requestApprovalGate(
  host: ToolRuntimeHost,
  opts: {
    sessionId: string;
    assistantMessage: ChatMessage;
    record: ToolCallRecord;
    riskLevel: ToolCallRecord["riskLevel"];
    commandText?: string;
    approvalCategory: string;
    previewText: string;
    denyMessage: string;
    signal: AbortSignal;
    maybeFlush: (force?: boolean) => void;
  },
): Promise<{ allowed: true } | { allowed: false; deniedResult: AgentStepRecord["toolCalls"][number] }> {
  const {
    sessionId,
    assistantMessage,
    record,
    riskLevel,
    commandText,
    approvalCategory,
    previewText,
    denyMessage,
    signal,
    maybeFlush,
  } = opts;
  const latestSession = host.db.getSessionSummary(sessionId, host.runningSessionIds());
  const permMode = latestSession?.permissionMode ?? "ask";
  const approvedCats = host.sessionApprovedCategories.get(sessionId);

  if (!needsUserApproval(permMode, riskLevel, commandText, approvedCats)) {
    return { allowed: true };
  }

  record.status = "awaiting_approval";
  host.emit({
    type: "tool.started",
    sessionId,
    messageId: assistantMessage.id,
    toolCall: { ...record },
  });
  maybeFlush(true);

  const decision = await host.waitForUserApproval(
    sessionId,
    assistantMessage.id,
    record,
    previewText,
    signal,
  );
  if (signal.aborted) {
    throw new DOMException("Aborted", "AbortError");
  }
  if (decision === "deny") {
    record.status = "denied";
    record.isError = true;
    record.output = denyMessage;
    record.endedAt = Date.now();
    host.emit({
      type: "tool.completed",
      sessionId,
      messageId: assistantMessage.id,
      toolCall: { ...record },
    });
    return {
      allowed: false,
      deniedResult: {
        id: record.id,
        name: record.name,
        argsJson: record.argsJson,
        output: record.output,
        isError: true,
      },
    };
  }
  if (decision === "approve_session") {
    let set = host.sessionApprovedCategories.get(sessionId);
    if (!set) {
      set = new Set<string>();
      host.sessionApprovedCategories.set(sessionId, set);
    }
    set.add(approvalCategory);
  }
  record.status = "running";
  host.emit({
    type: "tool.started",
    sessionId,
    messageId: assistantMessage.id,
    toolCall: { ...record },
  });
  return { allowed: true };
}

function buildExtendedToolMetadata(
  name: ExecutableToolName,
  args: Record<string, unknown>,
  rawArgsJson: string,
  callId: string,
): ToolCallRecord {
  const isExternalMcp = name === "mcp_call_tool";
  const isJobMutating = name === "job_start" || name === "job_kill";
  const actionTag = String(args.action ?? "");
  const externalInspectSchema = isExternalMcp && Boolean(args.inspectSchema);
  const externalMcpRiskLevel: "read" | "command" =
    isExternalMcp && isReadOnlyExternalMcpTool(String(args.toolName ?? ""), externalInspectSchema)
      ? "read"
      : "command";

  const title =
    name === "math_sympy_solve"
      ? `SymPy 符号验算（${String(args.operation ?? "simplify")}）`
      : name === "math_generate_plot"
        ? `SymPy 矢量配图（${String(args.mode ?? "function_2d")}）`
        : name === "math_doc_manage"
          ? `数学讲义排版引擎（${actionTag || "lint_typography"}）`
          : name === "office_document_tool"
            ? `办公文档与表格工具（${actionTag || "inspect"}）`
            : name === "shuyanqiao_ocr_repair"
              ? `数研桥 18765 对照修复（${actionTag || "health"}）`
              : name === "delegate_subagents"
                ? `多子智能体协同（${Array.isArray(args.tasks) ? args.tasks.length : 0} 个角色）`
                : name === "job_start"
                  ? `启动后台进程 ${String(args.command ?? "").slice(0, 32)}`
                  : name === "job_list"
                    ? "列出托管后台进程"
                    : name === "job_output"
                      ? `查看后台进程输出 (${String(args.jobId ?? "")})`
                      : name === "job_kill"
                        ? `终止后台进程 (${String(args.jobId ?? "")})`
                        : name === "search_question_bank"
                          ? `检索本地题库「${String(args.query ?? "").slice(0, 24)}」`
                          : name === "web_search"
                            ? `联网搜索「${String(args.query ?? "").slice(0, 24)}」`
                            : name === "web_fetch"
                              ? `抓取网页 ${String(args.url ?? "").slice(0, 42)}`
                              : `调用 MCP 工具 ${String(args.toolName ?? "")}`;

  const deliverablePath =
    name === "math_doc_manage" ||
    name === "office_document_tool" ||
    name === "shuyanqiao_ocr_repair"
      ? String(args.filePath ?? args.outputPath ?? "").trim()
      : name === "math_generate_plot"
        ? String(args.outputPath ?? args.slug ?? "").trim()
        : "";

  const target =
    name === "math_sympy_solve"
      ? String(args.expression ?? "").slice(0, 60)
      : name === "math_generate_plot" || name === "math_doc_manage"
        ? String(args.title ?? args.slug ?? args.filePath ?? "").slice(0, 60)
        : name === "office_document_tool" || name === "shuyanqiao_ocr_repair"
          ? String(args.filePath ?? args.outputPath ?? actionTag).slice(0, 60)
          : name === "delegate_subagents"
            ? String(args.mode ?? "parallel")
            : name === "job_start"
              ? String(args.command ?? "").slice(0, 80)
              : name === "job_list" || name === "job_output" || name === "job_kill"
                ? String(args.jobId ?? "all").slice(0, 60)
                : name === "search_question_bank" || name === "web_search"
                  ? String(args.query ?? "").slice(0, 60)
                  : name === "web_fetch"
                    ? String(args.url ?? "").slice(0, 80)
                    : `${String(args.serverId ?? "")}:${String(args.toolName ?? "")}`;

  return {
    id: callId,
    name,
    argsJson: rawArgsJson,
    title,
    target,
    ...(deliverablePath ? { filePath: deliverablePath } : {}),
    ...(name === "search_question_bank" || name === "web_search"
      ? { searchQuery: String(args.query ?? "").slice(0, 80) }
      : {}),
    riskLevel: isJobMutating
      ? "command"
      : isExternalMcp
        ? externalMcpRiskLevel
        : name === "math_generate_plot" ||
            (name === "math_doc_manage" && actionTag !== "lint_typography") ||
            (name === "office_document_tool" &&
              (actionTag === "create_pdf" ||
                actionTag === "create_docx" ||
                actionTag === "create_xlsx" ||
                actionTag === "create_pptx"))
          ? "write"
          : "read",
    status: "running",
    startedAt: Date.now(),
  };
}

async function executeExtendedToolCall(
  host: ToolRuntimeHost,
  opts: {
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
  },
): Promise<AgentStepRecord["toolCalls"][number]> {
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
  const args = safeJsonParseObj(call.argsJson);
  const record = buildExtendedToolMetadata(call.name, args, call.argsJson, call.id);
  const isExternalMcp = call.name === "mcp_call_tool";
  const isJobMutating = call.name === "job_start" || call.name === "job_kill";
  const externalInspectSchema = isExternalMcp && Boolean(args.inspectSchema);

  assistantMessage.toolCalls.push(record);
  host.emit({
    type: "tool.started",
    sessionId,
    messageId: assistantMessage.id,
    toolCall: { ...record },
  });

  if (isExternalMcp || isJobMutating) {
    const jobCmd = call.name === "job_start" ? String(args.command ?? "") : undefined;
    if (jobCmd && isHardBlockedDestructiveCommand(jobCmd)) {
      record.status = "denied";
      record.isError = true;
      record.output = `安全拦截：命令「${jobCmd}」属于高危破坏性操作，禁止后台启动。`;
      record.endedAt = Date.now();
      host.emit({
        type: "tool.completed",
        sessionId,
        messageId: assistantMessage.id,
        toolCall: { ...record },
      });
      return { id: call.id, name: call.name, argsJson: call.argsJson, output: record.output, isError: true };
    }
    const gate = await requestApprovalGate(host, {
      sessionId,
      assistantMessage,
      record,
      riskLevel: record.riskLevel,
      commandText: jobCmd,
      approvalCategory: "command",
      previewText: isJobMutating
        ? call.name === "job_start"
          ? `启动后台进程：\n工作目录：${agentWorkspaceRoot}\n命令：${String(args.command ?? "")}`
          : `终止后台进程：${String(args.jobId ?? "")}`
        : `MCP 服务：${String(args.serverId ?? "")}\n工具名：${String(args.toolName ?? "")}\n参数：\n${JSON.stringify(args.arguments ?? {}, null, 2)}`,
      denyMessage: isJobMutating ? "用户拒绝执行后台进程管理操作。" : "用户拒绝执行外部 MCP 工具调用。",
      signal: controller.signal,
      maybeFlush,
    });
    if (!gate.allowed) return gate.deniedResult;
  }

  const pushArtifactToWorkbench = (input: {
    kind: ArtifactKind;
    title: string;
    content: string;
    meta?: Record<string, unknown>;
  }) => {
    const artifact = host.db.upsertArtifact({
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
    host.emit({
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
      dataDir: host.db.dataDir,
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
    const shuyanServer = host.db.listMcpServers().find((s) => s.builtinId === "vatre-shuyanqiao");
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
    const target = await host.resolveSessionExecutionTarget(sessionId);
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
    const subApproved = host.sessionApprovedCategories.get(sessionId) ?? new Set<string>();
    if (!host.sessionApprovedCategories.has(sessionId)) {
      host.sessionApprovedCategories.set(sessionId, subApproved);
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
      db: host.db,
      jobManager: host.jobs,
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
        host.emit({
          type: "tool.started",
          sessionId,
          messageId: assistantMessage.id,
          toolCall: { ...subRec },
        });
        maybeFlush(true);
        const decision = await host.waitForUserApproval(
          sessionId,
          assistantMessage.id,
          subRec,
          reqOpts.preview,
          controller.signal,
        );
        subRec.status = decision === "deny" ? "denied" : "completed";
        subRec.endedAt = Date.now();
        host.emit({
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
        host.emit({
          type: "subagent.updated",
          sessionId,
          messageId: assistantMessage.id,
          subagent: sub,
        });
        host.db.updateMessageSubagentRuns(assistantMessage.id, list);
      },
      onArtifactPublished: (art) => pushArtifactToWorkbench(art),
      onCheckpointCreated: (cp) => {
        host.emit({
          type: cp.isNew ? "checkpoint.created" : "checkpoint.updated",
          sessionId,
          messageId: assistantMessage.id,
          checkpoint: cp.checkpoint,
        });
      },
    });
    execRes = { output: subRes.output, isError: !subRes.ok };
  } else if (call.name === "job_start") {
    const jr = host.jobs.startJob({
      sessionId,
      workspaceRoot: agentWorkspaceRoot,
      command: String(args.command ?? ""),
      cwd: typeof args.cwd === "string" ? args.cwd : undefined,
    });
    execRes = { output: jr.output, isError: !jr.ok };
  } else if (call.name === "job_list") {
    const list = host.jobs.listJobs(args.allSessions ? undefined : sessionId);
    execRes = { output: JSON.stringify(list, null, 2) };
  } else if (call.name === "job_output") {
    const jr = host.jobs.getJobOutput(String(args.jobId ?? ""), Number(args.tailChars ?? 4000));
    execRes = { output: jr.output, isError: !jr.ok };
  } else if (call.name === "job_kill") {
    const jr = await host.jobs.killJob(String(args.jobId ?? ""));
    execRes = { output: jr.output, isError: !jr.ok };
  } else if (call.name === "search_question_bank") {
    const dirs = [
      ...host.db.getSettings().questionBankDirs,
      ...(boundWorkspaceRoot ? [boundWorkspaceRoot] : []),
    ];
    const searchRes = searchLocalQuestionBank({
      query: String(args.query ?? ""),
      dirs,
      limit: Number(args.limit ?? 8) || 8,
    });
    execRes = { output: JSON.stringify(searchRes, null, 2) };
  } else if (call.name === "web_search") {
    execRes = await executeWebSearch(args, controller.signal);
  } else if (call.name === "web_fetch") {
    execRes = await executeWebFetch(args, controller.signal);
  } else {
    const serverId = String(args.serverId ?? "").trim();
    const toolName = String(args.toolName ?? "").trim();
    const server = host.db.getMcpServer(serverId);
    if (!server || !server.enabled) {
      execRes = { output: `未找到或未启用 ID 为「${serverId}」的 MCP 服务。`, isError: true };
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
  host.emit({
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

async function executeWorkspaceCall(
  host: ToolRuntimeHost,
  opts: {
    sessionId: string;
    assistantMessage: ChatMessage;
    workspaceRoot: string;
    hasBoundWorkspace: boolean;
    collector?: TurnCheckpointCollector;
    call: { id: string; name: AgentToolName; argsJson: string };
    controller: AbortController;
    maybeFlush: (force?: boolean) => void;
  },
): Promise<AgentStepRecord["toolCalls"][number]> {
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
  host.emit({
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
    host.emit({
      type: "tool.completed",
      sessionId,
      messageId: assistantMessage.id,
      toolCall: { ...record },
    });
    return { id: call.id, name: wsName, argsJson: call.argsJson, output: record.output, isError: true };
  }

  const gate = await requestApprovalGate(host, {
    sessionId,
    assistantMessage,
    record,
    riskLevel: meta.riskLevel,
    commandText: cmdStr,
    approvalCategory: meta.riskLevel,
    previewText: meta.preview,
    denyMessage: "用户拒绝执行此工作区操作。",
    signal: controller.signal,
    maybeFlush,
  });
  if (!gate.allowed) return gate.deniedResult;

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
    host.emit({
      type: execRes.checkpointUpdate.isNew ? "checkpoint.created" : "checkpoint.updated",
      sessionId,
      messageId: assistantMessage.id,
      checkpoint: execRes.checkpointUpdate.checkpoint,
    });
  }

  host.emit({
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

/**
 * 统一工具调度入口：集中执行只读守卫、扩展/MCP/子智能体/工作区路由与结构化轨迹落库。
 */
export async function executeRegisteredToolCall(
  host: ToolRuntimeHost,
  opts: {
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
  },
): Promise<AgentStepRecord["toolCalls"][number]> {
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
    return host.waitForUserQuestion({ sessionId, assistantMessage, call, signal: controller.signal });
  }
  if (call.name === "publish_artifact") {
    return executePublishArtifact(host, { sessionId, assistantMessage, workflowMode, call, maybeFlush, onPublished });
  }
  if (call.name === "update_steps") {
    return executeUpdateSteps(host, { sessionId, assistantMessage, call, maybeFlush });
  }
  if (call.name === "update_goal_state" && currentGoal && onGoalChange) {
    return executeUpdateGoal(host, { sessionId, currentGoal, call, onGoalChange });
  }
  if (call.name === "memory_manage") {
    const memArgs = safeJsonParseObj(call.argsJson);
    const memAction = String(memArgs.action ?? "list");
    if (readOnlyWorkspace && isMutatingToolCall(call.name, memArgs)) {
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
    host.emit({ type: "tool.started", sessionId, messageId: assistantMessage.id, toolCall: { ...memRecord } });
    const res = executeMemoryManageTool({
      dataDir: host.db.dataDir,
      workspaceRoot: boundWorkspaceRoot,
      projectId,
      args: memArgs,
    });
    memRecord.status = res.isError ? "error" : "completed";
    memRecord.isError = res.isError;
    memRecord.output = res.output;
    memRecord.endedAt = Date.now();
    host.emit({ type: "tool.completed", sessionId, messageId: assistantMessage.id, toolCall: { ...memRecord } });
    maybeFlush();
    return {
      id: call.id,
      name: call.name,
      argsJson: call.argsJson,
      output: res.output,
      ...(res.isError ? { isError: true } : {}),
    };
  }

  if (EXTENDED_TOOL_NAMES.has(call.name)) {
    if (readOnlyWorkspace) {
      const parsedArgs = safeJsonParseObj(call.argsJson);
      if (isMutatingToolCall(call.name, parsedArgs)) {
        const parsedAction = String(parsedArgs.action ?? "");
        return {
          id: call.id,
          name: call.name,
          argsJson: call.argsJson,
          output: `当前处于只读规划/访谈阶段，禁止直接执行生成、进程写控制或落盘工具（${call.name} ${parsedAction}）。`,
          isError: true,
        };
      }
    }
    return executeExtendedToolCall(host, {
      sessionId,
      assistantMessage,
      agentWorkspaceRoot: workspaceRoot,
      boundWorkspaceRoot,
      readOnlyWorkspace,
      collector,
      call: { id: call.id, name: call.name as ExecutableToolName, argsJson: call.argsJson },
      controller,
      maybeFlush,
      onPublished,
    });
  }

  if (readOnlyWorkspace && isMutatingToolCall(call.name, {})) {
    return {
      id: call.id,
      name: call.name,
      argsJson: call.argsJson,
      output: `当前处于只读规划/访谈阶段，禁止直接执行修改或命令工具（${call.name}）。`,
      isError: true,
    };
  }

  return executeWorkspaceCall(host, {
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
