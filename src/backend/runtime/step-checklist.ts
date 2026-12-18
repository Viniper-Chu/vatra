import type {
  AgentStepRecord,
  AgentToolName,
  ChatMessage,
  TaskStepItem,
  TaskStepStatus,
  UserQuestionItem,
  WorkflowMode,
} from "../../shared/protocol";
import type { ToolLoopGuard } from "./loop-guard";
import { createChatMessage } from "../../shared/chat-message";

export function parseSlashPrefix(raw: string): { modeOverride?: WorkflowMode; cleanedContent: string } {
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

export function normalizeIncomingQuestions(rawArgs: Record<string, unknown>): {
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

export function normalizeIncomingSteps(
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
    const dependsOn = Array.isArray(rec.dependsOn)
      ? rec.dependsOn.map((d) => String(d).trim()).filter(Boolean).slice(0, 6)
      : undefined;
    const note = typeof rec.note === "string" && rec.note.trim() ? rec.note.trim().slice(0, 120) : undefined;
    out.push({
      id,
      title,
      status,
      ...(dependsOn && dependsOn.length > 0 ? { dependsOn } : {}),
      ...(note ? { note } : {}),
    });
  }
  return out;
}

export function analyzeChecklistTransition(
  prevSteps: TaskStepItem[] | undefined,
  nextSteps: TaskStepItem[],
  explicitReason?: string,
): { revised: boolean; reason?: string; dependencyWarnings: string[] } {
  const statusById = new Map<string, TaskStepStatus>();
  for (const s of nextSteps) {
    statusById.set(s.id, s.status);
  }
  const dependencyWarnings: string[] = [];
  for (const step of nextSteps) {
    if (step.status !== "in_progress" || !step.dependsOn?.length) continue;
    const unmet = step.dependsOn.filter((depId) => {
      const st = statusById.get(depId);
      return st !== undefined && st !== "done" && st !== "skipped";
    });
    if (unmet.length > 0) {
      dependencyWarnings.push(`步骤「${step.title}」仍依赖未完成前置项：${unmet.join(", ")}`);
    }
  }

  let revised = false;
  let reason = explicitReason?.trim() || "";
  if (prevSteps && prevSteps.length > 0) {
    const prevSig = prevSteps.map((s) => `${s.id}:${s.title}:${(s.dependsOn ?? []).join(",")}`).join("|");
    const nextSig = nextSteps.map((s) => `${s.id}:${s.title}:${(s.dependsOn ?? []).join(",")}`).join("|");
    if (prevSig !== nextSig || reason.length > 0) {
      revised = true;
      if (!reason) {
        reason =
          prevSteps.length !== nextSteps.length
            ? `依据执行反馈动态调整步骤数量（${prevSteps.length} -> ${nextSteps.length} 步）`
            : "依据执行反馈调整步骤顺序或依赖关系";
      }
    }
  }
  return { revised, ...(revised ? { reason } : {}), dependencyWarnings };
}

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

export type LinearContinuationSegment =
  | { kind: "agent_step"; step: AgentStepRecord }
  | { kind: "nudge_exchange"; assistantText: string; userNudge: string };

export function buildLinearContinuationMessages(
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
      out.push(createChatMessage({
        id: `${assistantTemplate.id}_nudge_u_${i}`,
        sessionId: assistantTemplate.sessionId,
        parentId: assistantTemplate.id,
        role: "user",
        content: seg.userNudge,
        reasoningRaw: "",
        status: "completed",
      }));
    }
  }
  flushAgentBuf("tail");
  return out;
}

export const MID_ACTION_TRANSITION_NUDGE_PROMPT =
  "[系统执行续推] 你刚说明了下一步操作但未发出工具调用，请直接调用相应工具继续执行；全部步骤与核验完成后再输出最终结果。";

export const EMPTY_AFTER_REASONING_NUDGE_PROMPT =
  "[系统执行续推] 上一步仅输出了思考过程而未发出工具调用或正式正文。请收敛单步思考篇幅，直接调用所需工具推进当前步骤，或输出最终完整结果。";

export const TRUNCATED_TOOL_CALL_NUDGE_PROMPT =
  "[系统工具调用截断续推] 上一步发出的工具调用因单步输出过长被截断，未能执行。请精简或分步写入内容后重新发出该工具调用。";

export const FORCED_STEP_LIMIT_NOTICE =
  "[系统步数上限收口] 已达单轮最大工具步数上限，本步已关闭工具调用。请勿再宣布下一步工具操作，直接汇总当前已完成成果、生成文件路径与剩余待办事项。";

export function looksLikeMidActionTransition(stepText: string): boolean {
  const trimmed = (stepText ?? "").trim();
  if (!trimmed || trimmed.length > 2600) return false;
  if (
    /(?:!\[[^\]]*\]\(|\[[^\]]+\]\([^)]+\)|已完成全部|全部步骤已完成|均已达成|最终总结如下|最终答案如下|最终报告|最终输出)/u.test(
      trimmed,
    )
  ) {
    return false;
  }
  const paragraphs = trimmed
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter(Boolean);
  const tail = paragraphs.at(-1) ?? "";
  if (!tail || /[?？]$/u.test(tail) || /^#{1,6}\s/u.test(tail)) return false;

  if (tail.length <= 220 && /[:：]$/u.test(tail)) {
    return true;
  }

  if (
    /(?:^|[。！？；;，,]\s*)(?:(?:现在|接下来|下一步|下面|马上|紧接着|现需|需把|需先|先确认|先核查|先核验|重写|改用|再补)(?:[^。！？\n]{1,120})|(?:首先|随后|顺便)?\s*(?:我将|我先|我来|我会|我们先|将要|准备|开始|先去|先查|先读|先看|先核对|先检索|先导出|先编译|先生成|先补充|先调整|先验证|先测试|先排查|先修复|继续(?:排查|读取|检索|查看|检查|核对|核验|运行|执行|编译|生成|导出|修改|完善|推进|完成))(?:[^。！？\n]{2,120}))[。：:…!！]?$/u.test(
      tail,
    )
  ) {
    return true;
  }
  return (
    tail.length <= 180 &&
    /(?:导出|读取|检索|查找|查看|检查|核对|核验|运行|执行|编译|生成|补充|调整|步骤|清单|之前|如下)[:：]$/u.test(tail)
  );
}

function shouldNudgeMidActionTransition(opts: {
  isForcedSummary: boolean;
  stepsSoFar: AgentStepRecord[];
  nudgesUsed: number;
  stepText: string;
  hasPendingInteraction: boolean;
}): boolean {
  if (
    opts.isForcedSummary ||
    opts.nudgesUsed >= 3 ||
    opts.hasPendingInteraction ||
    opts.stepsSoFar.length === 0
  ) {
    return false;
  }
  return looksLikeMidActionTransition(opts.stepText);
}

export function shouldNudgeEmptyAfterReasoning(opts: {
  isForcedSummary: boolean;
  nudgesUsed: number;
  stepText: string;
  stepReasoning: string;
  hasPendingInteraction: boolean;
}): boolean {
  if (opts.isForcedSummary || opts.nudgesUsed >= 3 || opts.hasPendingInteraction) {
    return false;
  }
  return !opts.stepText.trim() && opts.stepReasoning.trim().length > 0;
}

export function shouldNudgeIncompleteSteps(opts: {
  isForcedSummary: boolean;
  stepsSoFar: AgentStepRecord[];
  nudgesUsed: number;
  taskSteps?: TaskStepItem[];
  hasPendingInteraction: boolean;
  forceCheckSteps?: boolean;
  stepText?: string;
}): boolean {
  if (opts.isForcedSummary || opts.nudgesUsed >= 3 || opts.hasPendingInteraction) return false;
  const explicitStepsUsed = opts.stepsSoFar.some((st) =>
    st.toolCalls.some((tc) => tc.name === "update_steps"),
  );
  if (!explicitStepsUsed && !opts.forceCheckSteps) return false;
  const hasFailed = Boolean(opts.taskSteps?.some((s) => s.status === "failed"));
  if (hasFailed) return false;
  const hasPending = Boolean(opts.taskSteps?.some((s) => s.status === "pending"));
  if (hasPending) return true;
  const hasInProgress = Boolean(opts.taskSteps?.some((s) => s.status === "in_progress"));
  if (!hasInProgress) return false;
  const txt = opts.stepText?.trim() ?? "";
  return !txt || looksLikeMidActionTransition(txt);
}

/**
 * 本步无工具调用时的续写催促决策（截断工具调用 → 未完成步骤 → 半途过渡 → 只想不答），按优先级取第一条。
 * 返回 null 表示本轮可正常收尾；`counter` 指明调用方应递增哪个催促计数。
 */
export function pickNoToolCallNudge(opts: {
  finishReason?: string | null;
  isForcedSummary: boolean;
  enableStepNudges: boolean;
  stepsSoFar: AgentStepRecord[];
  taskSteps?: TaskStepItem[];
  stepText: string;
  stepReasoning: string;
  hasPendingInteraction: boolean;
  forceCheckSteps: boolean;
  incompleteStepNudges: number;
  transitionNudges: number;
}): { prompt: string; counter: "incompleteSteps" | "transition" } | null {
  const { isForcedSummary, stepsSoFar, stepText, hasPendingInteraction } = opts;
  if (opts.finishReason === "truncated_tool_call" && !isForcedSummary && opts.transitionNudges < 3) {
    return { prompt: TRUNCATED_TOOL_CALL_NUDGE_PROMPT, counter: "transition" };
  }
  if (!opts.enableStepNudges) return null;
  if (
    opts.taskSteps &&
    shouldNudgeIncompleteSteps({
      isForcedSummary,
      stepsSoFar,
      nudgesUsed: opts.incompleteStepNudges,
      taskSteps: opts.taskSteps,
      hasPendingInteraction,
      forceCheckSteps: opts.forceCheckSteps,
      stepText,
    })
  ) {
    return { prompt: buildIncompleteStepsNudgePrompt(opts.taskSteps), counter: "incompleteSteps" };
  }
  if (
    shouldNudgeMidActionTransition({
      isForcedSummary,
      stepsSoFar,
      nudgesUsed: opts.transitionNudges,
      stepText,
      hasPendingInteraction,
    })
  ) {
    return { prompt: MID_ACTION_TRANSITION_NUDGE_PROMPT, counter: "transition" };
  }
  if (
    shouldNudgeEmptyAfterReasoning({
      isForcedSummary,
      nudgesUsed: opts.transitionNudges,
      stepText,
      stepReasoning: opts.stepReasoning,
      hasPendingInteraction,
    })
  ) {
    return { prompt: EMPTY_AFTER_REASONING_NUDGE_PROMPT, counter: "transition" };
  }
  return null;
}

export async function runIncomingToolBatch<TCall extends { id: string; name: string; argsJson: string }>(
  calls: TCall[],
  signal: AbortSignal,
  getTaskSteps: () => TaskStepItem[] | undefined,
  executeCall: (call: TCall) => Promise<AgentStepRecord["toolCalls"][number]>,
  opts?: {
    isParallelSafe?: (call: TCall) => boolean;
    loopGuard?: ToolLoopGuard;
  },
): Promise<Array<AgentStepRecord["toolCalls"][number]>> {
  const results: Array<AgentStepRecord["toolCalls"][number]> = [];
  const runOne = async (call: TCall): Promise<AgentStepRecord["toolCalls"][number]> => {
    if (signal.aborted) {
      throw new DOMException("Aborted", "AbortError");
    }
    const check = opts?.loopGuard?.checkBeforeCall(call.name, call.argsJson);
    if (check?.blocked) {
      return {
        id: call.id,
        name: call.name as AgentToolName,
        argsJson: call.argsJson,
        output: check.reason ?? "连续重复或失败，已拦截相同参数调用。",
        isError: true,
      };
    }
    const resItem = await executeCall(call);
    if (opts?.loopGuard) {
      resItem.output = opts.loopGuard.recordAfterCall(
        call.name,
        call.argsJson,
        Boolean(resItem.isError),
        resItem.output,
      );
    }
    const steps = getTaskSteps();
    if (call.name !== "update_steps" && steps?.length) {
      const progressNote = buildChecklistProgressNote(steps);
      if (progressNote) {
        resItem.output += progressNote;
      }
    }
    return resItem;
  };

  let idx = 0;
  while (idx < calls.length) {
    if (signal.aborted) {
      throw new DOMException("Aborted", "AbortError");
    }
    const first = calls[idx]!;
    if (opts?.isParallelSafe?.(first)) {
      const group: TCall[] = [first];
      while (idx + group.length < calls.length && group.length < 6) {
        const nextCall = calls[idx + group.length]!;
        if (!opts.isParallelSafe(nextCall)) break;
        group.push(nextCall);
      }
      if (group.length > 1) {
        const batchOut = await Promise.all(group.map((c) => runOne(c)));
        results.push(...batchOut);
      } else {
        results.push(await runOne(first));
      }
      idx += group.length;
      continue;
    }
    results.push(await runOne(first));
    idx += 1;
  }
  return results;
}
