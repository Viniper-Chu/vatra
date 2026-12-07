import { randomUUID } from "node:crypto";
import { safeJsonParseObj } from "../shared/path-utils";
import type {
  AgentPhase,
  AgentStepRecord,
  AgentToolName,
  ApprovalDecision,
  ChatMessage,
  ConnectionConfig,
  MultiAgentCollaborationTrace,
  PermissionMode,
  SubagentRunRecord,
  TurnUsage,
  WorkbenchArtifact,
  WorkspaceCheckpoint,
} from "../shared/protocol";
import { BROWSER_AUTOMATE_TOOL_DEF, executeBrowserAutomateTool } from "./browser-automation";
import type { TurnCheckpointCollector } from "./checkpoint-store";
import {
  CODE_INTELLIGENCE_READONLY_DEF,
  CODE_INTELLIGENCE_TOOL_DEF,
  executeCodeIntelligenceTool,
} from "./code-intelligence";
import type { VatraDatabase } from "./db";
import type { BackgroundJobManager } from "./job-manager";
import { JOB_LIST_TOOL_DEF, JOB_OUTPUT_TOOL_DEF } from "./job-manager";
import { type ResolvedLocalPolicy } from "./local-qwen-probe";
import { isLocalConnectionEndpoint } from "./net-policy";
import { executeMathDocManage, MATH_DOC_MANAGE_TOOL_DEF } from "./math-doc-engine";
import { executeMathGeneratePlot, MATH_GENERATE_PLOT_TOOL_DEF } from "./math-plot-engine";
import { executeMathSympySolve, MATH_SYMPY_SOLVE_TOOL_DEF } from "./math-solver";
import { executeOfficeDocumentTool, OFFICE_DOCUMENT_TOOL_DEF } from "./office-doc-tools";
import { getProtocolAdapter } from "./providers";
import type { ToolSchemaDef } from "./providers/types";
import { SEARCH_QUESTION_BANK_TOOL_DEF, searchLocalQuestionBank } from "./question-bank";
import { compactInFlightSteps } from "./runtime/context-compactor";
import { ToolLoopGuard } from "./runtime/loop-guard";
import {
  buildCollaborationTrace,
  normalizeRole,
  ROLE_META,
  runMultiAgentCrossReview,
  summarizeArgsSnippet,
} from "./runtime/multi-agent-board";
import { estimateTokens } from "./runtime/token-estimator";
import { executeShuyanqiaoOcrRepair, SHUYANQIAO_OCR_REPAIR_TOOL_DEF } from "./shuyanqiao-bridge";
import { isMutatingToolCall } from "./tools/tool-policy";
import { executeWebFetch, executeWebSearch, WEB_FETCH_TOOL_DEF, WEB_SEARCH_TOOL_DEF } from "./web-tools";
import {
  describeToolCall,
  executeWorkspaceTool,
  needsUserApproval,
  READ_ONLY_WORKSPACE_TOOL_DEFS,
  WORKSPACE_TOOL_DEFS,
} from "./workspace-tools";

export const DELEGATE_SUBAGENTS_TOOL_DEF: ToolSchemaDef = {
  name: "delegate_subagents",
  description:
    "将复杂多面任务拆解委派给多个专职子智能体协同完成（最多 4 个角色：planner 规划拆解、researcher 调研、math_verifier 数学验算、coder 编写实现、reviewer 审校验收）。支持 parallel 并行、sequential 顺序接力或 collaborative 共享黑板与集成交叉审查；异常分支自动重试一次并保留部分成功结果；主协调者可按波次动态追加委派。",
  inputSchema: {
    type: "object",
    properties: {
      mode: {
        type: "string",
        enum: ["parallel", "sequential", "collaborative"],
        description: "调度模式：parallel（默认并发）、sequential（顺序接力）或 collaborative（共享上下文+交叉审查）",
      },
      sharedContext: {
        type: "string",
        description: "可选向全部子智能体广播的初始共享背景与公共约束",
      },
      crossReview: {
        type: "boolean",
        description: "是否在所有分支完成后由交叉审查员统一比对校验结论（collaborative 模式默认开启）",
      },
      tasks: {
        type: "array",
        minItems: 1,
        maxItems: 4,
        description: "子智能体任务清单（1 到 4 项）",
        items: {
          type: "object",
          properties: {
            role: {
              type: "string",
              enum: ["planner", "researcher", "math_verifier", "coder", "reviewer"],
              description: "角色分工",
            },
            title: { type: "string", description: "简短子任务标题（用于 UI 展示）" },
            prompt: { type: "string", description: "给该子智能体的明确任务指令与交付要求" },
            readOnly: { type: "boolean", description: "是否强制只读（planner / researcher / math_verifier / reviewer 始终只读）" },
          },
          required: ["role", "title", "prompt"],
        },
      },
    },
    required: ["tasks"],
  },
};

export interface DelegateSubagentsParams {
  sessionId: string;
  assistantMessageId: string;
  parentToolCallId: string;
  parentPhase: AgentPhase;
  permissionMode: PermissionMode;
  readOnlyWorkspace?: boolean;
  workspaceRoot: string;
  boundWorkspaceRoot: string | null;
  connection: ConnectionConfig;
  apiKey?: string;
  modelId: string;
  reasoningEffort: ChatMessage["reasoningEffort"];
  localPolicy?: ResolvedLocalPolicy;
  collector?: TurnCheckpointCollector;
  approvedCategories?: Set<string>;
  signal: AbortSignal;
  db: VatraDatabase;
  jobManager: BackgroundJobManager;
  args: Record<string, unknown>;
  waveNumber?: number;
  existingRecords?: SubagentRunRecord[];
  requestApproval?: (opts: {
    toolName: AgentToolName;
    toolCallId: string;
    title: string;
    target: string;
    preview: string;
    riskLevel: "write" | "command" | "sensitive";
  }) => Promise<{ decision: ApprovalDecision | "timeout"; feedback?: string }>;
  onSubagentUpdated?: (record: SubagentRunRecord) => void;
  onMultiAgentUpdated?: (trace: MultiAgentCollaborationTrace) => void;
  onArtifactPublished?: (input: {
    kind: WorkbenchArtifact["kind"];
    title: string;
    content: string;
    meta?: Record<string, unknown>;
  }) => void;
  onCheckpointCreated?: (update: { checkpoint: WorkspaceCheckpoint; isNew: boolean }) => void;
}

export async function executeDelegateSubagents(
  params: DelegateSubagentsParams,
): Promise<{
  ok: boolean;
  output: string;
  records: SubagentRunRecord[];
}> {
  const {
    sessionId,
    assistantMessageId,
    parentToolCallId,
    parentPhase,
    permissionMode,
    readOnlyWorkspace,
    workspaceRoot,
    boundWorkspaceRoot,
    connection,
    apiKey,
    modelId,
    reasoningEffort,
    localPolicy,
    collector,
    approvedCategories,
    signal,
    db,
    jobManager,
    args,
  } = params;

  const rawTasks = Array.isArray(args.tasks) ? args.tasks.slice(0, 4) : [];
  if (rawTasks.length === 0) {
    return {
      ok: false,
      output: "delegate_subagents 需要至少 1 个 tasks 子任务。",
      records: [],
    };
  }

  const requestedMode: MultiAgentCollaborationTrace["mode"] =
    args.mode === "sequential"
      ? "sequential"
      : args.mode === "collaborative"
        ? "collaborative"
        : "parallel";
  const wantCrossReview = Boolean(args.crossReview) || requestedMode === "collaborative";
  const sharedContext = typeof args.sharedContext === "string" ? args.sharedContext.trim() : "";
  const waveNumber = Math.max(1, params.waveNumber ?? 1);
  const isLocalSlot = isLocalConnectionEndpoint(connection);
  const effectiveConcurrency =
    requestedMode === "sequential" || isLocalSlot ? 1 : Math.min(3, rawTasks.length);

  const modelLabel = connection.models.find((m) => m.id === modelId)?.label ?? modelId;

  const taskSpecs = rawTasks.map((item, idx) => {
    const rec = item && typeof item === "object" ? (item as Record<string, unknown>) : {};
    const role = normalizeRole(rec.role);
    const meta = ROLE_META[role];
    const forcedReadOnly = Boolean(readOnlyWorkspace || meta.alwaysReadOnly || rec.readOnly);
    const title =
      typeof rec.title === "string" && rec.title.trim()
        ? rec.title.trim().slice(0, 80)
        : `${meta.label}任务 ${idx + 1}`;
    const prompt =
      typeof rec.prompt === "string" && rec.prompt.trim()
        ? rec.prompt.trim()
        : `请作为${meta.label}处理此任务并输出结论。`;
    const record: SubagentRunRecord = {
      id: `sub_${randomUUID().slice(0, 8)}`,
      parentToolCallId,
      role,
      roleLabel: meta.label,
      title,
      task: prompt,
      modelLabel,
      readOnly: forcedReadOnly,
      status: "queued",
      toolCallCount: 0,
      toolSummaries: [],
      outputSummary: "",
      wave: waveNumber,
      startedAt: Date.now(),
    };
    return { record, role, meta, forcedReadOnly, title, prompt };
  });

  const emitRecord = (rec: SubagentRunRecord) => {
    params.onSubagentUpdated?.({ ...rec, toolSummaries: [...rec.toolSummaries] });
  };

  for (const spec of taskSpecs) {
    emitRecord(spec.record);
  }

  const sharedBoardList: string[] = sharedContext ? [`[初始共享上下文]\n${sharedContext}`] : [];
  if (params.existingRecords?.length) {
    const prevSummary = params.existingRecords
      .filter((r) => r.status === "completed" && r.outputSummary.trim())
      .map((r) => `- [第 ${r.wave ?? 1} 波 · ${r.roleLabel}] ${r.title}：${r.outputSummary.slice(0, 180)}`)
      .join("\n");
    if (prevSummary) sharedBoardList.push(`[前序波次成果]\n${prevSummary}`);
  }

  const runSingleSubagent = async (
    spec: (typeof taskSpecs)[number],
    priorSummaries: string[],
  ): Promise<void> => {
    if (signal.aborted) {
      spec.record.status = "stopped";
      spec.record.completedAt = Date.now();
      spec.record.outputSummary = "已在父任务取消时中止。";
      emitRecord(spec.record);
      return;
    }

    spec.record.status = "running";
    spec.record.startedAt = Date.now();
    emitRecord(spec.record);

    const allowedTools: ToolSchemaDef[] = spec.forcedReadOnly
      ? [
          ...READ_ONLY_WORKSPACE_TOOL_DEFS,
          CODE_INTELLIGENCE_READONLY_DEF,
          MATH_SYMPY_SOLVE_TOOL_DEF,
          SEARCH_QUESTION_BANK_TOOL_DEF,
          WEB_SEARCH_TOOL_DEF,
          WEB_FETCH_TOOL_DEF,
          MATH_DOC_MANAGE_TOOL_DEF,
          JOB_LIST_TOOL_DEF,
          JOB_OUTPUT_TOOL_DEF,
        ]
      : [
          ...WORKSPACE_TOOL_DEFS,
          CODE_INTELLIGENCE_TOOL_DEF,
          BROWSER_AUTOMATE_TOOL_DEF,
          MATH_SYMPY_SOLVE_TOOL_DEF,
          MATH_GENERATE_PLOT_TOOL_DEF,
          MATH_DOC_MANAGE_TOOL_DEF,
          OFFICE_DOCUMENT_TOOL_DEF,
          SHUYANQIAO_OCR_REPAIR_TOOL_DEF,
          SEARCH_QUESTION_BANK_TOOL_DEF,
          WEB_SEARCH_TOOL_DEF,
          WEB_FETCH_TOOL_DEF,
          JOB_LIST_TOOL_DEF,
          JOB_OUTPUT_TOOL_DEF,
        ];

    const sharedText = [...sharedBoardList, ...priorSummaries].filter(Boolean).join("\n\n");
    const priorContext = sharedText ? `\n\n[共享上下文与前序协作信息]\n${sharedText}` : "";
    const systemPrompt = [
      spec.meta.guidance,
      `当前工作区：${workspaceRoot}。${spec.forcedReadOnly ? "严格只读：不得写入/编辑文件或执行变更命令。" : "可在授权后读写工作区文件；如无必要勿执行无关破坏命令。"}`,
      "禁止递归委派子智能体。按需充分调用工具查证、核验并直接返回面向主协调者的清晰发现与核心结论。",
    ].join("\n");

    const baseUserMsg: ChatMessage = {
      id: `sub_u_${spec.record.id}`,
      sessionId,
      parentId: null,
      role: "user",
      content: `任务：${spec.title}\n\n${spec.prompt}${priorContext}`,
      thinkingSegments: [],
      toolCalls: [],
      status: "completed",
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };

    const adapter = getProtocolAdapter(connection.protocol);
    const steps: AgentStepRecord[] = [];
    const subLoopGuard = new ToolLoopGuard();
    let finalText = "";
    let totalIn = 0;
    let totalOut = 0;
    let totalReason = 0;
    let totalCache = 0;

    try {
      for (let stepIdx = 0; ; stepIdx++) {
        if (signal.aborted) {
          throw new DOMException("Aborted", "AbortError");
        }

        const stepMessages: ChatMessage[] =
          steps.length > 0
            ? [
                baseUserMsg,
                {
                  id: `sub_a_${spec.record.id}`,
                  sessionId,
                  parentId: baseUserMsg.id,
                  role: "assistant",
                  content: "",
                  thinkingSegments: [],
                  toolCalls: [],
                  agentSteps: steps,
                  status: "streaming",
                  createdAt: Date.now(),
                  updatedAt: Date.now(),
                },
              ]
            : [baseUserMsg];

        let stepReason = "";
        let stepText = "";
        let stepUsage: TurnUsage | undefined;
        const calls: Array<{ id: string; name: AgentToolName; argsJson: string }> = [];

        for await (const ev of adapter.stream({
          connection,
          apiKey,
          modelId,
          reasoningEffort: reasoningEffort ?? "low",
          messages: stepMessages,
          tools: allowedTools,
          extraSystemPrompt: systemPrompt,
          localPolicy,
          signal,
        })) {
          if (ev.type === "reasoning-delta") stepReason += ev.text;
          else if (ev.type === "text-delta") stepText += ev.text;
          else if (ev.type === "tool-call") calls.push({ id: ev.id, name: ev.name, argsJson: ev.argsJson });
          else if (ev.type === "usage") stepUsage = ev.usage;
        }

        if (stepUsage || stepText || stepReason) {
          totalIn = stepUsage?.inputTokens || totalIn;
          totalOut += stepUsage?.outputTokens || estimateTokens(stepText);
          totalReason += stepUsage?.reasoningTokens || estimateTokens(stepReason);
          totalCache = stepUsage?.cacheReadTokens || totalCache;
        }

        if (stepText.trim()) {
          finalText = finalText ? `${finalText}\n\n${stepText.trim()}` : stepText.trim();
        }

        if (calls.length === 0) {
          if (steps.length > 0) {
            steps.push({
              stepIndex: stepIdx,
              ...(stepReason ? { reasoning: stepReason } : {}),
              content: stepText,
              toolCalls: [],
            });
          }
          break;
        }

        const toolResults: AgentStepRecord["toolCalls"] = [];
        for (const c of calls) {
          if (signal.aborted) {
            throw new DOMException("Aborted", "AbortError");
          }
          const parsed = safeJsonParseObj(c.argsJson);
          spec.record.toolCallCount += 1;
          spec.record.toolSummaries.push(summarizeArgsSnippet(c.name, parsed));
          emitRecord(spec.record);

          const loopCheck = subLoopGuard.checkBeforeCall(c.name, c.argsJson);
          if (loopCheck.blocked) {
            toolResults.push({
              id: c.id,
              name: c.name,
              argsJson: c.argsJson,
              output: loopCheck.reason ?? "连续重复相同调用已拦截，请调整参数或汇总结论。",
              isError: true,
            });
            continue;
          }

          let outText = "";
          let isError = false;

          if ((c.name as string) === "delegate_subagents") {
            outText = "子智能体禁止再次委派子智能体（防止递归风暴），请直接完成职责内工作。";
            isError = true;
          } else if (spec.forcedReadOnly && isMutatingToolCall(c.name, parsed)) {
            outText = `当前子智能体（${spec.meta.label}）处于只读约束，禁止执行写入/写盘或命令工具（${c.name}）。`;
            isError = true;
          } else if (
            c.name === "list_files" ||
            c.name === "search_text" ||
            c.name === "read_file" ||
            c.name === "write_file" ||
            c.name === "edit_file" ||
            c.name === "run_command"
          ) {
            {
              const desc = describeToolCall(workspaceRoot, c.name, c.argsJson, Boolean(boundWorkspaceRoot));
              const cmd = c.name === "run_command" ? String(parsed.command ?? "") : undefined;
              let allowed = true;
              if (
                desc.riskLevel !== "read" &&
                needsUserApproval(permissionMode, desc.riskLevel, cmd, approvedCategories)
              ) {
                if (params.requestApproval) {
                  const resApproval = await params.requestApproval({
                    toolName: c.name,
                    toolCallId: c.id,
                    title: `[子智能体 ${spec.meta.label}] ${desc.title}`,
                    target: desc.target,
                    preview: desc.preview,
                    riskLevel: desc.riskLevel,
                  });
                  if (resApproval.decision === "deny" || resApproval.decision === "timeout") {
                    allowed = false;
                    outText =
                      resApproval.decision === "timeout"
                        ? "人工审核超时，已安全终止子智能体该次操作。"
                        : "用户拒绝子智能体执行该修改或命令。";
                    isError = true;
                  } else if (resApproval.decision === "revise") {
                    allowed = false;
                    outText = `[人工审核：修改方案] 用户意见：「${resApproval.feedback || "请调整参数后再执行"}」。`;
                    isError = true;
                  } else if (resApproval.decision === "approve_session") {
                    approvedCategories?.add(desc.riskLevel);
                  }
                } else {
                  allowed = false;
                  outText = "当前上下文需要人工审批，已拦截子智能体写入/命令操作。";
                  isError = true;
                }
              }
              if (allowed) {
                const wsRes = await executeWorkspaceTool({
                  workspaceRoot,
                  name: c.name,
                  parsedArgs: parsed,
                  collector,
                  signal,
                });
                outText = wsRes.output;
                isError = Boolean(wsRes.isError);
                if (wsRes.checkpointUpdate) {
                  params.onCheckpointCreated?.(wsRes.checkpointUpdate);
                }
              }
            }
          } else if (c.name === "math_sympy_solve") {
            const r = await executeMathSympySolve(parsed, signal);
            outText = r.output;
            isError = Boolean(r.isError);
          } else if (c.name === "search_question_bank") {
            const dirs = [
              ...db.getSettings().questionBankDirs,
              ...(boundWorkspaceRoot ? [boundWorkspaceRoot] : []),
            ];
            outText = JSON.stringify(
              searchLocalQuestionBank({
                query: String(parsed.query ?? ""),
                dirs,
                limit: Number(parsed.limit ?? 8) || 8,
              }),
              null,
              2,
            );
          } else if (c.name === "web_search") {
            const r = await executeWebSearch(parsed, signal);
            outText = r.output;
            isError = Boolean(r.isError);
          } else if (c.name === "web_fetch") {
            const r = await executeWebFetch(parsed, signal);
            outText = r.output;
            isError = Boolean(r.isError);
          } else if (c.name === "math_doc_manage") {
            const r = await executeMathDocManage({
              dataDir: db.dataDir,
              workspaceRoot,
              args: parsed,
              signal,
            });
            outText = r.output;
            isError = !r.ok;
            if (r.ok && r.docBundle && params.onArtifactPublished) {
              const firstEd = r.docBundle.editions[0];
              params.onArtifactPublished({
                kind: "doc-bundle",
                title: r.bundleTitle || "师生双版讲义",
                content: r.output,
                meta: {
                  filePath: firstEd?.pdfPath || firstEd?.docxPath,
                  docBundle: r.docBundle,
                },
              });
            }
          } else if (c.name === "math_generate_plot") {
            const r = await executeMathGeneratePlot({ workspaceRoot, args: parsed, signal });
            outText = r.output;
            isError = !r.ok;
            if (r.ok && r.svgContent && params.onArtifactPublished) {
              params.onArtifactPublished({
                kind: "svg",
                title: r.title || "数学矢量配图",
                content: r.svgContent,
                meta: {
                  ...(r.pngPath ? { filePath: r.pngPath } : r.svgPath ? { filePath: r.svgPath } : {}),
                },
              });
            }
          } else if (c.name === "office_document_tool") {
            const r = await executeOfficeDocumentTool({ workspaceRoot, args: parsed, signal });
            outText = r.output;
            isError = !r.ok;
          } else if (c.name === "shuyanqiao_ocr_repair") {
            const srv = db.listMcpServers().find((s) => s.builtinId === "vatra-shuyanqiao");
            const r = await executeShuyanqiaoOcrRepair({
              workspaceRoot,
              endpointUrl: srv?.url,
              args: parsed,
              signal,
            });
            outText = r.output;
            isError = !r.ok;
          } else if (c.name === "code_intelligence") {
            const action = String(parsed.action ?? "outline");
            const isWrite = action === "multi_edit";
            let allowed = true;
            if (isWrite && needsUserApproval(permissionMode, "write", undefined, approvedCategories)) {
              if (params.requestApproval) {
                const resApproval = await params.requestApproval({
                  toolName: c.name,
                  toolCallId: c.id,
                  title: `[子智能体 ${spec.meta.label}] 原子批量编辑`,
                  target: `${Array.isArray(parsed.edits) ? parsed.edits.length : 0} 个文件`,
                  preview: `原子批量编辑 ${Array.isArray(parsed.edits) ? parsed.edits.length : 0} 个文件`,
                  riskLevel: "write",
                });
                if (resApproval.decision === "approve_session") {
                  approvedCategories?.add("write");
                } else if (resApproval.decision !== "approve_once") {
                  allowed = false;
                  outText = "人工拒绝或中止子智能体批量代码修改。";
                  isError = true;
                }
              } else {
                allowed = false;
                outText = "当前上下文需要人工审批，已拦截子智能体批量修改。";
                isError = true;
              }
            }
            if (allowed) {
              const r = await executeCodeIntelligenceTool({ workspaceRoot, args: parsed, collector, signal });
              outText = r.output;
              isError = Boolean(r.isError);
              if (r.checkpointUpdate) params.onCheckpointCreated?.(r.checkpointUpdate);
            }
          } else if (c.name === "browser_automate") {
            const action = String(parsed.action ?? "snapshot");
            const isMut = action !== "snapshot" && action !== "close";
            const risk = action === "evaluate" ? "command" : "write";
            let allowed = true;
            if (isMut && needsUserApproval(permissionMode, risk, undefined, approvedCategories)) {
              if (params.requestApproval) {
                const resApproval = await params.requestApproval({
                  toolName: c.name,
                  toolCallId: c.id,
                  title: `[子智能体 ${spec.meta.label}] 浏览器操控 (${action})`,
                  target: String(parsed.url ?? parsed.selector ?? action),
                  preview: `浏览器自动化：${action}`,
                  riskLevel: risk,
                });
                if (resApproval.decision === "approve_session") {
                  approvedCategories?.add(risk);
                } else if (resApproval.decision !== "approve_once") {
                  allowed = false;
                  outText = "人工拒绝或中止子智能体浏览器操控。";
                  isError = true;
                }
              } else {
                allowed = false;
                outText = "当前上下文需要人工审批，已拦截子智能体浏览器操控。";
                isError = true;
              }
            }
            if (allowed) {
              const r = await executeBrowserAutomateTool({ sessionId, workspaceRoot, args: parsed, signal });
              outText = r.output;
              isError = Boolean(r.isError);
              if (!r.isError && r.screenshotPath && params.onArtifactPublished) {
                params.onArtifactPublished({
                  kind: "image",
                  title: "子智能体浏览器截图",
                  content: r.screenshotPath,
                  meta: { filePath: r.screenshotPath },
                });
              }
            }
          } else if (c.name === "job_list") {
            const jobs = jobManager.listJobs(parsed.allSessions ? undefined : sessionId);
            outText = JSON.stringify(jobs, null, 2);
          } else if (c.name === "job_output") {
            const r = jobManager.getJobOutput(String(parsed.jobId ?? ""), Number(parsed.tailChars ?? 4000));
            outText = r.output;
            isError = !r.ok;
          } else {
            outText = `子智能体无权调用工具：${c.name}`;
            isError = true;
          }

          outText = subLoopGuard.recordAfterCall(c.name, c.argsJson, isError, outText);
          toolResults.push({
            id: c.id,
            name: c.name,
            argsJson: c.argsJson,
            output: outText,
            ...(isError ? { isError: true } : {}),
          });
        }

        steps.push({
          stepIndex: stepIdx,
          ...(stepReason ? { reasoning: stepReason } : {}),
          content: stepText,
          toolCalls: toolResults,
        });
        compactInFlightSteps(steps);
      }

      if (totalIn || totalOut || totalReason) {
        db.recordUsageEvent({
          id: `ue_${randomUUID()}`,
          sessionId,
          messageId: assistantMessageId,
          connectionId: connection.id,
          connectionName: connection.name,
          modelId,
          phase: parentPhase,
          inputTokens: totalIn,
          outputTokens: totalOut,
          reasoningTokens: totalReason,
          cacheReadTokens: totalCache,
          promptMs: null,
          tokensPerSecond: null,
        });
      }

      spec.record.status = "completed";
      spec.record.outputSummary = finalText || "子智能体已完成分析。";
      spec.record.completedAt = Date.now();
      emitRecord(spec.record);
    } catch (error) {
      const aborted = signal.aborted || (error instanceof Error && error.name === "AbortError");
      spec.record.status = aborted ? "stopped" : "error";
      spec.record.outputSummary = aborted
        ? "子智能体运行已中断。"
        : error instanceof Error
          ? error.message
          : String(error);
      spec.record.completedAt = Date.now();
      emitRecord(spec.record);
    }
  };

  const runWithRetry = async (spec: (typeof taskSpecs)[number], priorSummaries: string[]) => {
    await runSingleSubagent(spec, priorSummaries);
    if (spec.record.status === "error" && !signal.aborted) {
      spec.record.retried = true;
      await runSingleSubagent(spec, priorSummaries);
    }
  };

  if (effectiveConcurrency === 1) {
    const collectedPrior: string[] = [];
    for (const spec of taskSpecs) {
      await runWithRetry(spec, requestedMode === "sequential" || requestedMode === "collaborative" ? collectedPrior : []);
      if (spec.record.status === "completed" && spec.record.outputSummary) {
        collectedPrior.push(`### ${spec.record.roleLabel}（${spec.record.title}）\n${spec.record.outputSummary}`);
      }
    }
  } else {
    let cursor = 0;
    const workers = Array.from({ length: effectiveConcurrency }, async () => {
      while (cursor < taskSpecs.length) {
        const idx = cursor++;
        await runWithRetry(taskSpecs[idx]!, []);
      }
    });
    await Promise.all(workers);
  }

  const finalRecords = taskSpecs.map((s) => s.record);
  const allSessionRecords = [...(params.existingRecords ?? []), ...finalRecords];
  let crossReviewSummary: string | undefined;
  if (wantCrossReview && !signal.aborted) {
    try {
      crossReviewSummary = await runMultiAgentCrossReview({
        db,
        sessionId,
        assistantMessageId,
        parentPhase,
        connection,
        apiKey,
        modelId,
        reasoningEffort,
        records: allSessionRecords,
        signal,
      });
    } catch {
      // 交叉审查异常不影响既有子分支交付
    }
  }

  const collabTrace = buildCollaborationTrace({
    mode: requestedMode,
    concurrency: effectiveConcurrency,
    waves: waveNumber,
    records: allSessionRecords,
    crossReviewSummary,
  });
  params.onMultiAgentUpdated?.(collabTrace);

  const completedCount = finalRecords.filter((r) => r.status === "completed").length;
  const dispatchNote = isLocalSlot
    ? "本地单槽自适应串行排队"
    : requestedMode === "sequential"
      ? "顺序接力"
      : requestedMode === "collaborative"
        ? `协同共享 (${effectiveConcurrency} 槽)`
        : `云端并发 (${effectiveConcurrency} 槽)`;

  const output = [
    `多子智能体第 ${waveNumber} 波完成 ${completedCount}/${finalRecords.length} 项角色任务（调度方式：${dispatchNote}）：`,
    ...(collabTrace.partialFailureNote ? [`[部分失败容错提示] ${collabTrace.partialFailureNote}`] : []),
    "",
    ...finalRecords.map(
      (r, idx) =>
        `### ${idx + 1}. [${r.roleLabel}] ${r.title} (${r.status}${r.retried ? "/已自动重试" : ""} / 工具调用 ${r.toolCallCount} 次)\n${r.outputSummary}`,
    ),
    ...(crossReviewSummary ? ["", "### 集成与交叉审查结论", crossReviewSummary] : []),
  ].join("\n");

  return {
    ok: completedCount > 0,
    output,
    records: finalRecords,
  };
}
