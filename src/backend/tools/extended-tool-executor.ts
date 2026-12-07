import { repairAndParseToolArgs } from "../../shared/path-utils";
import type {
  AgentStepRecord,
  ArtifactKind,
  ChatMessage,
  ExecutableToolName,
  ToolCallRecord,
  WorkbenchArtifact,
  WorkspaceCheckpoint,
} from "../../shared/protocol";
import { executeBrowserAutomateTool } from "../browser-automation";
import type { TurnCheckpointCollector } from "../checkpoint-store";
import { executeCodeIntelligenceTool } from "../code-intelligence";
import { resolveLocalPolicy } from "../local-qwen-probe";
import { executeMathDocManage } from "../math-doc-engine";
import { executeMathGeneratePlot } from "../math-plot-engine";
import { executeMathSympySolve } from "../math-solver";
import { callExternalMcpTool } from "../mcp-client";
import { executeOfficeDocumentTool } from "../office-doc-tools";
import { searchLocalQuestionBank } from "../question-bank";
import {
  executeEvaluateAndOptimizeTool,
  executePromptChainTool,
} from "../runtime/quality-loops";
import { BUILTIN_VATRA_APP_MCP_ID, isSessionMcpToolName } from "../session-mcp-defs";
import { executeShuyanqiaoOcrRepair } from "../shuyanqiao-bridge";
import { executeDelegateSubagents } from "../subagent-runner";
import { executeWebFetch, executeWebSearch } from "../web-tools";
import { isHardBlockedDestructiveCommand } from "../workspace-tools";
import { buildExtendedToolMetadata } from "./tool-metadata";
import {
  mutatePatternTrace,
  requestApprovalGate,
  type ToolRuntimeHost,
} from "./tool-runtime-host";

export async function executeExtendedToolCall(
  host: ToolRuntimeHost,
  opts: {
    sessionId: string;
    assistantMessage: ChatMessage;
    agentWorkspaceRoot: string;
    boundWorkspaceRoot: string | null;
    readOnlyWorkspace?: boolean;
    crossSessionDepth?: number;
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
    crossSessionDepth,
    collector,
    call,
    controller,
    maybeFlush,
    onPublished,
  } = opts;
  const parsedArgsRes = repairAndParseToolArgs(call.argsJson);
  const args = parsedArgsRes.value;
  const record = buildExtendedToolMetadata(call.name, args, call.argsJson, call.id);
  const isExternalMcp = call.name === "mcp_call_tool";
  const isJobMutating = call.name === "job_start" || call.name === "job_kill";
  const isCodeWrite = call.name === "code_intelligence" && String(args.action ?? "outline") === "multi_edit";
  const isBrowserAction = call.name === "browser_automate";
  const browserAct = isBrowserAction ? String(args.action ?? "snapshot") : "";
  const isBrowserWriteOrEval =
    isBrowserAction && browserAct !== "snapshot" && browserAct !== "close";
  const externalInspectSchema = isExternalMcp && Boolean(args.inspectSchema);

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
    return { id: call.id, name: call.name, argsJson: call.argsJson, output: record.output, isError: true };
  }

  if (isExternalMcp || isJobMutating || isCodeWrite || isBrowserWriteOrEval) {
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
    const approvalCat = isCodeWrite
      ? "write"
      : isBrowserWriteOrEval && browserAct !== "evaluate"
        ? "write"
        : "command";
    const previewText = isJobMutating
      ? call.name === "job_start"
        ? `启动后台进程：\n工作目录：${agentWorkspaceRoot}\n命令：${String(args.command ?? "")}`
        : `终止后台进程：${String(args.jobId ?? "")}`
      : isCodeWrite
        ? `原子批量编辑 ${Array.isArray(args.edits) ? args.edits.length : 0} 个工作区文件`
        : isBrowserWriteOrEval
          ? `浏览器自动化：${browserAct} ${String(args.url ?? args.selector ?? args.ref ?? "")}`
          : `MCP 服务：${String(args.serverId ?? "")}\n工具名：${String(args.toolName ?? "")}\n参数：\n${JSON.stringify(args.arguments ?? {}, null, 2)}`;
    const gate = await requestApprovalGate(host, {
      sessionId,
      assistantMessage,
      record,
      riskLevel: record.riskLevel,
      commandText: jobCmd,
      approvalCategory: approvalCat,
      previewText,
      denyMessage: isJobMutating
        ? "用户拒绝执行后台进程管理操作。"
        : isCodeWrite
          ? "用户拒绝批量代码修改。"
          : isBrowserWriteOrEval
            ? "用户拒绝执行浏览器操作。"
            : "用户拒绝执行外部 MCP 工具调用。",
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

  let execRes: {
    output: string;
    isError?: boolean;
    targetSessionId?: string;
    checkpointUpdate?: { checkpoint: WorkspaceCheckpoint; isNew: boolean };
    meta?: {
      filePath?: string;
      lineRange?: string;
      diffStat?: { added: number; removed: number };
      fileActionKind?: "created" | "modified";
      diffPatch?: string;
    };
  };

  if (call.name === "code_intelligence") {
    const codeRes = await executeCodeIntelligenceTool({
      workspaceRoot: agentWorkspaceRoot,
      args,
      collector: boundWorkspaceRoot ? collector : undefined,
      signal: controller.signal,
    });
    execRes = {
      output: codeRes.output,
      isError: codeRes.isError,
      checkpointUpdate: codeRes.checkpointUpdate,
      meta: codeRes.meta,
    };
  } else if (call.name === "browser_automate") {
    const bRes = await executeBrowserAutomateTool({
      sessionId,
      workspaceRoot: agentWorkspaceRoot,
      excludedLocalPorts: host.getExcludedBrowserPorts?.(),
      args,
      signal: controller.signal,
    });
    execRes = {
      output: bRes.output,
      isError: bRes.isError,
      ...(bRes.screenshotPath ? { meta: { filePath: bRes.screenshotPath } } : {}),
    };
    if (!bRes.isError && bRes.screenshotPath) {
      pushArtifactToWorkbench({
        kind: "image",
        title: "浏览器页面截图",
        content: bRes.screenshotPath,
        meta: { filePath: bRes.screenshotPath },
      });
    }
  } else if (call.name === "math_sympy_solve") {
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
  } else if (isSessionMcpToolName(call.name)) {
    execRes = await host.executeSessionMcp({
      callerSessionId: sessionId,
      crossSessionDepth,
      toolName: call.name,
      args,
      signal: controller.signal,
    });
  } else {
    const serverId = String(args.serverId ?? "").trim();
    const toolName = String(args.toolName ?? "").trim();
    const server = host.db.getMcpServer(serverId);
    if (!server || !server.enabled) {
      execRes = { output: `未找到或未启用 ID 为「${serverId}」的 MCP 服务。`, isError: true };
    } else if (server.id === BUILTIN_VATRA_APP_MCP_ID || server.builtinId === "vatra-app-tools") {
      const toolArgs =
        args.arguments && typeof args.arguments === "object" && !Array.isArray(args.arguments)
          ? (args.arguments as Record<string, unknown>)
          : {};
      execRes = await host.executeSessionMcp({
        callerSessionId: sessionId,
        crossSessionDepth,
        toolName,
        args: toolArgs,
        signal: controller.signal,
      });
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

  if (execRes.targetSessionId) {
    record.target = execRes.targetSessionId;
  }
  if (execRes.meta?.filePath) record.filePath = execRes.meta.filePath;
  if (execRes.meta?.lineRange) record.lineRange = execRes.meta.lineRange;
  if (execRes.meta?.diffStat) record.diffStat = execRes.meta.diffStat;
  if (execRes.meta?.fileActionKind) record.fileActionKind = execRes.meta.fileActionKind;
  if (execRes.meta?.diffPatch) record.diffPatch = execRes.meta.diffPatch;
  record.status = execRes.isError ? "error" : "completed";
  record.isError = execRes.isError;
  record.output = execRes.output;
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
    name: call.name,
    argsJson: call.argsJson,
    output: execRes.output,
    ...(execRes.isError ? { isError: true } : {}),
  };
}
