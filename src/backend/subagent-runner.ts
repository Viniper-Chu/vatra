import { CODE_INTELLIGENCE_READONLY_DEF } from "./code-intelligence";
import { randomUUID } from "node:crypto";
import { PERMISSION_MODE_LABELS } from "../shared/protocol";
import { repairAndParseToolArgs } from "../shared/path-utils";
import type {
  AgentPhase,
  AgentStepRecord,
  AgentToolName,
  ChatMessage,
  ConnectionConfig,
  MultiAgentCollaborationTrace,
  PermissionMode,
  SubagentRunRecord,
  ProviderReplayState,
  TurnUsage,
} from "../shared/protocol";
import type { VatraDatabase } from "./db";
import { type ResolvedLocalPolicy } from "./local-qwen-probe";
import { isLocalConnectionEndpoint } from "./net-policy";
import { getProtocolAdapter } from "./providers";
import { isRetryableStreamError, type ToolSchemaDef } from "./providers/types";
import { compactInFlightSteps } from "./runtime/context-compactor";
import { canChangeFiles, needsFileChange, reportsMissingTools } from "./runtime/plan-execution";
import { ToolLoopGuard } from "./runtime/loop-guard";
import {
  buildCollaborationTrace,
  normalizeRole,
  ROLE_META,
  runMultiAgentCrossReview,
  summarizeArgsSnippet,
} from "./runtime/multi-agent-board";
import { estimateTokens } from "./runtime/token-estimator";
import { isMutatingToolCall } from "./tools/tool-policy";

const CHILD_TOOLS = new Set<AgentToolName>([
  "list_files", "search_text", "read_file", "write_file", "edit_file", "run_command",
  "code_intelligence", "web_search", "web_fetch", "browser_automate",
  "math_sympy_solve", "math_generate_plot", "math_doc_manage", "office_document_tool",
  "search_question_bank", "shuyanqiao_ocr_repair", "job_start", "job_list", "job_output", "job_kill",
  "mcp_call_tool",
]);
const CHILD_READ_TOOLS = new Set<AgentToolName>([
  "list_files", "search_text", "read_file", "code_intelligence", "web_search", "web_fetch",
  "math_sympy_solve", "search_question_bank", "job_list", "job_output",
]);

export const DELEGATE_SUBAGENTS_TOOL_DEF: ToolSchemaDef = {
  name: "delegate_subagents",
  description:
    "将复杂多面任务拆解委派给多个专职子智能体协同完成（最多 4 个角色：planner 规划拆解、researcher 调研、math_verifier 数学验算、coder 编写实现、reviewer 审校验收）。支持 parallel 并行、sequential 顺序接力或 collaborative 共享黑板与集成交叉审查；执行阶段各角色默认继承主会话权限、启用的工具和工作区，已执行操作的分支不自动重放；主协调者可按波次动态追加委派。",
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
            readOnly: { type: "boolean", description: "仅在任务明确要求只读时设为 true。默认继承主会话，不能放宽规划阶段或设置的只读限制" },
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
  tools: ToolSchemaDef[];
  systemPrompt?: string;
  childStops: Map<string, () => void>;
  executeTool: (
    sub: SubagentRunRecord, call: { id: string; name: AgentToolName; argsJson: string }, controller: AbortController,
  ) => Promise<AgentStepRecord["toolCalls"][number]>;
  connection: ConnectionConfig;
  apiKey?: string;
  modelId: string;
  reasoningEffort: ChatMessage["reasoningEffort"];
  localPolicy?: ResolvedLocalPolicy;
  signal: AbortSignal;
  db: VatraDatabase;
  args: Record<string, unknown>;
  waveNumber?: number;
  existingRecords?: SubagentRunRecord[];
  onSubagentUpdated?: (record: SubagentRunRecord) => void;
  onMultiAgentUpdated?: (trace: MultiAgentCollaborationTrace) => void;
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
    connection,
    apiKey,
    modelId,
    reasoningEffort,
    localPolicy,
    signal,
    db,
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

  const restrictBySetting = db.getSettings().subagentAccess === "read_only";
  const taskSpecs = rawTasks.map((item, idx) => {
    const rec = item && typeof item === "object" ? (item as Record<string, unknown>) : {};
    const role = normalizeRole(rec.role);
    const meta = ROLE_META[role];
    const readOnlyReason = readOnlyWorkspace || parentPhase === "plan" ? "phase" :
      restrictBySetting ? "settings" : rec.readOnly === true || rec.readOnly === "true" ? "task" : undefined;
    const forcedReadOnly = Boolean(readOnlyReason);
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
      readOnlyReason,
      permissionMode,
      toolResults: [],
      status: "queued",
      toolCallCount: 0,
      toolSummaries: [],
      outputSummary: "",
      wave: waveNumber,
      startedAt: Date.now(),
    };
    return { record, meta, forcedReadOnly, title, prompt, controller: new AbortController(), retryable: false };
  });

  const emitRecord = (rec: SubagentRunRecord) => {
    params.onSubagentUpdated?.({ ...rec, toolSummaries: [...rec.toolSummaries], toolResults: rec.toolResults?.map(item => ({ ...item })) });
  };

  const stop = (spec: (typeof taskSpecs)[number]) => {
    spec.controller.abort();
    if (spec.record.status === "queued") {
      spec.record.status = "stopped";
      spec.record.outputSummary = "排队时已取消。";
      spec.record.completedAt = Date.now();
      emitRecord(spec.record);
    }
  };
  const stopAll = () => taskSpecs.forEach(stop);
  for (const spec of taskSpecs) {
    params.childStops.set(sessionId + ":" + spec.record.id, () => stop(spec));
    emitRecord(spec.record);
  }
  signal.addEventListener("abort", stopAll, { once: true });
  if (signal.aborted) stopAll();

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
    const signal = spec.controller.signal;
    if (signal.aborted) {
      spec.record.status = "stopped";
      spec.record.completedAt = Date.now();
      spec.record.outputSummary = "排队时已取消。";
      emitRecord(spec.record);
      return;
    }

    spec.record.status = "running";
    spec.record.startedAt = Date.now();
    emitRecord(spec.record);

    const allowedTools = params.tools.filter(t => (spec.forcedReadOnly ? CHILD_READ_TOOLS : CHILD_TOOLS).has(t.name))
      .map(t => {
        if (!spec.forcedReadOnly || t.name !== "code_intelligence") return t;
        return CODE_INTELLIGENCE_READONLY_DEF;
      });

    const sharedText = [...sharedBoardList, ...priorSummaries].filter(Boolean).join("\n\n");
    const priorContext = sharedText ? `\n\n[共享上下文与前序协作信息]\n${sharedText}` : "";
    const systemPrompt = [
      params.systemPrompt,
      spec.meta.guidance,
      "当前实际可调用的工具仅有 " + allowedTools.map(t => t.name).join("、") + "。不得通过其他渠道绕过审批或只读约束。",
      "主会话权限为" + PERMISSION_MODE_LABELS[permissionMode] + "。执行类任务必须以成功的工具调用和复验为依据，阻塞或未做应明确告知。",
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
    let lastFailure = "";
    let blockedWrite = "";
    let changedFiles = false;
    let concluded = false;
    let totalIn = 0;
    let totalOut = 0;
    let totalReason = 0;
    let totalCache = 0;

    try {
      for (let stepIdx = 0; stepIdx <= 24; stepIdx++) {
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
        let stepReplay: ProviderReplayState | undefined;
        let calls: Array<{ id: string; name: AgentToolName; argsJson: string }> = [];

        // 子智能体的流不直接推送到界面，因此瞬时故障（过载/限流/断流）可整步重试，每次重置本步累积量。
        for (let attempt = 0; ; attempt++) {
          stepReason = "";
          stepText = "";
          stepUsage = undefined;
          stepReplay = undefined;
          calls = [];
          try {
            for await (const ev of adapter.stream({
              connection,
              apiKey,
              modelId,
              reasoningEffort: reasoningEffort ?? "low",
              messages: stepMessages,
              tools: stepIdx === 24 ? undefined : allowedTools,
              toolChoice: stepIdx === 24 ? "none" : "auto",
              extraSystemPrompt: systemPrompt,
              localPolicy,
              signal,
            })) {
              if (ev.type === "reasoning-delta") stepReason += ev.text;
              else if (ev.type === "text-delta") stepText += ev.text;
              else if (ev.type === "tool-call") calls.push({ id: ev.id, name: ev.name, argsJson: ev.argsJson });
              else if (ev.type === "replay-state") stepReplay = ev.state;
              else if (ev.type === "usage") stepUsage = ev.usage;
            }
            break;
          } catch (error) {
            if (signal.aborted || attempt >= 2 || !isRetryableStreamError(error)) throw error;
            await new Promise((r) => setTimeout(r, attempt === 0 ? 1500 : 4000));
            signal.throwIfAborted();
          }
        }

        if (stepUsage || stepText || stepReason) {
          totalIn = stepUsage?.inputTokens || totalIn;
          totalOut += stepUsage?.outputTokens || estimateTokens(stepText);
          totalReason += stepUsage?.reasoningTokens || estimateTokens(stepReason);
          totalCache = stepUsage?.cacheReadTokens || totalCache;
        }

        if (calls.length === 0) {
          finalText = stepText.trim();
          concluded = Boolean(finalText);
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

        if (stepIdx === 24) break;
        const toolResults: AgentStepRecord["toolCalls"] = [];
        for (const c of calls) {
          if (signal.aborted) {
            throw new DOMException("Aborted", "AbortError");
          }
          // Never broaden the tools of a running child. Apply new user restrictions immediately.
          spec.record.permissionMode = db.getSessionSummary(sessionId, new Set([sessionId]))?.permissionMode ?? "ask";
          if (!spec.forcedReadOnly && db.getSettings().subagentAccess === "read_only") {
            spec.forcedReadOnly = spec.record.readOnly = true;
            spec.record.readOnlyReason = "settings";
          }
          const args = repairAndParseToolArgs(c.argsJson);
          const parsed = args.value;
          const id = spec.record.id + "_" + (++spec.record.toolCallCount);
          const entry: NonNullable<SubagentRunRecord["toolResults"]>[number] = { id, name: c.name, status: "running" };
          spec.record.toolResults!.push(entry);
          spec.record.toolSummaries.push(summarizeArgsSnippet(c.name, parsed));
          emitRecord(spec.record);
          const loopCheck = subLoopGuard.checkBeforeCall(c.name, c.argsJson);
          let outText = "";
          let isError = true;
          if (!args.ok) {
            outText = "工具参数无法解析，请修正后重试。";
          } else if (spec.forcedReadOnly && isMutatingToolCall(c.name, parsed)) {
            outText = "只读约束生效，不能执行 " + c.name + "，请把具体操作移交主会话的执行阶段。";
          } else if (!allowedTools.some(t => t.name === c.name) || (spec.forcedReadOnly && !CHILD_READ_TOOLS.has(c.name))) {
            outText = "当前任务未开放该工具：" + c.name;
          } else if (loopCheck.blocked) {
            outText = loopCheck.reason ?? "重复调用已拦截。";
          } else {
            const result = await params.executeTool(spec.record, { ...c, id }, spec.controller);
            signal.throwIfAborted();
            outText = result.output;
            isError = Boolean(result.isError);
          }
          entry.status = isError ? "error" : "completed";
          if (isError) entry.detail = outText.slice(0, 220);
          lastFailure = isError ? outText : "";
          if (isMutatingToolCall(c.name, parsed)) {
            const fileAction = canChangeFiles(c.name, parsed);
            if (!isError && fileAction) changedFiles = true;
            if (fileAction) blockedWrite = lastFailure;
          }
          emitRecord(spec.record);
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
          ...(stepReplay ? { replay: stepReplay } : {}),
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

      signal.throwIfAborted();
      lastFailure = blockedWrite || lastFailure;
      if (!lastFailure && !changedFiles && needsFileChange(spec.title + "\n" + spec.prompt) &&
          /(?:已(?:经|成功)?(?:写入|修改|移除|删除|清理|保存|创建|完成)|(?:删除|清理|写入|修改)(?:完成|成功))/u.test(finalText)) {
        lastFailure = "没有与所述文件改动对应的成功操作，请先核对实际状态。";
      }
      const failed = !concluded || Boolean(lastFailure) || reportsMissingTools(finalText) ||
        /(?:未能执行|无法执行|未由我执行)/u.test(finalText);
      spec.record.status = failed ? "error" : "completed";
      spec.record.outputSummary = [lastFailure ? "操作未成功：" + lastFailure.slice(0, 320) : "",
        finalText || "子智能体未返回有效结论，请检查已执行操作后再继续。"].filter(Boolean).join("\n\n");
      spec.record.completedAt = Date.now();
      emitRecord(spec.record);
    } catch (error) {
      const aborted = signal.aborted || (error instanceof Error && error.name === "AbortError");
      spec.record.status = aborted ? "stopped" : "error";
      spec.retryable = !aborted && !spec.record.toolCallCount;
      const current = spec.record.toolResults?.at(-1);
      if (current?.status === "running") current.status = "error";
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
    try {
      await runSingleSubagent(spec, priorSummaries);
      if (spec.retryable && !spec.controller.signal.aborted) {
        spec.record.retried = true;
        await runSingleSubagent(spec, priorSummaries);
      }
    } finally {
      params.childStops.delete(sessionId + ":" + spec.record.id);
    }
  };

  try {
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
  } finally {
    signal.removeEventListener("abort", stopAll);
    for (const spec of taskSpecs) params.childStops.delete(sessionId + ":" + spec.record.id);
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
