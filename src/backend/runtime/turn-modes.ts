import { randomUUID } from "node:crypto";
import { safeJsonParseObj } from "../../shared/path-utils";
import type {
  AgentStepRecord,
  ChatMessage,
  SessionGoalState,
  WorkbenchArtifact,
} from "../../shared/protocol";
import { MEMORY_MANAGE_TOOL_DEF } from "../memory-store";
import type { ToolSchemaDef } from "../providers/types";
import { executeRegisteredToolCall } from "../tools/tool-registry";
import {
  ASK_USER_QUESTION_TOOL_DEF,
  EXIT_PLAN_MODE_TOOL_DEF,
  PUBLISH_ARTIFACT_TOOL_DEF,
  READ_ONLY_WORKSPACE_TOOL_DEFS,
  UPDATE_GOAL_STATE_TOOL_DEF,
  UPDATE_STEPS_TOOL_DEF,
  WORKSPACE_TOOL_DEFS,
} from "../workspace-tools";
import {
  deriveAutoTitle,
  MAX_AGENT_STEPS,
  MAX_GOAL_ITERATIONS,
  type TurnModeRuntimeContext,
} from "./runtime-helpers";
import {
  buildChecklistProgressNote,
  buildIncompleteStepsNudgePrompt,
  buildLinearContinuationMessages,
  extractInitialStepsFromPlanText,
  type LinearContinuationSegment,
} from "./step-checklist";

export async function executeWorkflowOrSingleTurn(
  ctx: TurnModeRuntimeContext,
): Promise<WorkbenchArtifact | undefined> {
  const {
    db,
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
      `[规划模式 /plan]\n当前处于只读调研与方案制定阶段，严禁修改文件或执行写入命令。请按需使用 list_files / search_text / read_file / web_search 只读查探现场；如有关键需求或设计取舍需对齐，可调用 ask_user_question 向用户展示单选/多选问询卡；最后请调用 publish_artifact（kind: "plan", awaitApproval: true）产出清晰可执行的分步方案，供用户在右侧「计划」面板确认后再执行。`,
    ]
      .filter(Boolean)
      .join("\n\n");

    let publishedPlan: WorkbenchArtifact | null = null;
    let exitPlanText = "";
    let lastPlanText = "";
    const stepsSoFar = assistantMessage.agentSteps ?? [];

    for (let stepIdx = 0; stepIdx <= MAX_AGENT_STEPS; stepIdx++) {
      if (controller.signal.aborted) {
        throw new DOMException("Aborted", "AbortError");
      }
      const isForcedEnd = stepIdx === MAX_AGENT_STEPS;
      const stepMessages: ChatMessage[] =
        stepsSoFar.length > 0
          ? [
              ...frozenHistory,
              { ...assistantMessage, content: "", reasoningRaw: "", agentSteps: stepsSoFar },
            ]
          : frozenHistory;

      const { stepReasoning, stepText, incomingToolCalls } = await streamOneStep({
        phase: session.dualModelEnabled ? "plan" : "single",
        stepConnection: useConn,
        stepApiKey: useKey,
        stepModelId: useModel,
        stepEffort: useEffort,
        stepLocalPolicy: useLocal,
        stepMessages,
        stepTools: isForcedEnd ? undefined : planTools,
        stepSystemPrompt: planPrompt,
      });
      if (stepText.trim()) lastPlanText = stepText;

      const exitCall = incomingToolCalls.find((c) => c.name === "exit_plan_mode");
      const nonExitCalls = incomingToolCalls.filter((c) => c.name !== "exit_plan_mode");

      if (nonExitCalls.length === 0 && !exitCall) {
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

      stepsSoFar.push({
        stepIndex: stepIdx,
        ...(stepReasoning ? { reasoning: stepReasoning } : {}),
        content: stepText,
        toolCalls: stepToolResults,
      });
      assistantMessage.agentSteps = stepsSoFar;
      maybeFlush(true);

      if (exitCall || publishedPlan) {
        break;
      }
    }

    if (!publishedPlan) {
      const fallbackPlanBody = (exitPlanText || lastPlanText || assistantMessage.content).trim();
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
    for (let stepIdx = 0; stepIdx <= MAX_AGENT_STEPS; stepIdx++) {
      if (controller.signal.aborted) {
        throw new DOMException("Aborted", "AbortError");
      }
      const isForcedEnd = stepIdx === MAX_AGENT_STEPS;
      const stepMessages: ChatMessage[] =
        stepsSoFar.length > 0
          ? [
              ...frozenHistory,
              { ...assistantMessage, content: "", reasoningRaw: "", agentSteps: stepsSoFar },
            ]
          : frozenHistory;

      if (stepsSoFar.length > 0 && assistantMessage.content.trim()) {
        assistantMessage.content += "\n\n";
        ctx.emit({ type: "text.delta", sessionId, messageId: assistantMessage.id, delta: "\n\n" });
      }

      const { stepReasoning, stepText, incomingToolCalls } = await streamOneStep({
        phase: session.dualModelEnabled ? "plan" : "single",
        stepConnection: useConn,
        stepApiKey: useKey,
        stepModelId: useModel,
        stepEffort: useEffort,
        stepLocalPolicy: useLocal,
        stepMessages,
        stepTools: isForcedEnd ? undefined : grillTools,
        stepSystemPrompt: grillPrompt,
      });

      if (incomingToolCalls.length === 0) {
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
            collector,
            call,
            controller,
            maybeFlush,
          }),
        );
      }
      stepsSoFar.push({
        stepIndex: stepIdx,
        ...(stepReasoning ? { reasoning: stepReasoning } : {}),
        content: stepText,
        toolCalls: stepToolResults,
      });
      assistantMessage.agentSteps = stepsSoFar;
      maybeFlush(true);
    }
    resetSessionWorkflowToDefault();
  } else if (workflowMode === "goal" && !approvedPlanArtifact) {
    let currentGoal: SessionGoalState = session.goalState && session.goalState.status !== "achieved"
      ? {
          ...session.goalState,
          status: "active",
          updatedAt: Date.now(),
        }
      : {
          id: `goal_${randomUUID().slice(0, 8)}`,
          objective: deriveAutoTitle(lastUserContent),
          status: "active",
          criteria: [],
          currentIteration: 1,
          maxIterations: MAX_GOAL_ITERATIONS,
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
    const stepsSoFar = assistantMessage.agentSteps ?? [];

    for (let iter = currentGoal.currentIteration; iter <= currentGoal.maxIterations; iter++) {
      if (controller.signal.aborted) {
        throw new DOMException("Aborted", "AbortError");
      }
      const goalPrompt = [
        extraSystemPrompt,
        `[目标模式 /goal - 第 ${iter}/${currentGoal.maxIterations} 轮]\n总目标：${currentGoal.objective}\n- 请先通过 update_goal_state 建立清晰可验证的标准清单；\n- 每完成关键实现与核验后更新 criteria 状态与依据；\n- 全部验收标准均已实测通过时，务必调用 update_goal_state 将 status 设为 "achieved" 后再做最终答复。`,
      ]
        .filter(Boolean)
        .join("\n\n");

      for (let stepIdx = 0; stepIdx <= MAX_AGENT_STEPS; stepIdx++) {
        if (controller.signal.aborted) {
          throw new DOMException("Aborted", "AbortError");
        }
        const isForcedEnd = stepIdx === MAX_AGENT_STEPS;
        const stepMessages: ChatMessage[] =
          stepsSoFar.length > 0
            ? [
                ...frozenHistory,
                { ...assistantMessage, content: "", reasoningRaw: "", agentSteps: stepsSoFar },
              ]
            : frozenHistory;

        if (stepsSoFar.length > 0 && assistantMessage.content.trim()) {
          assistantMessage.content += "\n\n";
          ctx.emit({ type: "text.delta", sessionId, messageId: assistantMessage.id, delta: "\n\n" });
        }

        const { stepReasoning, stepText, incomingToolCalls } = await streamOneStep({
          phase: "single",
          stepConnection: connection,
          stepApiKey: apiKey,
          stepModelId: modelId,
          stepEffort: reasoningEffort,
          stepLocalPolicy: localPolicy,
          stepMessages,
          stepTools: isForcedEnd ? undefined : goalTools,
          stepSystemPrompt: goalPrompt,
        });

        if (incomingToolCalls.length === 0) {
          if (stepsSoFar.length > 0 || iter < currentGoal.maxIterations) {
            stepsSoFar.push({
              stepIndex: stepsSoFar.length,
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
              workflowMode: "goal",
              collector,
              call,
              controller,
              maybeFlush,
              currentGoal,
              onGoalChange: (next) => {
                currentGoal = next;
              },
            }),
          );
        }
        stepsSoFar.push({
          stepIndex: stepsSoFar.length,
          ...(stepReasoning ? { reasoning: stepReasoning } : {}),
          content: stepText,
          toolCalls: stepToolResults,
        });
        assistantMessage.agentSteps = stepsSoFar;
        maybeFlush(true);
      }

      if (
        currentGoal.status === "achieved" ||
        currentGoal.status === "failed" ||
        currentGoal.status === "paused"
      ) {
        break;
      }
      if (iter < currentGoal.maxIterations) {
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
        stepsSoFar.push({
          stepIndex: stepsSoFar.length,
          content: `自动续核验：当前目标尚未标记 achieved，进入第 ${iter + 1} 轮复核与推进。`,
          toolCalls: [],
        });
        assistantMessage.agentSteps = stepsSoFar;
      }
    }

    if (currentGoal.status === "achieved") {
      resetSessionWorkflowToDefault();
    }
  } else if (!session.dualModelEnabled || approvedPlanArtifact) {
    // 保持同一会话多轮间的工具清单结构恒定，既便于自适应调用 update_steps、通用执行与长期记忆管理，也守护本地/云端 KV 前缀缓存
    const baseTools: ToolSchemaDef[] = [
      ...WORKSPACE_TOOL_DEFS,
      ...extraAllTools,
      MEMORY_MANAGE_TOOL_DEF,
      UPDATE_STEPS_TOOL_DEF,
      ASK_USER_QUESTION_TOOL_DEF,
      PUBLISH_ARTIFACT_TOOL_DEF,
    ];
    const stepSystem = [
      extraSystemPrompt,
      approvedPlanArtifact
        ? `[按已批准方案执行]\n请严格按照下方用户已批准的执行方案落实操作、核验结果并作总结：\n\n<approved_plan>\n${approvedPlanArtifact.content}\n</approved_plan>`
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

    const continuationSegments: LinearContinuationSegment[] = [];
    let incompleteStepNudges = 0;

    for (let stepIdx = 0; stepIdx <= MAX_AGENT_STEPS; stepIdx++) {
      if (controller.signal.aborted) {
        throw new DOMException("Aborted", "AbortError");
      }

      const isForcedSummary = stepIdx === MAX_AGENT_STEPS;
      const stepTools = isForcedSummary ? undefined : baseTools;
      const stepsSoFar = assistantMessage.agentSteps ?? [];

      const stepMessages = buildLinearContinuationMessages(
        frozenHistory,
        assistantMessage,
        continuationSegments,
      );

      if (continuationSegments.length > 0 && assistantMessage.content.trim()) {
        assistantMessage.content += "\n\n";
        ctx.emit({
          type: "text.delta",
          sessionId,
          messageId: assistantMessage.id,
          delta: "\n\n",
        });
      }

      const { stepReasoning, stepText, incomingToolCalls } = await streamOneStep({
        phase: approvedPlanArtifact ? "execute" : "single",
        stepConnection: connection,
        stepApiKey: apiKey,
        stepModelId: modelId,
        stepEffort: reasoningEffort,
        stepLocalPolicy: localPolicy,
        stepMessages,
        stepTools,
        stepSystemPrompt: stepSystem,
      });

      if (incomingToolCalls.length === 0) {
        const explicitStepsUsed = stepsSoFar.some((st) =>
          st.toolCalls.some((tc) => tc.name === "update_steps"),
        );
        const hasRemainingPending =
          !isForcedSummary &&
          explicitStepsUsed &&
          incompleteStepNudges < 2 &&
          Boolean(assistantMessage.taskSteps?.some((s) => s.status === "pending")) &&
          !assistantMessage.taskSteps?.some((s) => s.status === "failed") &&
          !ctx.pendingApprovals.has(sessionId) &&
          !ctx.pendingQuestions.has(sessionId);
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
        const resItem = await executeRegisteredToolCall(ctx.toolHost, {
          sessionId,
          assistantMessage,
          workspaceRoot: agentCwd,
          hasBoundWorkspace,
          boundWorkspaceRoot,
          projectId: session.projectId,
          workflowMode: "default",
          collector,
          call,
          controller,
          maybeFlush,
        });
        if (call.name !== "update_steps" && assistantMessage.taskSteps?.length) {
          const progressNote = buildChecklistProgressNote(assistantMessage.taskSteps);
          if (progressNote) {
            resItem.output += progressNote;
          }
        }
        stepToolResults.push(resItem);
      }

      const nextAgentStep: AgentStepRecord = {
        stepIndex: stepIdx,
        ...(stepReasoning ? { reasoning: stepReasoning } : {}),
        content: stepText,
        toolCalls: stepToolResults,
      };
      stepsSoFar.push(nextAgentStep);
      continuationSegments.push({ kind: "agent_step", step: nextAgentStep });
      assistantMessage.agentSteps = stepsSoFar;
      maybeFlush(true);
    }
  }
  return completedPlanArtifact;
}
