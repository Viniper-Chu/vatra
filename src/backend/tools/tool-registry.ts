import { repairAndParseToolArgs, safeJsonParseObj } from "../../shared/path-utils";
import type {
  AgentStepRecord,
  AgentToolName,
  ArtifactKind,
  ChatMessage,
  ExecutableToolName,
  GoalCriterionItem,
  MathCanvasSpec,
  SessionGoalState,
  SubagentRunRecord,
  ToolCallRecord,
  WorkbenchArtifact,
  WorkflowMode,
  WorkspaceToolName,
} from "../../shared/protocol";
import type { TurnCheckpointCollector } from "../checkpoint-store";
import { executeMemoryManageTool } from "../memory-store";
import { analyzeChecklistTransition, normalizeIncomingSteps } from "../runtime/step-checklist";
import {
  describeToolCall,
  executeWorkspaceTool,
  isHardBlockedDestructiveCommand,
} from "../workspace-tools";
import { executeExtendedToolCall } from "./extended-tool-executor";
import {
  EXTENDED_TOOL_NAMES,
  isMutatingToolCall,
  WORKSPACE_TOOL_NAMES,
} from "./tool-policy";
import {
  mutatePatternTrace,
  requestApprovalGate,
  type ToolRuntimeHost,
} from "./tool-runtime-host";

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

async function executeWorkspaceCall(
  host: ToolRuntimeHost,
  opts: {
    sessionId: string;
    assistantMessage: ChatMessage;
    workspaceRoot: string;
    hasBoundWorkspace: boolean;
    collector?: TurnCheckpointCollector;
    call: { id: string; name: AgentToolName; argsJson: string };
    subagent?: SubagentRunRecord;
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
  const parsedArgsRes = repairAndParseToolArgs(call.argsJson);
  const meta = describeToolCall(workspaceRoot, wsName, call.argsJson, hasBoundWorkspace);
  const record: ToolCallRecord = {
    id: call.id,
    name: wsName,
    argsJson: call.argsJson,
    ...(opts.subagent ? { subagentId: opts.subagent.id } : {}),
    title: opts.subagent ? "[" + opts.subagent.title + "] " + meta.title : meta.title,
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

  if (!parsedArgsRes.ok) {
    record.status = "error";
    record.isError = true;
    record.output = `工具参数 JSON 解析失败（${parsedArgsRes.error}）。若因单次输出内容过长被截断，请先用 write_file 写入基础骨架，再用 code_intelligence(multi_edit) 或 edit_file 分段补全。`;
    record.endedAt = Date.now();
    host.emit({
      type: "tool.completed",
      sessionId,
      messageId: assistantMessage.id,
      toolCall: { ...record },
    });
    return { id: call.id, name: wsName, argsJson: call.argsJson, output: record.output, isError: true };
  }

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
    parsedArgs: parsedArgsRes.value,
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
    crossSessionDepth?: number;
    workflowMode: WorkflowMode;
    collector?: TurnCheckpointCollector;
    call: { id: string; name: AgentToolName; argsJson: string };
    subagent?: SubagentRunRecord;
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
    crossSessionDepth,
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
      subagent: opts.subagent,
      executeChild: async (subagent, child, childController) => {
        try {
          return await executeRegisteredToolCall(host, {
            ...opts,
            controller: childController,
            subagent,
            readOnlyWorkspace: Boolean(readOnlyWorkspace || subagent.readOnly),
            call: child,
          });
        } catch (error) {
          const record = assistantMessage.toolCalls.find(t => t.id === child.id && t.subagentId === subagent.id);
          if (record && (record.status === "running" || record.status === "awaiting_approval")) {
            record.status = childController.signal.aborted ? "denied" : "error";
            record.isError = true;
            record.output = childController.signal.aborted ? "已停止子任务。" : "工具执行异常，请检查已执行结果。";
            record.endedAt = Date.now();
            host.emit({ type: "tool.completed", sessionId, messageId: assistantMessage.id, toolCall: { ...record } });
          }
          throw error;
        }
      },
      boundWorkspaceRoot,
      readOnlyWorkspace,
      crossSessionDepth,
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
    subagent: opts.subagent,
    call,
    controller,
    maybeFlush,
  });
}
