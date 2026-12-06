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
  SessionGoalState,
  SessionSummary,
  ToolCallRecord,
  TurnPatternTrace,
  WorkbenchArtifact,
  WorkflowMode,
  WorkspaceToolName,
} from "../../shared/protocol";
import type { TurnCheckpointCollector } from "../checkpoint-store";
import type { VatraDatabase } from "../db";
import type { BackgroundJobManager } from "../job-manager";
import { resolveLocalPolicy } from "../local-qwen-probe";
import { executeMathDocManage } from "../math-doc-engine";
import { executeMathGeneratePlot } from "../math-plot-engine";
import { executeMathSympySolve } from "../math-solver";
import { callExternalMcpTool, isReadOnlyExternalMcpTool } from "../mcp-client";
import { executeMemoryManageTool } from "../memory-store";
import { executeOfficeDocumentTool } from "../office-doc-tools";
import { searchLocalQuestionBank } from "../question-bank";
import {
  executeEvaluateAndOptimizeTool,
  executePromptChainTool,
} from "../runtime/quality-loops";
import { analyzeChecklistTransition, normalizeIncomingSteps } from "../runtime/step-checklist";
import { executeShuyanqiaoOcrRepair } from "../shuyanqiao-bridge";
import { executeDelegateSubagents } from "../subagent-runner";
import { executeWebFetch, executeWebSearch } from "../web-tools";
import {
  describeToolCall,
  executeWorkspaceTool,
  isHardBlockedDestructiveCommand,
  needsUserApproval,
} from "../workspace-tools";
import {
  EXTENDED_TOOL_NAMES,
  isMutatingToolCall,
  WORKSPACE_TOOL_NAMES,
} from "./tool-policy";

export interface ToolRuntimeHost {
  db: VatraDatabase;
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
  ): Promise<{ decision: ApprovalDecision | "timeout"; feedback?: string }>;
  waitForUserQuestion(opts: {
    sessionId: string;
    assistantMessage: ChatMessage;
    call: { id: string; argsJson: string };
    signal: AbortSignal;
  }): Promise<AgentStepRecord["toolCalls"][number]>;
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

function mutatePatternTrace(
  host: ToolRuntimeHost,
  assistantMessage: ChatMessage,
  sessionId: string,
  updater: (trace: TurnPatternTrace) => void,
): void {
  const nextTrace: TurnPatternTrace = { ...(assistantMessage.patternTrace ?? {}) };
  updater(nextTrace);
  assistantMessage.patternTrace = nextTrace;
  host.db.updateMessagePatternTrace(assistantMessage.id, nextTrace);
  host.emit({
    type: "trace.updated",
    sessionId,
    messageId: assistantMessage.id,
    patternTrace: { ...nextTrace },
  });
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
  const prevSteps = assistantMessage.taskSteps;
  const nextSteps = normalizeIncomingSteps(raw, prevSteps);
  const explicitReason = typeof raw.adjustmentReason === "string" ? raw.adjustmentReason : undefined;
  const transition = analyzeChecklistTransition(prevSteps, nextSteps, explicitReason);

  if (nextSteps.length > 0) {
    assistantMessage.taskSteps = nextSteps;
    host.emit({
      type: "steps.updated",
      sessionId,
      messageId: assistantMessage.id,
      steps: nextSteps,
    });
    if (transition.revised && transition.reason) {
      mutatePatternTrace(host, assistantMessage, sessionId, (tr) => {
        const list = [...(tr.planRevisions ?? [])];
        list.push({
          revision: list.length + 1,
          reason: transition.reason!,
          updatedAt: Date.now(),
        });
        tr.planRevisions = list;
      });
    }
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
      ...(transition.revised ? { planRevised: true, reason: transition.reason } : {}),
      ...(transition.dependencyWarnings.length > 0 ? { dependencyWarnings: transition.dependencyWarnings } : {}),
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

  const approvalRes = await host.waitForUserApproval(
    sessionId,
    assistantMessage.id,
    record,
    previewText,
    signal,
  );
  if (signal.aborted) {
    throw new DOMException("Aborted", "AbortError");
  }
  mutatePatternTrace(host, assistantMessage, sessionId, (tr) => {
    const list = [...(tr.hitlDecisions ?? [])];
    list.push({
      id: record.id,
      toolName: record.name,
      title: record.title,
      decision: approvalRes.decision,
      ...(approvalRes.feedback ? { feedback: approvalRes.feedback } : {}),
      decidedAt: Date.now(),
    });
    tr.hitlDecisions = list;
  });

  if (approvalRes.decision === "revise") {
    record.status = "denied";
    record.isError = true;
    record.output = `[人工审核：修改方案] 用户要求按以下意见调整方案与参数后再执行：${approvalRes.feedback || "请重新评估或调整参数"}`;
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
  if (approvalRes.decision === "deny" || approvalRes.decision === "timeout") {
    record.status = "denied";
    record.isError = true;
    record.output =
      approvalRes.decision === "timeout"
        ? "人工审核超时未响应，已安全中止该操作。"
        : denyMessage;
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
  if (approvalRes.decision === "approve_session") {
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
                : name === "run_prompt_chain"
                  ? `提示词链多阶段处理「${String(args.goal ?? "").slice(0, 24)}」`
                  : name === "evaluate_and_optimize"
                    ? `${args.mode === "reflection" ? "自我反思审校" : "独立评估与优化闭环"}`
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
            : name === "run_prompt_chain"
              ? String(args.goal ?? "prompt_chain").slice(0, 60)
              : name === "evaluate_and_optimize"
                ? String(args.mode ?? "evaluator_optimizer")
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
    const shuyanServer = host.db.listMcpServers().find((s) => s.builtinId === "vatra-shuyanqiao");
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

    const existingWaves = (assistantMessage.subagentRuns ?? []).reduce(
      (maxW, item) => Math.max(maxW, item.wave ?? 1),
      0,
    );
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
      waveNumber: existingWaves + 1,
      existingRecords: assistantMessage.subagentRuns ?? [],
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
        const resApproval = await host.waitForUserApproval(
          sessionId,
          assistantMessage.id,
          subRec,
          reqOpts.preview,
          controller.signal,
        );
        mutatePatternTrace(host, assistantMessage, sessionId, (tr) => {
          const list = [...(tr.hitlDecisions ?? [])];
          list.push({
            id: subRec.id,
            toolName: subRec.name,
            title: subRec.title,
            decision: resApproval.decision,
            ...(resApproval.feedback ? { feedback: resApproval.feedback } : {}),
            decidedAt: Date.now(),
          });
          tr.hitlDecisions = list;
        });
        subRec.status =
          resApproval.decision === "deny" || resApproval.decision === "timeout" || resApproval.decision === "revise"
            ? "denied"
            : "completed";
        subRec.endedAt = Date.now();
        host.emit({
          type: "tool.completed",
          sessionId,
          messageId: assistantMessage.id,
          toolCall: { ...subRec },
        });
        return resApproval;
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
      onMultiAgentUpdated: (collab) => {
        mutatePatternTrace(host, assistantMessage, sessionId, (tr) => {
          tr.multiAgent = collab;
        });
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
  } else if (call.name === "run_prompt_chain" || call.name === "evaluate_and_optimize") {
    const target = await host.resolveSessionExecutionTarget(sessionId);
    const loopTarget = {
      db: host.db,
      sessionId,
      assistantMessageId: assistantMessage.id,
      phase: (readOnlyWorkspace ? "plan" : target.session.dualModelEnabled ? "execute" : "single") as "plan" | "execute" | "single",
      connection: target.connection,
      apiKey: target.apiKey,
      modelId: target.session.dualModelEnabled ? target.session.executorModelId : target.session.modelId,
      reasoningEffort: target.session.dualModelEnabled
        ? target.session.executorReasoningEffort
        : target.session.reasoningEffort,
      evaluatorConnection: target.session.dualModelEnabled ? target.plannerConnection : undefined,
      evaluatorApiKey: target.session.dualModelEnabled ? target.plannerApiKey : undefined,
      evaluatorModelId: target.session.dualModelEnabled ? target.session.plannerModelId : undefined,
      evaluatorEffort: target.session.dualModelEnabled ? target.session.plannerReasoningEffort : undefined,
      signal: controller.signal,
    };
    if (call.name === "run_prompt_chain") {
      const chainRes = await executePromptChainTool(loopTarget, args, (stages) => {
        mutatePatternTrace(host, assistantMessage, sessionId, (tr) => {
          tr.promptChain = stages;
        });
      });
      execRes = { output: chainRes.output, isError: chainRes.isError };
    } else {
      const qlRes = await executeEvaluateAndOptimizeTool(loopTarget, args, (qTrace) => {
        mutatePatternTrace(host, assistantMessage, sessionId, (tr) => {
          tr.qualityLoop = qTrace;
        });
      });
      execRes = { output: qlRes.output, isError: qlRes.isError };
    }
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
  if (execRes.meta?.fileActionKind) record.fileActionKind = execRes.meta.fileActionKind;
  if (execRes.meta?.diffPatch) record.diffPatch = execRes.meta.diffPatch;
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
    if (res.savedTrace) {
      const savedEntry = res.savedTrace;
      mutatePatternTrace(host, assistantMessage, sessionId, (tr) => {
        const prev = tr.memory ?? { recalled: [], saved: [] };
        const filtered = prev.saved.filter(
          (item) => !(item.scope === savedEntry.scope && item.slug === savedEntry.slug),
        );
        tr.memory = {
          recalled: prev.recalled,
          saved: [...filtered, savedEntry],
        };
      });
    }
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
