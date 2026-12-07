import { safeJsonParseObj } from "../../shared/path-utils";
import type {
  AgentStepRecord,
  PlanHandoffRecord,
} from "../../shared/protocol";
import { MEMORY_MANAGE_TOOL_DEF } from "../memory-store";
import type { ToolSchemaDef } from "../providers/types";
import { executeRegisteredToolCall } from "../tools/tool-registry";
import { isReadOnlyToolCallSafe } from "../tools/tool-policy";
import {
  ASK_USER_QUESTION_TOOL_DEF,
  ENTER_PLAN_MODE_TOOL_DEF,
  EXIT_PLAN_MODE_TOOL_DEF,
  PUBLISH_ARTIFACT_TOOL_DEF,
  READ_ONLY_WORKSPACE_TOOL_DEFS,
  UPDATE_STEPS_TOOL_DEF,
  WORKSPACE_TOOL_DEFS,
} from "../workspace-tools";
import { compactContinuationSegmentsBatch } from "./context-compactor";
import { ToolLoopGuard } from "./loop-guard";
import {
  resolveModelLabel,
  type TurnModeRuntimeContext,
} from "./runtime-helpers";
import {
  buildIncompleteStepsNudgePrompt,
  buildLinearContinuationMessages,
  EMPTY_AFTER_REASONING_NUDGE_PROMPT,
  extractInitialStepsFromPlanText,
  MID_ACTION_TRANSITION_NUDGE_PROMPT,
  runIncomingToolBatch,
  shouldNudgeEmptyAfterReasoning,
  shouldNudgeIncompleteSteps,
  shouldNudgeMidActionTransition,
  TRUNCATED_TOOL_CALL_NUDGE_PROMPT,
  type LinearContinuationSegment,
} from "./step-checklist";

export async function executeDualModelTurn(ctx: TurnModeRuntimeContext): Promise<void> {
  const {
    sessionId,
    session,
    assistantMessage,
    agentCwd,
    hasBoundWorkspace,
    boundWorkspaceRoot,
    extraSystemPrompt,
    extraReadOnlyTools,
    extraAllTools,
    frozenHistory,
    controller,
    collector,
    maybeFlush,
    streamOneStep,
    plannerConnection,
    plannerApiKey,
    plannerLocalPolicy,
    executorConnection,
    executorApiKey,
    executorLocalPolicy,
  } = ctx;

  // Antigravity 式内嵌「规划 + 执行」双模型协同引擎（支持按需退回重审，单阶段均无固定步数上限）
  const plannerModelId = session.plannerModelId;
  const plannerEffort = session.plannerReasoningEffort;
  const executorModelId = session.executorModelId;
  const executorEffort = session.executorReasoningEffort;
  const plannerLabel = resolveModelLabel(plannerConnection, plannerModelId);
  const executorLabel = resolveModelLabel(executorConnection, executorModelId);

  const handoffs: PlanHandoffRecord[] = assistantMessage.planHandoffs ?? [];
  assistantMessage.planHandoffs = handoffs;
  let replanCount = 0;
  let pendingReplanReason: string | undefined;

  for (let outerIdx = 0; outerIdx < 7; outerIdx++) {
    if (controller.signal.aborted) {
      throw new DOMException("Aborted", "AbortError");
    }

    const handoff: PlanHandoffRecord = {
      index: handoffs.length,
      plannerConnectionId: plannerConnection.id,
      plannerModelId,
      plannerModelLabel: plannerLabel,
      plannerEffort,
      executorConnectionId: executorConnection.id,
      executorModelId,
      executorModelLabel: executorLabel,
      executorEffort,
      plan: "",
      ...(pendingReplanReason ? { replanReason: pendingReplanReason } : {}),
      status: "planning",
      startedAt: Date.now(),
    };
    handoffs.push(handoff);
    ctx.emit({
      type: "plan.started",
      sessionId,
      messageId: assistantMessage.id,
      handoff: { ...handoff },
    });
    maybeFlush(true);

    const basePlanNotice =
      outerIdx === 0
        ? `[协同模式：规划阶段]\n当前由「规划模型（${plannerLabel}）」负责制定方案，稍后将交由「执行模型（${executorLabel}）」落地执行并生成完整回答。如需查探文件或网页现状，可使用只读工具（list_files / search_text / read_file / web_search / web_fetch）。\n- 仅当问题是纯寒暄或一句简短常识可直接回复时，才无需调用 exit_plan_mode 而直接回答；\n- 凡涉及数学求解推导、文档/代码修改或复杂桌面分析，请整理分步方案后调用 exit_plan_mode({ plan }) 正式移交执行模型，不要在此阶段代写终稿。`
        : `[协同模式：重审再规划]\n执行模型基于现场情况退回方案，原因：\n${pendingReplanReason}\n\n请修订方案后再次调用 exit_plan_mode({ plan }) 移交执行。`;

    const planTools: ToolSchemaDef[] = [
      ...READ_ONLY_WORKSPACE_TOOL_DEFS,
      ...extraReadOnlyTools,
      MEMORY_MANAGE_TOOL_DEF,
      UPDATE_STEPS_TOOL_DEF,
      ASK_USER_QUESTION_TOOL_DEF,
      PUBLISH_ARTIFACT_TOOL_DEF,
      EXIT_PLAN_MODE_TOOL_DEF,
    ];
    const planStepsSoFar: AgentStepRecord[] = [];
    let planHistory = [...frozenHistory];
    const planSegments: LinearContinuationSegment[] = [];
    let planCompactions = 0;
    let planTransferred = false;

    for (let pStep = 0; ; pStep++) {
      if (controller.signal.aborted) {
        throw new DOMException("Aborted", "AbortError");
      }
      const stepMessages = buildLinearContinuationMessages(
        planHistory,
        assistantMessage,
        planSegments,
      );

      const stepSystemPrompt = [extraSystemPrompt, basePlanNotice].filter(Boolean).join("\n\n");
      const { stepReasoning, stepText, incomingToolCalls, stepUsage, finishReason } = await streamOneStep({
        phase: "plan",
        stepConnection: plannerConnection,
        stepApiKey: plannerApiKey,
        stepModelId: plannerModelId,
        stepEffort: plannerEffort,
        stepLocalPolicy: plannerLocalPolicy,
        stepMessages,
        stepTools: planTools,
        stepSystemPrompt,
      });

      const exitCall = incomingToolCalls.find((c) => c.name === "exit_plan_mode");
      const otherPlanCalls = incomingToolCalls.filter((c) => c.name !== "exit_plan_mode");

      if (otherPlanCalls.length === 0 && !exitCall && finishReason === "length" && ctx.compactInFlightIfNeeded) {
        const cRes = await ctx.compactInFlightIfNeeded({
          workingHistory: planHistory,
          continuationSegments: planSegments,
          stepUsage,
          finishReason,
          compactionsUsed: planCompactions,
          stepConnection: plannerConnection,
          stepApiKey: plannerApiKey,
          stepModelId: plannerModelId,
        });
        if (cRes.compacted) {
          planHistory = cRes.nextHistory;
          planSegments.splice(0, planSegments.length, ...cRes.nextSegments, {
            kind: "nudge_exchange",
            assistantText: stepText,
            userNudge: "上下文已自动压缩释放空间，请继续完成只读勘察或调用 exit_plan_mode 移交执行。",
          });
          planCompactions += 1;
          maybeFlush(true);
          continue;
        }
      }

      if (otherPlanCalls.length > 0) {
        const stepToolResults: AgentStepRecord["toolCalls"] = [];
        for (const call of otherPlanCalls) {
          stepToolResults.push(
            await executeRegisteredToolCall(ctx.toolHost, {
              sessionId,
              assistantMessage,
              workspaceRoot: agentCwd,
              hasBoundWorkspace,
              boundWorkspaceRoot,
              projectId: session.projectId,
              readOnlyWorkspace: true,
              workflowMode: "default",
              crossSessionDepth: ctx.crossSessionDepth,
              collector,
              call,
              controller,
              maybeFlush,
            }),
          );
        }
        if (exitCall) {
          stepToolResults.push({
            id: exitCall.id,
            name: "exit_plan_mode",
            argsJson: exitCall.argsJson,
            output: "已移交执行模型",
          });
        }
        const nextPlanStep: AgentStepRecord = {
          stepIndex: pStep,
          ...(stepReasoning ? { reasoning: stepReasoning } : {}),
          content: stepText,
          toolCalls: stepToolResults,
        };
        planStepsSoFar.push(nextPlanStep);
        planSegments.push({ kind: "agent_step", step: nextPlanStep });
        compactContinuationSegmentsBatch(planSegments);
        if (ctx.compactInFlightIfNeeded && !exitCall) {
          const cRes = await ctx.compactInFlightIfNeeded({
            workingHistory: planHistory,
            continuationSegments: planSegments,
            stepUsage,
            finishReason,
            compactionsUsed: planCompactions,
            stepConnection: plannerConnection,
            stepApiKey: plannerApiKey,
            stepModelId: plannerModelId,
          });
          if (cRes.compacted) {
            planHistory = cRes.nextHistory;
            planSegments.splice(0, planSegments.length, ...cRes.nextSegments);
            planCompactions += 1;
          }
        }
      }

      if (exitCall) {
        const parsed = safeJsonParseObj(exitCall.argsJson);
        const planText =
          String(parsed.plan ?? "").trim() || stepText.trim() || "按用户目标分步完成并核验。";
        handoff.plan = planText;
        handoff.status = "handed_off";
        handoff.handedOffAt = Date.now();
        const hadProse = assistantMessage.content.length > 0;
        assistantMessage.content = "";
        ctx.emit({
          type: "plan.handoff",
          sessionId,
          messageId: assistantMessage.id,
          handoff: { ...handoff },
          resetContent: hadProse,
        });
        maybeFlush(true);
        planTransferred = true;
        break;
      }

      if (otherPlanCalls.length === 0) {
        // 规划模型选择直接解答（如简单寒暄），无需二次调度执行模型
        handoff.plan = "简单提问，已由规划模型直接完成回答";
        handoff.status = "completed";
        handoff.completedAt = Date.now();
        ctx.emit({
          type: "plan.completed",
          sessionId,
          messageId: assistantMessage.id,
          handoffIndex: handoff.index,
          completedAt: handoff.completedAt,
        });
        maybeFlush(true);
        break;
      }
    }

    if (!planTransferred) {
      break;
    }

    // 进入阶段二：执行模型按方案落实执行
    const execBaseTools: ToolSchemaDef[] = [
      ...WORKSPACE_TOOL_DEFS,
      ...extraAllTools,
      MEMORY_MANAGE_TOOL_DEF,
      UPDATE_STEPS_TOOL_DEF,
      ASK_USER_QUESTION_TOOL_DEF,
      PUBLISH_ARTIFACT_TOOL_DEF,
      ...(replanCount < 6 ? [ENTER_PLAN_MODE_TOOL_DEF] : []),
    ];
    const execPrompt = [
      extraSystemPrompt,
      `[协同模式：执行阶段]\n当前由「执行模型（${executorLabel}）」按下方规划方案向用户呈现最终完整解答或执行工作区与桌面操作核验。${replanCount < 6 ? "仅在原方案前提完全失效无法继续时，方可调用 enter_plan_mode({ reason }) 退回规划模型重审。" : ""}\n\n<execution_plan>\n${handoff.plan}\n</execution_plan>`,
    ]
      .filter(Boolean)
      .join("\n\n");

    if (!assistantMessage.taskSteps || assistantMessage.taskSteps.length === 0) {
      const initialSteps = extractInitialStepsFromPlanText(handoff.plan);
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

    const execStepsSoFar: AgentStepRecord[] = [];
    let execHistory = [...frozenHistory];
    const execContinuationSegments: LinearContinuationSegment[] = [];
    const execLoopGuard = new ToolLoopGuard();
    let execIncompleteNudges = 0;
    let execTransitionNudges = 0;
    let execCompactions = 0;
    let requestedReplan = false;

    for (let eStep = 0; ; eStep++) {
      if (controller.signal.aborted) {
        throw new DOMException("Aborted", "AbortError");
      }
      const stepTools = execBaseTools.length > 0 ? execBaseTools : undefined;
      const stepMessages = buildLinearContinuationMessages(
        execHistory,
        assistantMessage,
        execContinuationSegments,
      );

      if (
        execContinuationSegments.length > 0 &&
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
        phase: "execute",
        stepConnection: executorConnection,
        stepApiKey: executorApiKey,
        stepModelId: executorModelId,
        stepEffort: executorEffort,
        stepLocalPolicy: executorLocalPolicy,
        stepMessages,
        stepTools,
        stepSystemPrompt: execPrompt,
      });

      const replanCall =
        replanCount < 6 ? incomingToolCalls.find((c) => c.name === "enter_plan_mode") : undefined;
      if (replanCall) {
        const parsed = safeJsonParseObj(replanCall.argsJson);
        pendingReplanReason =
          String(parsed.reason ?? "").trim() || "现场状况与原方案前提不符，需要重审方案。";
        replanCount += 1;
        handoff.status = "completed";
        handoff.completedAt = Date.now();
        ctx.emit({
          type: "plan.completed",
          sessionId,
          messageId: assistantMessage.id,
          handoffIndex: handoff.index,
          completedAt: handoff.completedAt,
        });
        requestedReplan = true;
        break;
      }

      if (incomingToolCalls.length === 0) {
        if (
          finishReason === "length" &&
          ctx.compactInFlightIfNeeded
        ) {
          const cRes = await ctx.compactInFlightIfNeeded({
            workingHistory: execHistory,
            continuationSegments: execContinuationSegments,
            stepUsage,
            finishReason,
            compactionsUsed: execCompactions,
            stepConnection: executorConnection,
            stepApiKey: executorApiKey,
            stepModelId: executorModelId,
          });
          if (cRes.compacted) {
            execHistory = cRes.nextHistory;
            execContinuationSegments.splice(0, execContinuationSegments.length, ...cRes.nextSegments, {
              kind: "nudge_exchange",
              assistantText: stepText,
              userNudge: "上下文已自动压缩释放空间，请紧接上一步继续完成执行与最终答复。",
            });
            execCompactions += 1;
            maybeFlush(true);
            continue;
          }
        }
        if (finishReason === "truncated_tool_call" && execTransitionNudges < 3) {
          execTransitionNudges += 1;
          execContinuationSegments.push({
            kind: "nudge_exchange",
            assistantText: stepText,
            userNudge: TRUNCATED_TOOL_CALL_NUDGE_PROMPT,
          });
          maybeFlush(true);
          continue;
        }
        const hasRemainingPending = shouldNudgeIncompleteSteps({
          isForcedSummary: false,
          stepsSoFar: execStepsSoFar,
          nudgesUsed: execIncompleteNudges,
          taskSteps: assistantMessage.taskSteps,
          hasPendingInteraction:
            ctx.pendingApprovals.has(sessionId) || ctx.pendingQuestions.has(sessionId),
          forceCheckSteps: Boolean(ctx.inheritedPendingSteps),
          stepText,
        });
        if (hasRemainingPending && assistantMessage.taskSteps) {
          execIncompleteNudges += 1;
          execContinuationSegments.push({
            kind: "nudge_exchange",
            assistantText: stepText,
            userNudge: buildIncompleteStepsNudgePrompt(assistantMessage.taskSteps),
          });
          maybeFlush(true);
          continue;
        }
        if (
          shouldNudgeMidActionTransition({
            isForcedSummary: false,
            stepsSoFar: execStepsSoFar,
            nudgesUsed: execTransitionNudges,
            stepText,
            hasPendingInteraction:
              ctx.pendingApprovals.has(sessionId) || ctx.pendingQuestions.has(sessionId),
          })
        ) {
          execTransitionNudges += 1;
          execContinuationSegments.push({
            kind: "nudge_exchange",
            assistantText: stepText,
            userNudge: MID_ACTION_TRANSITION_NUDGE_PROMPT,
          });
          maybeFlush(true);
          continue;
        }
        if (
          shouldNudgeEmptyAfterReasoning({
            isForcedSummary: false,
            nudgesUsed: execTransitionNudges,
            stepText,
            stepReasoning,
            hasPendingInteraction:
              ctx.pendingApprovals.has(sessionId) || ctx.pendingQuestions.has(sessionId),
          })
        ) {
          execTransitionNudges += 1;
          execContinuationSegments.push({
            kind: "nudge_exchange",
            assistantText: stepText,
            userNudge: EMPTY_AFTER_REASONING_NUDGE_PROMPT,
          });
          maybeFlush(true);
          continue;
        }
        if (execStepsSoFar.length > 0) {
          execStepsSoFar.push({
            stepIndex: eStep,
            ...(stepReasoning ? { reasoning: stepReasoning } : {}),
            content: stepText,
            toolCalls: [],
          });
          assistantMessage.agentSteps = execStepsSoFar;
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
          loopGuard: execLoopGuard,
        },
      );

      const nextExecStep: AgentStepRecord = {
        stepIndex: eStep,
        ...(stepReasoning ? { reasoning: stepReasoning } : {}),
        content: stepText,
        toolCalls: stepToolResults,
      };
      execStepsSoFar.push(nextExecStep);
      execIncompleteNudges = 0;
      execTransitionNudges = 0;
      execContinuationSegments.push({ kind: "agent_step", step: nextExecStep });
      compactContinuationSegmentsBatch(execContinuationSegments);
      if (ctx.compactInFlightIfNeeded) {
        const cRes = await ctx.compactInFlightIfNeeded({
          workingHistory: execHistory,
          continuationSegments: execContinuationSegments,
          stepUsage,
          finishReason,
          compactionsUsed: execCompactions,
          stepConnection: executorConnection,
          stepApiKey: executorApiKey,
          stepModelId: executorModelId,
        });
        if (cRes.compacted) {
          execHistory = cRes.nextHistory;
          execContinuationSegments.splice(0, execContinuationSegments.length, ...cRes.nextSegments);
          execCompactions += 1;
        }
      }
      assistantMessage.agentSteps = execStepsSoFar;
      ctx.emit({
        type: "trace.updated",
        sessionId,
        messageId: assistantMessage.id,
        agentSteps: [...execStepsSoFar],
      });
      maybeFlush(true);
    }

    if (requestedReplan) {
      assistantMessage.content = "";
      ctx.emit({
        type: "plan.handoff",
        sessionId,
        messageId: assistantMessage.id,
        handoff: { ...handoff },
        resetContent: true,
      });
      continue;
    }

    handoff.status = "completed";
    handoff.completedAt = Date.now();
    ctx.emit({
      type: "plan.completed",
      sessionId,
      messageId: assistantMessage.id,
      handoffIndex: handoff.index,
      completedAt: handoff.completedAt,
    });
    maybeFlush(true);
    break;
  }
}
