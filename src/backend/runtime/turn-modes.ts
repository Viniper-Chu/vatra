import { fallbackPlan, reportsMissingTools } from "./plan-execution";
import { randomUUID } from "node:crypto";
import { safeJsonParseObj } from "../../shared/path-utils";
import type {
  AgentStepRecord,
  SessionGoalState,
  WorkbenchArtifact,
} from "../../shared/protocol";
import { MEMORY_MANAGE_TOOL_DEF } from "../memory-store";
import type { ToolSchemaDef } from "../providers/types";
import { executeRegisteredToolCall } from "../tools/tool-registry";
import { isReadOnlyToolCallSafe } from "../tools/tool-policy";
import {
  ASK_USER_QUESTION_TOOL_DEF,
  EXIT_PLAN_MODE_TOOL_DEF,
  PUBLISH_ARTIFACT_TOOL_DEF,
  READ_ONLY_WORKSPACE_TOOL_DEFS,
  UPDATE_GOAL_STATE_TOOL_DEF,
  UPDATE_STEPS_TOOL_DEF,
  WORKSPACE_TOOL_DEFS,
} from "../workspace-tools";
import { compactContinuationSegmentsBatch } from "./context-compactor";
import { ToolLoopGuard } from "./loop-guard";
import {
  deriveAutoTitle,
  type TurnModeRuntimeContext,
} from "./runtime-helpers";
import {
  buildIncompleteStepsNudgePrompt,
  buildLinearContinuationMessages,
  EMPTY_AFTER_REASONING_NUDGE_PROMPT,
  extractInitialStepsFromPlanText,
  FORCED_STEP_LIMIT_NOTICE,
  MID_ACTION_TRANSITION_NUDGE_PROMPT,
  runIncomingToolBatch,
  shouldNudgeEmptyAfterReasoning,
  shouldNudgeIncompleteSteps,
  shouldNudgeMidActionTransition,
  TRUNCATED_TOOL_CALL_NUDGE_PROMPT,
  type LinearContinuationSegment,
} from "./step-checklist";

function buildDefaultTurnTools(extraAllTools: ToolSchemaDef[]): ToolSchemaDef[] {
  return [
    ...WORKSPACE_TOOL_DEFS,
    ...extraAllTools,
    MEMORY_MANAGE_TOOL_DEF,
    UPDATE_STEPS_TOOL_DEF,
    ASK_USER_QUESTION_TOOL_DEF,
    PUBLISH_ARTIFACT_TOOL_DEF,
  ];
}

async function runLinearReActLoop(
  ctx: TurnModeRuntimeContext,
  opts: {
    phase: "single" | "execute";
    tools: ToolSchemaDef[];
    systemPrompt?: string;
    maxSteps?: number;
    enableStepNudge: boolean;
    initialSegments?: LinearContinuationSegment[];
  },
): Promise<void> {
  const {
    sessionId,
    assistantMessage,
    agentCwd,
    hasBoundWorkspace,
    boundWorkspaceRoot,
    session,
    frozenHistory,
    controller,
    collector,
    maybeFlush,
    streamOneStep,
    connection,
    apiKey,
    modelId,
    reasoningEffort,
    localPolicy,
  } = ctx;

  const stepsSoFar = assistantMessage.agentSteps ?? [];
  const stepOffset = stepsSoFar.length;
  const stepCap = opts.maxSteps ?? Number.POSITIVE_INFINITY;
  let workingHistory = [...frozenHistory];
  const continuationSegments: LinearContinuationSegment[] = [...(opts.initialSegments ?? [])];
  const loopGuard = new ToolLoopGuard();
  let incompleteStepNudges = 0;
  let transitionNudges = 0;
  let midTurnCompactions = 0;
  let correctedToolClaim = false;

  for (let loopIdx = 0; ; loopIdx++) {
    if (controller.signal.aborted) {
      throw new DOMException("Aborted", "AbortError");
    }

    const stepIdx = stepOffset + loopIdx;
    const isForcedSummary = Number.isFinite(stepCap) && loopIdx >= stepCap;
    const stepTools = opts.tools;
    const segmentsForStep: LinearContinuationSegment[] = isForcedSummary
      ? [
          ...continuationSegments,
          {
            kind: "nudge_exchange",
            assistantText: "已完成前序多步工具执行。",
            userNudge: FORCED_STEP_LIMIT_NOTICE,
          },
        ]
      : continuationSegments;
    const stepMessages = buildLinearContinuationMessages(
      workingHistory,
      assistantMessage,
      segmentsForStep,
    );

    if (
      continuationSegments.length > 0 &&
      assistantMessage.content.trim() &&
      !assistantMessage.content.endsWith("\n\n")
    ) {
      assistantMessage.content += "\n\n";
      ctx.emit({
        type: "text.delta",
        sessionId,
        messageId: assistantMessage.id,
        delta: "\n\n",
      });
    }

    const { stepReasoning, stepText, incomingToolCalls, stepUsage, finishReason } = await streamOneStep({
      phase: opts.phase,
      stepConnection: connection,
      stepApiKey: apiKey,
      stepModelId: modelId,
      stepEffort: reasoningEffort,
      stepLocalPolicy: localPolicy,
      stepMessages,
      stepTools,
      stepToolChoice: isForcedSummary ? "none" : undefined,
      stepSystemPrompt: opts.systemPrompt,
    });

    if (incomingToolCalls.length === 0) {
      if (!correctedToolClaim && !isForcedSummary && reportsMissingTools(stepText) &&
          stepTools.some(t => t.name === "run_command") &&
          !assistantMessage.toolCalls.some(t => t.status === "denied" || t.name === "run_command")) {
        correctedToolClaim = true;
        continuationSegments.push({
          kind: "nudge_exchange", assistantText: stepText,
          userNudge: "当前执行阶段已提供 run_command、write_file 和 edit_file。请依据当前工具列表和授权边界处理，不要沿用规划阶段权限，也不要操控终端窗口代替工具。若已有成功操作，只做核验，不重复执行。",
        });
        if (assistantMessage.content.endsWith(stepText)) {
          assistantMessage.content = assistantMessage.content.slice(0, -stepText.length);
          ctx.emit({ type: "text.reset", sessionId, messageId: assistantMessage.id, content: assistantMessage.content });
        }
        continue;
      }
      if (
        finishReason === "length" &&
        !isForcedSummary &&
        ctx.compactInFlightIfNeeded
      ) {
        const cRes = await ctx.compactInFlightIfNeeded({
          workingHistory,
          continuationSegments,
          stepUsage,
          finishReason,
          compactionsUsed: midTurnCompactions,
          stepConnection: connection,
          stepApiKey: apiKey,
          stepModelId: modelId,
        });
        if (cRes.compacted) {
          workingHistory = cRes.nextHistory;
          continuationSegments.splice(0, continuationSegments.length, ...cRes.nextSegments, {
            kind: "nudge_exchange",
            assistantText: stepText,
            userNudge: "上下文已自动压缩释放空间，请紧接上一步已核对结果继续完成任务与最终答复。",
          });
          midTurnCompactions += 1;
          maybeFlush(true);
          continue;
        }
      }
      if (finishReason === "truncated_tool_call" && !isForcedSummary && transitionNudges < 3) {
        transitionNudges += 1;
        continuationSegments.push({
          kind: "nudge_exchange",
          assistantText: stepText,
          userNudge: TRUNCATED_TOOL_CALL_NUDGE_PROMPT,
        });
        maybeFlush(true);
        continue;
      }
      const hasRemainingPending =
        opts.enableStepNudge &&
        shouldNudgeIncompleteSteps({
          isForcedSummary,
          stepsSoFar,
          nudgesUsed: incompleteStepNudges,
          taskSteps: assistantMessage.taskSteps,
          hasPendingInteraction:
            ctx.pendingApprovals.has(sessionId) || ctx.pendingQuestions.has(sessionId),
          forceCheckSteps: Boolean(ctx.inheritedPendingSteps),
          stepText,
        });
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
      if (
        opts.enableStepNudge &&
        shouldNudgeMidActionTransition({
          isForcedSummary,
          stepsSoFar,
          nudgesUsed: transitionNudges,
          stepText,
          hasPendingInteraction:
            ctx.pendingApprovals.has(sessionId) || ctx.pendingQuestions.has(sessionId),
        })
      ) {
        transitionNudges += 1;
        continuationSegments.push({
          kind: "nudge_exchange",
          assistantText: stepText,
          userNudge: MID_ACTION_TRANSITION_NUDGE_PROMPT,
        });
        maybeFlush(true);
        continue;
      }
      if (
        opts.enableStepNudge &&
        shouldNudgeEmptyAfterReasoning({
          isForcedSummary,
          nudgesUsed: transitionNudges,
          stepText,
          stepReasoning,
          hasPendingInteraction:
            ctx.pendingApprovals.has(sessionId) || ctx.pendingQuestions.has(sessionId),
        })
      ) {
        transitionNudges += 1;
        continuationSegments.push({
          kind: "nudge_exchange",
          assistantText: stepText,
          userNudge: EMPTY_AFTER_REASONING_NUDGE_PROMPT,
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

    const stepToolResults = await runIncomingToolBatch(
      incomingToolCalls,
      controller.signal,
      () => assistantMessage.taskSteps,
      (call) =>
        executeRegisteredToolCall(ctx.toolHost, {
          sessionId,
          assistantMessage,
          workspaceRoot: agentCwd,
          hasBoundWorkspace,
          boundWorkspaceRoot,
          projectId: session.projectId,
          workflowMode: "default",
          crossSessionDepth: ctx.crossSessionDepth,
          collector,
          call,
          controller,
          maybeFlush,
        }),
      {
        isParallelSafe: (c) => isReadOnlyToolCallSafe(c.name, c.argsJson),
        loopGuard,
      },
    );

    const nextAgentStep: AgentStepRecord = {
      stepIndex: stepIdx,
      ...(stepReasoning ? { reasoning: stepReasoning } : {}),
      content: stepText,
      toolCalls: stepToolResults,
    };
    stepsSoFar.push(nextAgentStep);
    incompleteStepNudges = 0;
    transitionNudges = 0;
    continuationSegments.push({ kind: "agent_step", step: nextAgentStep });
    compactContinuationSegmentsBatch(continuationSegments);
    if (ctx.compactInFlightIfNeeded) {
      const cRes = await ctx.compactInFlightIfNeeded({
        workingHistory,
        continuationSegments,
        stepUsage,
        finishReason,
        compactionsUsed: midTurnCompactions,
        stepConnection: connection,
        stepApiKey: apiKey,
        stepModelId: modelId,
      });
      if (cRes.compacted) {
        workingHistory = cRes.nextHistory;
        continuationSegments.splice(0, continuationSegments.length, ...cRes.nextSegments);
        midTurnCompactions += 1;
      }
    }
    assistantMessage.agentSteps = stepsSoFar;
    ctx.emit({
      type: "trace.updated",
      sessionId,
      messageId: assistantMessage.id,
      agentSteps: [...stepsSoFar],
    });
    maybeFlush(true);
    if (isForcedSummary) break;
  }
}

export async function executeRoutedRepairPass(
  ctx: TurnModeRuntimeContext,
  correctionPrompt: string,
): Promise<void> {
  const { session, assistantMessage, extraAllTools, extraSystemPrompt, approvedPlanArtifact } = ctx;
  const toolStepsOnly = (assistantMessage.agentSteps ?? []).filter((s) => s.toolCalls.length > 0);
  if (assistantMessage.agentSteps && assistantMessage.agentSteps.length !== toolStepsOnly.length) {
    assistantMessage.agentSteps = toolStepsOnly;
  }
  const priorText = assistantMessage.content.trim();
  const initialSegments: LinearContinuationSegment[] = [
    ...toolStepsOnly.map((step): LinearContinuationSegment => ({ kind: "agent_step", step })),
    {
      kind: "nudge_exchange",
      assistantText: priorText || "（此前未输出有效正文或文件调用）",
      userNudge: correctionPrompt,
    },
  ];
  await runLinearReActLoop(ctx, {
    phase: session.dualModelEnabled && !approvedPlanArtifact ? "execute" : "single",
    tools: buildDefaultTurnTools(extraAllTools),
    systemPrompt: extraSystemPrompt,
    maxSteps: 4,
    enableStepNudge: false,
    initialSegments,
  });
}

export async function executeWorkflowOrSingleTurn(
  ctx: TurnModeRuntimeContext,
): Promise<WorkbenchArtifact | undefined> {
  const {
    sessionId,
    session,
    assistantMessage,
    agentCwd,
    hasBoundWorkspace,
    boundWorkspaceRoot,
    workflowMode,
    extraSystemPrompt,
    extraReadOnlyTools,
    extraAllTools,
    approvedPlanArtifact,
    frozenHistory,
    lastUserContent,
    controller,
    collector,
    maybeFlush,
    resetSessionWorkflowToDefault,
    streamOneStep,
    connection,
    apiKey,
    modelId,
    reasoningEffort,
    localPolicy,
    plannerConnection,
    plannerApiKey,
    plannerLocalPolicy,
  } = ctx;

  let completedPlanArtifact = approvedPlanArtifact;

  if (workflowMode === "plan" && !approvedPlanArtifact) {
    const useConn = session.dualModelEnabled ? plannerConnection : connection;
    const useKey = session.dualModelEnabled ? plannerApiKey : apiKey;
    const useModel = session.dualModelEnabled ? session.plannerModelId : modelId;
    const useEffort = session.dualModelEnabled ? session.plannerReasoningEffort : reasoningEffort;
    const useLocal = session.dualModelEnabled ? plannerLocalPolicy : localPolicy;

    const planTools: ToolSchemaDef[] = [
      ...READ_ONLY_WORKSPACE_TOOL_DEFS,
      ...extraReadOnlyTools,
      MEMORY_MANAGE_TOOL_DEF,
      UPDATE_STEPS_TOOL_DEF,
      ASK_USER_QUESTION_TOOL_DEF,
      PUBLISH_ARTIFACT_TOOL_DEF,
      EXIT_PLAN_MODE_TOOL_DEF,
    ];
    const planPrompt = [
      extraSystemPrompt,
      `[规划模式 /plan]\n本轮仅做调研与方案，主会话和所有子任务均只读。用户选择范围不等于切换到执行阶段。不要委派写入或删除，也不要把本阶段限制写成工具缺失或让用户手工执行。批准后自动进入可操作的执行阶段。请按需使用 list_files / search_text / read_file / web_search 只读查探现场；如有关键需求或设计取舍需对齐，可调用 ask_user_question 向用户展示单选/多选问询卡；最后请调用 publish_artifact（kind: "plan", awaitApproval: true）产出清晰可执行的分步方案，供用户在右侧「计划」面板确认后再执行。`,
    ]
      .filter(Boolean)
      .join("\n\n");

    let publishedPlan: WorkbenchArtifact | null = null;
    let exitPlanText = "";
    let lastPlanText = "";
    const stepsSoFar = assistantMessage.agentSteps ?? [];
    let planHistory = [...frozenHistory];
    const planSegments: LinearContinuationSegment[] = stepsSoFar.map((s) => ({ kind: "agent_step", step: s }));
    let planCompactions = 0;

    for (let stepIdx = 0; ; stepIdx++) {
      if (controller.signal.aborted) {
        throw new DOMException("Aborted", "AbortError");
      }
      const stepMessages = buildLinearContinuationMessages(planHistory, assistantMessage, planSegments);

      const { stepReasoning, stepText, incomingToolCalls, stepUsage, finishReason } = await streamOneStep({
        phase: session.dualModelEnabled ? "plan" : "single",
        stepConnection: useConn,
        stepApiKey: useKey,
        stepModelId: useModel,
        stepEffort: useEffort,
        stepLocalPolicy: useLocal,
        stepMessages,
        stepTools: planTools,
        stepSystemPrompt: planPrompt,
      });
      if (stepText.trim()) lastPlanText = stepText;

      const exitCall = incomingToolCalls.find((c) => c.name === "exit_plan_mode");
      const nonExitCalls = incomingToolCalls.filter((c) => c.name !== "exit_plan_mode");

      if (nonExitCalls.length === 0 && !exitCall) {
        if (finishReason === "length" && ctx.compactInFlightIfNeeded) {
          const cRes = await ctx.compactInFlightIfNeeded({
            workingHistory: planHistory,
            continuationSegments: planSegments,
            stepUsage,
            finishReason,
            compactionsUsed: planCompactions,
            stepConnection: useConn,
            stepApiKey: useKey,
            stepModelId: useModel,
          });
          if (cRes.compacted) {
            planHistory = cRes.nextHistory;
            planSegments.splice(0, planSegments.length, ...cRes.nextSegments, {
              kind: "nudge_exchange",
              assistantText: stepText,
              userNudge: "上下文已自动压缩释放空间，请继续完成只读调研并输出完整方案。",
            });
            planCompactions += 1;
            maybeFlush(true);
            continue;
          }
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
      for (const call of nonExitCalls) {
        if (controller.signal.aborted) {
          throw new DOMException("Aborted", "AbortError");
        }
        stepToolResults.push(
          await executeRegisteredToolCall(ctx.toolHost, {
            sessionId,
            assistantMessage,
            workspaceRoot: agentCwd,
            hasBoundWorkspace,
            boundWorkspaceRoot,
            projectId: session.projectId,
            readOnlyWorkspace: true,
            workflowMode: "plan",
            crossSessionDepth: ctx.crossSessionDepth,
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
        const parsed = safeJsonParseObj(exitCall.argsJson);
        exitPlanText = String(parsed.plan ?? "").trim() || stepText.trim();
        stepToolResults.push({
          id: exitCall.id,
          name: "exit_plan_mode",
          argsJson: exitCall.argsJson,
          output: "方案已生成，正在推送至工作台等待用户批准执行。",
        });
      }

      const nextPlanStep: AgentStepRecord = {
        stepIndex: stepIdx,
        ...(stepReasoning ? { reasoning: stepReasoning } : {}),
        content: stepText,
        toolCalls: stepToolResults,
      };
      stepsSoFar.push(nextPlanStep);
      planSegments.push({ kind: "agent_step", step: nextPlanStep });
      compactContinuationSegmentsBatch(planSegments);
      if (ctx.compactInFlightIfNeeded && !exitCall && !publishedPlan) {
        const cRes = await ctx.compactInFlightIfNeeded({
          workingHistory: planHistory,
          continuationSegments: planSegments,
          stepUsage,
          finishReason,
          compactionsUsed: planCompactions,
          stepConnection: useConn,
          stepApiKey: useKey,
          stepModelId: useModel,
        });
        if (cRes.compacted) {
          planHistory = cRes.nextHistory;
          planSegments.splice(0, planSegments.length, ...cRes.nextSegments);
          planCompactions += 1;
        }
      }
      assistantMessage.agentSteps = stepsSoFar;
      ctx.emit({
        type: "trace.updated",
        sessionId,
        messageId: assistantMessage.id,
        agentSteps: [...stepsSoFar],
      });
      maybeFlush(true);

      if (exitCall || publishedPlan) {
        break;
      }
    }

    if (!publishedPlan) {
      const draftText = (exitPlanText || lastPlanText || assistantMessage.content).trim();
      const fallbackPlanBody = fallbackPlan(lastUserContent, assistantMessage, draftText);
      if (fallbackPlanBody !== draftText) {
        const summary = "已整理执行范围与核验步骤。当前处于只读规划阶段，批准后将按主会话权限执行。";
        assistantMessage.content = summary;
        const last = assistantMessage.agentSteps?.at(-1);
        if (last && !last.toolCalls.length) last.content = summary;
        ctx.emit({ type: "text.reset", sessionId, messageId: assistantMessage.id, content: summary });
      }
      if (fallbackPlanBody) {
        const createdPlan = ctx.db.upsertArtifact({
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
        ctx.emit({
          type: "artifact.upserted",
          sessionId,
          messageId: assistantMessage.id,
          artifact: createdPlan,
        });
        if (!assistantMessage.content.trim()) {
          const summaryText = `已为你整理方案「${createdPlan.title}」，并固定到右侧工作台「计划」标签页等待你审阅与批准执行。`;
          assistantMessage.content = summaryText;
          ctx.emit({ type: "text.delta", sessionId, messageId: assistantMessage.id, delta: summaryText });
        }
      }
    } else if (!assistantMessage.content.trim()) {
      const doneText = `规划方案「${(publishedPlan as WorkbenchArtifact).title}」已生成并送达右侧工作台，请点击「批准并开始执行」。`;
      assistantMessage.content = doneText;
      ctx.emit({ type: "text.delta", sessionId, messageId: assistantMessage.id, delta: doneText });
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
      ...extraReadOnlyTools,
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
    let grillHistory = [...frozenHistory];
    const grillSegments: LinearContinuationSegment[] = stepsSoFar.map((s) => ({ kind: "agent_step", step: s }));
    let grillCompactions = 0;
    for (let stepIdx = 0; ; stepIdx++) {
      if (controller.signal.aborted) {
        throw new DOMException("Aborted", "AbortError");
      }
      const stepMessages = buildLinearContinuationMessages(grillHistory, assistantMessage, grillSegments);

      if (stepsSoFar.length > 0 && assistantMessage.content.trim()) {
        assistantMessage.content += "\n\n";
        ctx.emit({ type: "text.delta", sessionId, messageId: assistantMessage.id, delta: "\n\n" });
      }

      const { stepReasoning, stepText, incomingToolCalls, stepUsage, finishReason } = await streamOneStep({
        phase: session.dualModelEnabled ? "plan" : "single",
        stepConnection: useConn,
        stepApiKey: useKey,
        stepModelId: useModel,
        stepEffort: useEffort,
        stepLocalPolicy: useLocal,
        stepMessages,
        stepTools: grillTools,
        stepSystemPrompt: grillPrompt,
      });

      if (incomingToolCalls.length === 0) {
        if (finishReason === "length" && ctx.compactInFlightIfNeeded) {
          const cRes = await ctx.compactInFlightIfNeeded({
            workingHistory: grillHistory,
            continuationSegments: grillSegments,
            stepUsage,
            finishReason,
            compactionsUsed: grillCompactions,
            stepConnection: useConn,
            stepApiKey: useKey,
            stepModelId: useModel,
          });
          if (cRes.compacted) {
            grillHistory = cRes.nextHistory;
            grillSegments.splice(0, grillSegments.length, ...cRes.nextSegments, {
              kind: "nudge_exchange",
              assistantText: stepText,
              userNudge: "上下文已自动压缩释放空间，请继续澄清追问或收敛最终纪要。",
            });
            grillCompactions += 1;
            maybeFlush(true);
            continue;
          }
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
        stepToolResults.push(
          await executeRegisteredToolCall(ctx.toolHost, {
            sessionId,
            assistantMessage,
            workspaceRoot: agentCwd,
            hasBoundWorkspace,
            boundWorkspaceRoot,
            projectId: session.projectId,
            readOnlyWorkspace: true,
            workflowMode: "grill",
            crossSessionDepth: ctx.crossSessionDepth,
            collector,
            call,
            controller,
            maybeFlush,
          }),
        );
      }
      const nextGrillStep: AgentStepRecord = {
        stepIndex: stepIdx,
        ...(stepReasoning ? { reasoning: stepReasoning } : {}),
        content: stepText,
        toolCalls: stepToolResults,
      };
      stepsSoFar.push(nextGrillStep);
      grillSegments.push({ kind: "agent_step", step: nextGrillStep });
      compactContinuationSegmentsBatch(grillSegments);
      if (ctx.compactInFlightIfNeeded) {
        const cRes = await ctx.compactInFlightIfNeeded({
          workingHistory: grillHistory,
          continuationSegments: grillSegments,
          stepUsage,
          finishReason,
          compactionsUsed: grillCompactions,
          stepConnection: useConn,
          stepApiKey: useKey,
          stepModelId: useModel,
        });
        if (cRes.compacted) {
          grillHistory = cRes.nextHistory;
          grillSegments.splice(0, grillSegments.length, ...cRes.nextSegments);
          grillCompactions += 1;
        }
      }
      assistantMessage.agentSteps = stepsSoFar;
      ctx.emit({
        type: "trace.updated",
        sessionId,
        messageId: assistantMessage.id,
        agentSteps: [...stepsSoFar],
      });
      maybeFlush(true);
    }
    resetSessionWorkflowToDefault();
  } else if (workflowMode === "goal" && !approvedPlanArtifact) {
    let currentGoal: SessionGoalState = session.goalState && session.goalState.status !== "achieved"
      ? {
          ...session.goalState,
          maxIterations: 0,
          status: "active",
          updatedAt: Date.now(),
        }
      : {
          id: `goal_${randomUUID().slice(0, 8)}`,
          objective: deriveAutoTitle(lastUserContent),
          status: "active",
          criteria: [],
          currentIteration: 1,
          maxIterations: 0,
          updatedAt: Date.now(),
        };
    ctx.db.updateSessionGoalState(sessionId, currentGoal, ctx.runningSessionIds());
    ctx.emit({
      type: "goal.updated",
      sessionId,
      goalState: currentGoal,
      workflowMode: "goal",
    });

    const goalTools: ToolSchemaDef[] = [
      ...WORKSPACE_TOOL_DEFS,
      ...extraAllTools,
      MEMORY_MANAGE_TOOL_DEF,
      UPDATE_STEPS_TOOL_DEF,
      UPDATE_GOAL_STATE_TOOL_DEF,
      ASK_USER_QUESTION_TOOL_DEF,
      PUBLISH_ARTIFACT_TOOL_DEF,
    ];
    const goalUseConn = session.dualModelEnabled ? ctx.executorConnection : connection;
    const goalUseKey = session.dualModelEnabled ? ctx.executorApiKey : apiKey;
    const goalUseModel = session.dualModelEnabled ? session.executorModelId : modelId;
    const goalUseEffort = session.dualModelEnabled ? session.executorReasoningEffort : reasoningEffort;
    const goalUseLocal = session.dualModelEnabled ? ctx.executorLocalPolicy : localPolicy;
    const goalLoopGuard = new ToolLoopGuard();
    const stepsSoFar = assistantMessage.agentSteps ?? [];
    let goalHistory = [...frozenHistory];
    const goalSegments: LinearContinuationSegment[] = stepsSoFar.map((s) => ({ kind: "agent_step", step: s }));
    let goalCompactions = 0;
    let consecutiveZeroToolIters = 0;

    for (let iter = currentGoal.currentIteration; ; iter++) {
      if (controller.signal.aborted) {
        throw new DOMException("Aborted", "AbortError");
      }
      const goalRoundTag =
        currentGoal.maxIterations > 0 && Number.isFinite(currentGoal.maxIterations)
          ? `第 ${iter}/${currentGoal.maxIterations} 轮`
          : `第 ${iter} 轮`;
      const goalPrompt = [
        extraSystemPrompt,
        `[目标模式 /goal - ${goalRoundTag}]\n总目标：${currentGoal.objective}\n- 请先通过 update_goal_state 建立清晰可验证的标准清单；\n- 每完成关键实现与核验后更新 criteria 状态与依据；\n- 全部验收标准均已实测通过时，务必调用 update_goal_state 将 status 设为 "achieved" 后再做最终答复。`,
      ]
        .filter(Boolean)
        .join("\n\n");

      let iterHadTools = false;
      for (let stepIdx = 0; ; stepIdx++) {
        if (controller.signal.aborted) {
          throw new DOMException("Aborted", "AbortError");
        }
        const stepMessages = buildLinearContinuationMessages(goalHistory, assistantMessage, goalSegments);

        if (
          stepsSoFar.length > 0 &&
          assistantMessage.content.trim() &&
          !assistantMessage.content.endsWith("\n\n")
        ) {
          assistantMessage.content += "\n\n";
          ctx.emit({ type: "text.delta", sessionId, messageId: assistantMessage.id, delta: "\n\n" });
        }

        const { stepReasoning, stepText, incomingToolCalls, stepUsage, finishReason } = await streamOneStep({
          phase: session.dualModelEnabled ? "execute" : "single",
          stepConnection: goalUseConn,
          stepApiKey: goalUseKey,
          stepModelId: goalUseModel,
          stepEffort: goalUseEffort,
          stepLocalPolicy: goalUseLocal,
          stepMessages,
          stepTools: goalTools,
          stepSystemPrompt: goalPrompt,
        });

        if (incomingToolCalls.length === 0) {
          if (
            finishReason === "length" &&
            ctx.compactInFlightIfNeeded
          ) {
            const cRes = await ctx.compactInFlightIfNeeded({
              workingHistory: goalHistory,
              continuationSegments: goalSegments,
              stepUsage,
              finishReason,
              compactionsUsed: goalCompactions,
              stepConnection: goalUseConn,
              stepApiKey: goalUseKey,
              stepModelId: goalUseModel,
            });
            if (cRes.compacted) {
              goalHistory = cRes.nextHistory;
              goalSegments.splice(0, goalSegments.length, ...cRes.nextSegments, {
                kind: "nudge_exchange",
                assistantText: stepText,
                userNudge: "上下文已自动压缩释放空间，请紧接上一步继续完成目标核验与最终答复。",
              });
              goalCompactions += 1;
              maybeFlush(true);
              continue;
            }
          }
          const closingGoalStep: AgentStepRecord = {
            stepIndex: stepsSoFar.length,
            ...(stepReasoning ? { reasoning: stepReasoning } : {}),
            content: stepText,
            toolCalls: [],
          };
          stepsSoFar.push(closingGoalStep);
          goalSegments.push({ kind: "agent_step", step: closingGoalStep });
          assistantMessage.agentSteps = stepsSoFar;
          break;
        }

        iterHadTools = true;
        const stepToolResults = await runIncomingToolBatch(
          incomingToolCalls,
          controller.signal,
          () => assistantMessage.taskSteps,
          (call) =>
            executeRegisteredToolCall(ctx.toolHost, {
              sessionId,
              assistantMessage,
              workspaceRoot: agentCwd,
              hasBoundWorkspace,
              boundWorkspaceRoot,
              projectId: session.projectId,
              workflowMode: "goal",
              crossSessionDepth: ctx.crossSessionDepth,
              collector,
              call,
              controller,
              maybeFlush,
              currentGoal,
              onGoalChange: (next) => {
                currentGoal = next;
              },
            }),
          {
            isParallelSafe: (c) => isReadOnlyToolCallSafe(c.name, c.argsJson),
            loopGuard: goalLoopGuard,
          },
        );
        const nextGoalStep: AgentStepRecord = {
          stepIndex: stepsSoFar.length,
          ...(stepReasoning ? { reasoning: stepReasoning } : {}),
          content: stepText,
          toolCalls: stepToolResults,
        };
        stepsSoFar.push(nextGoalStep);
        goalSegments.push({ kind: "agent_step", step: nextGoalStep });
        compactContinuationSegmentsBatch(goalSegments);
        if (ctx.compactInFlightIfNeeded) {
          const cRes = await ctx.compactInFlightIfNeeded({
            workingHistory: goalHistory,
            continuationSegments: goalSegments,
            stepUsage,
            finishReason,
            compactionsUsed: goalCompactions,
            stepConnection: goalUseConn,
            stepApiKey: goalUseKey,
            stepModelId: goalUseModel,
          });
          if (cRes.compacted) {
            goalHistory = cRes.nextHistory;
            goalSegments.splice(0, goalSegments.length, ...cRes.nextSegments);
            goalCompactions += 1;
          }
        }
        assistantMessage.agentSteps = stepsSoFar;
        ctx.emit({
          type: "trace.updated",
          sessionId,
          messageId: assistantMessage.id,
          agentSteps: [...stepsSoFar],
        });
        maybeFlush(true);
      }

      if (
        currentGoal.status === "achieved" ||
        currentGoal.status === "failed" ||
        currentGoal.status === "paused"
      ) {
        break;
      }
      consecutiveZeroToolIters = iterHadTools ? 0 : consecutiveZeroToolIters + 1;
      if (consecutiveZeroToolIters >= 3) {
        break;
      }
      currentGoal = {
        ...currentGoal,
        status: "verifying",
        currentIteration: iter + 1,
        updatedAt: Date.now(),
      };
      ctx.db.updateSessionGoalState(sessionId, currentGoal, ctx.runningSessionIds());
      ctx.emit({
        type: "goal.updated",
        sessionId,
        goalState: currentGoal,
        workflowMode: "goal",
      });
      const verifyNoteStep: AgentStepRecord = {
        stepIndex: stepsSoFar.length,
        content: `自动续核验：当前目标尚未标记 achieved，进入第 ${iter + 1} 轮复核与推进。`,
        toolCalls: [],
      };
      stepsSoFar.push(verifyNoteStep);
      goalSegments.push({ kind: "agent_step", step: verifyNoteStep });
      assistantMessage.agentSteps = stepsSoFar;
    }

    if (currentGoal.status === "achieved") {
      resetSessionWorkflowToDefault();
    }
  } else if (!session.dualModelEnabled || approvedPlanArtifact) {
    // 保持同一会话多轮间的工具清单结构恒定，既便于自适应调用 update_steps、通用执行与长期记忆管理，也守护本地/云端 KV 前缀缓存
    const baseTools = buildDefaultTurnTools(extraAllTools);
    const stepSystem = [
      extraSystemPrompt,
      approvedPlanArtifact
        ? `[按已批准方案执行]\n规划阶段已经结束，旧的只读限制和工具可用性描述已失效。当前可用 run_command、write_file、edit_file。委派执行任务时默认继承当前权限。以本轮真实权限审批为准。禁止用桌面操控终端代替内置命令；成功后直接复验，不重复操作。以下方案仅用于确定目标和范围：\n\n<approved_plan>\n${approvedPlanArtifact.content}\n</approved_plan>`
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
        ctx.emit({
          type: "steps.updated",
          sessionId,
          messageId: assistantMessage.id,
          steps: initialSteps,
        });
        maybeFlush(true);
      }
    }

    await runLinearReActLoop(ctx, {
      phase: approvedPlanArtifact ? "execute" : "single",
      tools: baseTools,
      systemPrompt: stepSystem,
      enableStepNudge: true,
    });
  }
  return completedPlanArtifact;
}
