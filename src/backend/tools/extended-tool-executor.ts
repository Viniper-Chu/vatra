import { repairAndParseToolArgs } from "../../shared/path-utils";
import type {
  AgentStepRecord,
  ArtifactKind,
  ChatMessage,
  ExecutableToolName,
  SubagentRunRecord,
  WorkbenchArtifact,
  WorkspaceCheckpoint,
} from "../../shared/protocol";
import { executeBrowserAutomateTool } from "../browser-automation";
import { isToolEngineEnabled } from "./builtin-engines";
import type { TurnCheckpointCollector } from "../checkpoint-store";
import { executeCodeIntelligenceTool } from "../code-intelligence";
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
import {
  BUILTIN_VATRA_APP_MCP_ID,
  isSessionMcpToolName,
  normalizeSessionMcpToolName,
  SESSION_MCP_ALL_TOOL_DEFS,
  sessionMcpEscalates,
} from "../session-mcp-defs";
import { executeShuyanqiaoOcrRepair } from "../shuyanqiao-bridge";
import { executeDelegateSubagents, type DelegateSubagentsParams } from "../subagent-runner";
import { executeWebFetch, executeWebSearch } from "../web-tools";
import {
  isCredentialSecretPath,
  isHardBlockedDestructiveCommand,
  isSensitiveReadPath,
  isSensitiveWritePath,
  resolveWorkspaceTarget,
} from "../workspace-tools";
import { desktopOperationIssue } from "./tool-policy";
import { buildExtendedToolMetadata, DOCUMENT_WRITE_TOOLS, toolFileTargets } from "./tool-metadata";
import {
  finishToolCall,
  finishToolCallWithError,
  mutatePatternTrace,
  publishWorkbenchArtifact,
  toolArgsParseFailureMessage,
  requestApprovalGate,
  type ToolRuntimeHost,
} from "./tool-runtime-host";
import { isFileEditAction, toolAction } from "../../shared/tool-taxonomy";
import { isMutatingToolCall } from "./tool-policy";

export async function executeExtendedToolCall(
  host: ToolRuntimeHost,
  opts: {
    sessionId: string;
    assistantMessage: ChatMessage;
    agentWorkspaceRoot: string;
    boundWorkspaceRoot: string | null;
    readOnlyWorkspace?: boolean;
    subagent?: SubagentRunRecord;
    executeChild: DelegateSubagentsParams["executeTool"];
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
  const isDocumentWrite = record.riskLevel === "write" && DOCUMENT_WRITE_TOOLS.has(call.name);
  let resolvedJobCwd: string | undefined;
  {
    // 与 read_file / write_file 同一规则：读写工作区外或凭据路径一律升为敏感，自动 / 敏感模式下也须人工批准。
    const targets = toolFileTargets(call.name, args, record.riskLevel);
    if (
      targets.writes.some((p) => isSensitiveWritePath(agentWorkspaceRoot, p)) ||
      targets.reads.some((p) => isSensitiveReadPath(agentWorkspaceRoot, p, Boolean(boundWorkspaceRoot)))
    ) {
      record.riskLevel = "sensitive";
    }
    if (call.name === "job_start") {
      const rawJobCwd = String(args.cwd ?? "").trim();
      if (rawJobCwd) {
        try {
          const jt = resolveWorkspaceTarget(agentWorkspaceRoot, rawJobCwd);
          resolvedJobCwd = jt.displayPath;
          if (!jt.insideWorkspace || isCredentialSecretPath(jt.relativePath) || isCredentialSecretPath(jt.absPath)) {
            record.riskLevel = "sensitive";
          }
        } catch {
          resolvedJobCwd = rawJobCwd;
          record.riskLevel = "sensitive";
        }
      }
    }
  }
  let sessionEscalated = false;
  {
    // 跨会话提权判定：直接调用与经 mcp_call_tool(vatra-app-tools) 调用共用 sessionMcpEscalates。
    const viaAppMcp =
      call.name === "mcp_call_tool" &&
      host.db.getMcpServer(String(args.serverId ?? "").trim())?.builtinId === "vatra-app-tools";
    const sessionToolName = isSessionMcpToolName(call.name) ? call.name : viaAppMcp ? String(args.toolName ?? "") : "";
    const sessionToolArgs = viaAppMcp
      ? args.arguments && typeof args.arguments === "object" && !Array.isArray(args.arguments)
        ? (args.arguments as Record<string, unknown>)
        : {}
      : args;
    if (sessionToolName) {
      const running = host.runningSessionIds();
      const lookup = (id: string) => {
        const summary = host.db.getSessionSummary(id, running);
        return summary && { ...summary, unattended: host.db.isAutomationSession(id) };
      };
      if (sessionMcpEscalates(lookup, sessionId, sessionToolName, sessionToolArgs)) {
        record.riskLevel = "sensitive";
        sessionEscalated = true;
      }
    }
  }
  const isSensitiveTarget = record.riskLevel === "sensitive";
  // 跨会话工具的常规操作（自调模型、同级或更低权限会话间通信）保持直通；提权类操作已在上方升为 sensitive 并过闸门。
  const isSessionMcpWrite = isSessionMcpToolName(call.name) && isSensitiveTarget;
  if (opts.subagent) {
    record.subagentId = opts.subagent.id;
    record.title = "[" + opts.subagent.title + "] " + record.title;
  }
  const isExternalMcp = call.name === "mcp_call_tool";
  const isJobMutating = call.name === "job_start" || call.name === "job_kill";
  const isCodeWrite = call.name === "code_intelligence" && isFileEditAction(call.name, args);
  const isBrowserAction = call.name === "browser_automate";
  const browserAct = isBrowserAction ? toolAction("browser_automate", args) : "";
  const isBrowserWriteOrEval =
    isBrowserAction && browserAct !== "snapshot" && browserAct !== "close";
  const externalInspectSchema = isExternalMcp && Boolean(args.inspectSchema);

  const scope = { host, sessionId, assistantMessage };
  assistantMessage.toolCalls.push(record);
  host.emit({
    type: "tool.started",
    sessionId,
    messageId: assistantMessage.id,
    toolCall: { ...record },
  });

  if (!parsedArgsRes.ok) {
    return finishToolCallWithError(scope, record, "error", toolArgsParseFailureMessage(parsedArgsRes.error));
  }
  if (!isToolEngineEnabled(host.db.listMcpServers(), call.name)) {
    // 引擎关闭时工具不再提供；模型仍原生调用（越过提供清单）时在此拒绝，与 mcp_call_tool 路由检查一致。
    return finishToolCallWithError(scope, record, "error", `工具「${call.name}」所属的内置引擎已在设置中关闭，无法调用。`);
  }

  const desktopIssue = isExternalMcp && desktopOperationIssue(args, host.delegation?.userGoal ?? "");
  if (desktopIssue) {
    return finishToolCallWithError(scope, record, "error", desktopIssue);
  }
  if (isExternalMcp || isJobMutating || isCodeWrite || isBrowserWriteOrEval || isDocumentWrite || isSensitiveTarget) {
    const jobCmd = call.name === "job_start" ? String(args.command ?? "") : undefined;
    if (jobCmd && isHardBlockedDestructiveCommand(jobCmd)) {
      return finishToolCallWithError(scope, record, "denied", `安全拦截：命令「${jobCmd}」属于高危破坏性操作，禁止后台启动。`);
    }
    const approvalCat = isSensitiveTarget
      ? "sensitive"
      : isCodeWrite || isDocumentWrite
      ? "write"
      : isBrowserWriteOrEval && browserAct !== "evaluate"
        ? "write"
        : "command";
    const previewText = isSessionMcpWrite
      ? `${record.title}\n参数：\n${JSON.stringify(args, null, 2).slice(0, 600)}`
      : isSensitiveTarget && !isDocumentWrite && !isCodeWrite && !isBrowserWriteOrEval && !isJobMutating
      ? `${record.title}\n涉及工作区外或凭据路径：${record.target || ""}`
      : isDocumentWrite ? record.title + "\n" + (args.outputDir || args.outputPath || record.target || agentWorkspaceRoot) : isJobMutating
      ? call.name === "job_start"
        ? `启动后台进程：\n工作目录：${resolvedJobCwd || agentWorkspaceRoot}\n命令：${String(args.command ?? "")}`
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
      readOnly: !sessionEscalated && !isJobMutating && !isMutatingToolCall(call.name, args),
      previewText,
      denyMessage: isDocumentWrite ? "用户拒绝生成或修改文档。" : isSessionMcpWrite
        ? "用户拒绝跨会话操作。"
        : isSensitiveTarget && !isCodeWrite && !isBrowserWriteOrEval
        ? "用户拒绝访问工作区外或凭据路径。"
        : isJobMutating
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
    publishWorkbenchArtifact(host, scope, input, onPublished);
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
    const plotFile = plotRes.pngPath ?? plotRes.svgPath ?? plotRes.pdfPath;
    execRes = {
      output: plotRes.output,
      isError: !plotRes.ok,
      ...(plotFile ? { meta: { filePath: plotFile, fileActionKind: "created" as const } } : {}),
    };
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
    const firstEd = docRes.docBundle?.editions[0];
    const docFile = firstEd?.pdfPath || firstEd?.docxPath;
    execRes = {
      output: docRes.output,
      isError: !docRes.ok,
      ...(docFile ? { meta: { filePath: docFile, fileActionKind: "created" as const } } : {}),
    };
    if (docRes.ok && docRes.docBundle) {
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
    const parent = host.delegation;
    if (!parent || opts.subagent) throw new Error("子任务缺少有效的主会话，无法委派。");
    const currentMode = host.db.getSessionSummary(sessionId, host.runningSessionIds())?.permissionMode ?? "ask";
    const existingWaves = (assistantMessage.subagentRuns ?? []).reduce(
      (maxW, item) => Math.max(maxW, item.wave ?? 1),
      0,
    );
    const subRes = await executeDelegateSubagents({
      sessionId,
      assistantMessageId: assistantMessage.id,
      parentToolCallId: call.id,
      parentPhase: readOnlyWorkspace ? "plan" : parent.phase,
      permissionMode: currentMode,
      readOnlyWorkspace,
      workspaceRoot: agentWorkspaceRoot,
      connection: parent.connection,
      apiKey: parent.apiKey,
      modelId: parent.modelId,
      reasoningEffort: parent.reasoningEffort,
      localPolicy: parent.localPolicy,
      tools: parent.tools ?? [],
      systemPrompt: parent.extraSystemPrompt,
      executeTool: opts.executeChild,
      childStops: host.childStops,
      signal: controller.signal,
      db: host.db,
      args,
      waveNumber: existingWaves + 1,
      existingRecords: assistantMessage.subagentRuns ?? [],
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
    const jr = host.jobs.getJobOutput(String(args.jobId ?? ""), args.tailChars);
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
      execRes = externalInspectSchema
        ? {
            // 查参只返回工具定义，绝不执行（只读阶段与免审依赖这一点）。
            output: JSON.stringify(
              SESSION_MCP_ALL_TOOL_DEFS.filter(
                (d) => toolName === "*" || d.name === normalizeSessionMcpToolName(toolName),
              ),
              null,
              2,
            ),
          }
        : opts.subagent ? { output: "子智能体不得通过 MCP 操控其他会话。", isError: true } : await host.executeSessionMcp({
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
  return finishToolCall(scope, record, execRes);
}
