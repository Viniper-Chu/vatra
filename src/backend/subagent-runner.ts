import { randomUUID } from "node:crypto";
import type {
  AgentPhase,
  AgentStepRecord,
  AgentToolName,
  ApprovalDecision,
  ChatMessage,
  ConnectionConfig,
  PermissionMode,
  SubagentRoleId,
  SubagentRunRecord,
  TurnUsage,
  WorkbenchArtifact,
  WorkspaceCheckpoint,
} from "../shared/protocol";
import type { TurnCheckpointCollector } from "./checkpoint-store";
import type { VatreDatabase } from "./db";
import type { BackgroundJobManager } from "./job-manager";
import { JOB_LIST_TOOL_DEF, JOB_OUTPUT_TOOL_DEF } from "./job-manager";
import { isLoopbackUrl, type ResolvedLocalPolicy } from "./local-qwen-probe";
import { executeMathDocManage, MATH_DOC_MANAGE_TOOL_DEF } from "./math-doc-engine";
import { executeMathGeneratePlot, MATH_GENERATE_PLOT_TOOL_DEF } from "./math-plot-engine";
import { executeMathSympySolve, MATH_SYMPY_SOLVE_TOOL_DEF } from "./math-solver";
import { executeOfficeDocumentTool, OFFICE_DOCUMENT_TOOL_DEF } from "./office-doc-tools";
import { getProtocolAdapter } from "./providers";
import type { ToolSchemaDef } from "./providers/types";
import { SEARCH_QUESTION_BANK_TOOL_DEF, searchLocalQuestionBank } from "./question-bank";
import { executeShuyanqiaoOcrRepair, SHUYANQIAO_OCR_REPAIR_TOOL_DEF } from "./shuyanqiao-bridge";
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
    "将复杂多面任务拆解委派给多个专职子智能体协同完成（最多 4 个角色：researcher 调研、math_verifier 数学验算、coder 编写实现、reviewer 审校验收）。云端模型自动并发调度，本地单槽模型自动串行排队以守护 KV 缓存与显存。",
  inputSchema: {
    type: "object",
    properties: {
      mode: {
        type: "string",
        enum: ["parallel", "sequential"],
        description: "调度模式：parallel（默认，云端并发 / 本地自动单槽排队）或 sequential（前序结果传入后续角色）",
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
              enum: ["researcher", "math_verifier", "coder", "reviewer"],
              description: "角色分工",
            },
            title: { type: "string", description: "简短子任务标题（用于 UI 展示）" },
            prompt: { type: "string", description: "给该子智能体的明确任务指令与交付要求" },
            readOnly: { type: "boolean", description: "是否强制只读（researcher / math_verifier / reviewer 始终只读）" },
          },
          required: ["role", "title", "prompt"],
        },
      },
    },
    required: ["tasks"],
  },
};

const ROLE_META: Record<SubagentRoleId, { label: string; guidance: string; alwaysReadOnly: boolean }> = {
  researcher: {
    label: "调研员",
    guidance: "你担任只读调研子智能体（Researcher）。请检索工作区代码、文档、本地题库或网络资料，给出带精确路径或出处依据的简明发现摘要，禁止尝试修改文件。",
    alwaysReadOnly: true,
  },
  math_verifier: {
    label: "数学验算员",
    guidance: "你担任数学符号验算子智能体（Math Verifier）。请优先调用 math_sympy_solve 对导数、极值、方程根、不等式或立体几何坐标作精确符号/数值验证，结论清晰严谨。",
    alwaysReadOnly: true,
  },
  coder: {
    label: "执行编写员",
    guidance: "你担任实现编写子智能体（Coder）。可在授权范围内创建或修改目标文件、编写文档与脚本，并主动运行轻量检查验证结果。",
    alwaysReadOnly: false,
  },
  reviewer: {
    label: "审校员",
    guidance: "你担任质量审校子智能体（Reviewer）。请只读检查代码逻辑、边界条件或数学排版规范（可用 math_doc_manage lint_typography），给出可验证的审校结论，不直接改写文件。",
    alwaysReadOnly: true,
  },
};

const MAX_SUBAGENT_STEPS = 6;

function safeJsonParseObj(raw: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(raw || "{}");
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function approxTokens(text: string): number {
  if (!text) return 0;
  return Math.max(1, Math.round(text.length / 2.2));
}

function normalizeRole(raw: unknown): SubagentRoleId {
  if (raw === "math_verifier" || raw === "coder" || raw === "reviewer") return raw;
  return "researcher";
}

function summarizeArgsSnippet(name: string, args: Record<string, unknown>): string {
  const hint =
    args.path ?? args.filePath ?? args.pattern ?? args.expression ?? args.query ?? args.command ?? args.action ?? "";
  return hint ? `${name}(${String(hint).slice(0, 36)})` : name;
}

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
  db: VatreDatabase;
  jobManager: BackgroundJobManager;
  args: Record<string, unknown>;
  requestApproval?: (opts: {
    toolName: AgentToolName;
    toolCallId: string;
    title: string;
    target: string;
    preview: string;
    riskLevel: "write" | "command" | "sensitive";
  }) => Promise<ApprovalDecision>;
  onSubagentUpdated?: (record: SubagentRunRecord) => void;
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

  const requestedMode = args.mode === "sequential" ? "sequential" : "parallel";
  const isLocalSlot =
    Boolean(connection.isLocal) || (!connection.requiresApiKey && isLoopbackUrl(connection.baseUrl));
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

    const priorContext =
      priorSummaries.length > 0
        ? `\n\n[前序子智能体结论供参考]\n${priorSummaries.join("\n\n")}`
        : "";
    const systemPrompt = [
      spec.meta.guidance,
      `当前工作区：${workspaceRoot}。${spec.forcedReadOnly ? "严格只读：不得写入/编辑文件或执行变更命令。" : "可在授权后读写工作区文件；如无必要勿执行无关破坏命令。"}`,
      "禁止递归委派子智能体。请在不超过 6 轮工具调用内直接返回面向主协调者的清晰发现与核心结论。",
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
    let finalText = "";
    let totalIn = 0;
    let totalOut = 0;
    let totalReason = 0;
    let totalCache = 0;

    try {
      for (let stepIdx = 0; stepIdx <= MAX_SUBAGENT_STEPS; stepIdx++) {
        if (signal.aborted) {
          throw new DOMException("Aborted", "AbortError");
        }

        const isLastForcedSummary = stepIdx === MAX_SUBAGENT_STEPS;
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
          tools: isLastForcedSummary ? undefined : allowedTools,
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
          totalOut += stepUsage?.outputTokens || approxTokens(stepText);
          totalReason += stepUsage?.reasoningTokens || approxTokens(stepReason);
          totalCache = stepUsage?.cacheReadTokens || totalCache;
        }

        if (stepText.trim()) {
          finalText = finalText ? `${finalText}\n\n${stepText.trim()}` : stepText.trim();
        }

        if (calls.length === 0 || isLastForcedSummary) {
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

          let outText = "";
          let isError = false;

          if ((c.name as string) === "delegate_subagents") {
            outText = "子智能体禁止再次委派子智能体（防止递归风暴），请直接完成职责内工作。";
            isError = true;
          } else if (
            c.name === "list_files" ||
            c.name === "search_text" ||
            c.name === "read_file" ||
            c.name === "write_file" ||
            c.name === "edit_file" ||
            c.name === "run_command"
          ) {
            const isMutating = c.name === "write_file" || c.name === "edit_file" || c.name === "run_command";
            if (spec.forcedReadOnly && isMutating) {
              outText = `当前子智能体（${spec.meta.label}）处于只读约束，禁止执行 ${c.name}。`;
              isError = true;
            } else {
              const desc = describeToolCall(workspaceRoot, c.name, c.argsJson, Boolean(boundWorkspaceRoot));
              const cmd = c.name === "run_command" ? String(parsed.command ?? "") : undefined;
              let allowed = true;
              if (
                desc.riskLevel !== "read" &&
                needsUserApproval(permissionMode, desc.riskLevel, cmd, approvedCategories)
              ) {
                if (params.requestApproval) {
                  const decision = await params.requestApproval({
                    toolName: c.name,
                    toolCallId: c.id,
                    title: `[子智能体 ${spec.meta.label}] ${desc.title}`,
                    target: desc.target,
                    preview: desc.preview,
                    riskLevel: desc.riskLevel,
                  });
                  if (decision === "deny") {
                    allowed = false;
                    outText = "用户拒绝子智能体执行该修改或命令。";
                    isError = true;
                  } else if (decision === "approve_session") {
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
            const action = String(parsed.action ?? "lint_typography");
            if (spec.forcedReadOnly && action !== "lint_typography") {
              outText = `只读子智能体仅允许 lint_typography，禁止执行 ${action}。`;
              isError = true;
            } else {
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
            }
          } else if (c.name === "math_generate_plot") {
            if (spec.forcedReadOnly) {
              outText = "只读子智能体禁止生成绘图写盘文件。";
              isError = true;
            } else {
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
            }
          } else if (c.name === "office_document_tool") {
            const action = String(parsed.action ?? "inspect_document");
            if (spec.forcedReadOnly && (action === "create_docx" || action === "create_xlsx")) {
              outText = `只读子智能体禁止执行 ${action}。`;
              isError = true;
            } else {
              const r = await executeOfficeDocumentTool({ workspaceRoot, args: parsed, signal });
              outText = r.output;
              isError = !r.ok;
            }
          } else if (c.name === "shuyanqiao_ocr_repair") {
            const action = String(parsed.action ?? "health");
            if (spec.forcedReadOnly && action === "ocr_and_normalize") {
              outText = "只读子智能体仅允许 health / repair_text，禁止落盘裁图。";
              isError = true;
            } else {
              const srv = db.listMcpServers().find((s) => s.builtinId === "vatre-shuyanqiao");
              const r = await executeShuyanqiaoOcrRepair({
                workspaceRoot,
                endpointUrl: srv?.url,
                args: parsed,
                signal,
              });
              outText = r.output;
              isError = !r.ok;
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

  if (effectiveConcurrency === 1) {
    const collectedPrior: string[] = [];
    for (const spec of taskSpecs) {
      await runSingleSubagent(spec, requestedMode === "sequential" ? collectedPrior : []);
      if (spec.record.outputSummary) {
        collectedPrior.push(`### ${spec.record.roleLabel}（${spec.record.title}）\n${spec.record.outputSummary}`);
      }
    }
  } else {
    let cursor = 0;
    const workers = Array.from({ length: effectiveConcurrency }, async () => {
      while (cursor < taskSpecs.length) {
        const idx = cursor++;
        await runSingleSubagent(taskSpecs[idx]!, []);
      }
    });
    await Promise.all(workers);
  }

  const finalRecords = taskSpecs.map((s) => s.record);
  const completedCount = finalRecords.filter((r) => r.status === "completed").length;
  const dispatchNote = isLocalSlot
    ? "本地单槽自适应串行排队"
    : requestedMode === "sequential"
      ? "顺序接力"
      : `云端并发 (${effectiveConcurrency} 槽)`;

  const output = [
    `多子智能体协同完成 ${completedCount}/${finalRecords.length} 项角色任务（调度方式：${dispatchNote}）：`,
    "",
    ...finalRecords.map(
      (r, idx) =>
        `### ${idx + 1}. [${r.roleLabel}] ${r.title} (${r.status} / 工具调用 ${r.toolCallCount} 次)\n${r.outputSummary}`,
    ),
  ].join("\n");

  return {
    ok: completedCount > 0,
    output,
    records: finalRecords,
  };
}
