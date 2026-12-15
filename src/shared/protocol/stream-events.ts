import type {
  ThemeMode,
  WorkflowMode,
  PendingUserQuestion,
  CompletedQuestionRecord,
  SessionGoalState,
  TaskStepItem,
  WorkbenchArtifact,
  AgentPhase,
  AgentStepRecord,
  PlanHandoffRecord,
  ApprovalDecision,
  ToolCallRecord,
  PendingToolApproval,
  WorkspaceCheckpoint,
  SubagentRunRecord,
  TurnPatternTrace,
  BackgroundJobItem,
  AutomationItem,
  AutomationRunItem,
  BlindVerificationRecord,
  QueuedMessage,
  TurnUsage,
  ChatMessage,
  SessionSummary,
} from "./domain-types";
import type { RpcMethod, VatraRpcMap } from "./rpc-contract";

export type ChatStreamEvent =
  | {
      type: "run.started";
      sessionId: string;
      runId: string;
      userMessage: ChatMessage | null;
      assistantMessage: ChatMessage;
      activeLeafId: string;
    }
  | {
      type: "session.renamed";
      sessionId: string;
      title: string;
    }
  | {
      type: "session.upserted";
      sessionId: string;
      session: SessionSummary;
    }
  | {
      type: "queue.updated";
      sessionId: string;
      queuedMessages: QueuedMessage[];
    }
  | {
      type: "thinking.segment.started";
      sessionId: string;
      messageId: string;
      segmentIndex: number;
      startedAt: number;
      phase?: AgentPhase;
      modelLabel?: string;
    }
  | {
      type: "thinking.delta";
      sessionId: string;
      messageId: string;
      segmentIndex: number;
      delta: string;
      elapsedMs: number;
      estimatedTokens: number;
    }
  | {
      type: "thinking.segment.completed";
      sessionId: string;
      messageId: string;
      segmentIndex: number;
      durationMs: number;
      tokens: number;
    }
  | {
      type: "plan.started";
      sessionId: string;
      messageId: string;
      handoff: PlanHandoffRecord;
    }
  | {
      type: "plan.handoff";
      sessionId: string;
      messageId: string;
      handoff: PlanHandoffRecord;
      resetContent: boolean;
    }
  | {
      type: "plan.completed";
      sessionId: string;
      messageId: string;
      handoffIndex: number;
      completedAt: number;
    }
  | {
      type: "text.reset";
      sessionId: string;
      messageId: string;
      content: string;
    }
  | {
      type: "text.delta";
      sessionId: string;
      messageId: string;
      delta: string;
    }
  | {
      /** 模型刚开始流式生成某个工具调用的参数（尚未执行），用于即时展示「正在编写 xxx」 */
      type: "tool.preparing";
      sessionId: string;
      messageId: string;
      callId: string;
      toolName: string;
      startedAt: number;
    }
  | {
      type: "tool.started";
      sessionId: string;
      messageId: string;
      toolCall: ToolCallRecord;
    }
  | {
      type: "tool.approval.requested";
      sessionId: string;
      messageId: string;
      approval: PendingToolApproval;
    }
  | {
      type: "tool.approval.resolved";
      sessionId: string;
      messageId: string;
      approvalId: string;
      decision: ApprovalDecision;
      feedback?: string;
    }
  | {
      type: "tool.completed";
      sessionId: string;
      messageId: string;
      toolCall: ToolCallRecord;
    }
  | {
      type: "question.requested";
      sessionId: string;
      messageId: string;
      question: PendingUserQuestion;
    }
  | {
      type: "question.resolved";
      sessionId: string;
      messageId: string;
      record: CompletedQuestionRecord;
    }
  | {
      type: "artifact.upserted";
      sessionId: string;
      messageId: string | null;
      artifact: WorkbenchArtifact;
    }
  | {
      type: "goal.updated";
      sessionId: string;
      goalState: SessionGoalState | null;
      workflowMode: WorkflowMode;
    }
  | {
      type: "steps.updated";
      sessionId: string;
      messageId: string;
      steps: TaskStepItem[];
    }
  | {
      type: "blind.updated";
      sessionId: string;
      messageId: string;
      verification: BlindVerificationRecord;
    }
  | {
      type: "subagent.updated";
      sessionId: string;
      messageId: string;
      subagent: SubagentRunRecord;
    }
  | {
      type: "trace.updated";
      sessionId: string;
      messageId: string;
      patternTrace?: TurnPatternTrace;
      agentSteps?: AgentStepRecord[];
    }
  | {
      type: "job.updated";
      sessionId: string;
      job: BackgroundJobItem;
    }
  | {
      type: "automation.updated";
      automations: AutomationItem[];
      automationRuns: AutomationRunItem[];
      sessions: SessionSummary[];
    }
  | {
      type: "checkpoint.created";
      sessionId: string;
      messageId: string;
      checkpoint: WorkspaceCheckpoint;
    }
  | {
      type: "checkpoint.updated";
      sessionId: string;
      messageId: string | null;
      checkpoint: WorkspaceCheckpoint;
    }
  | {
      type: "turn.usage";
      sessionId: string;
      messageId: string;
      usage: TurnUsage;
    }
  | {
      type: "session.compacted";
      sessionId: string;
      contextSummary: string;
      compactedUntilMessageId: string | null;
    }
  | {
      type: "run.completed";
      sessionId: string;
      messageId: string;
      message: ChatMessage;
    }
  | {
      type: "run.stopped";
      sessionId: string;
      messageId: string;
      message: ChatMessage;
    }
  | {
      type: "run.error";
      sessionId: string;
      messageId: string;
      errorText: string;
      message: ChatMessage;
    };

export interface VatraDesktopApi {
  rpc<M extends RpcMethod>(
    method: M,
    params: VatraRpcMap[M]["params"],
  ): Promise<VatraRpcMap[M]["result"]>;
  subscribeStream(
    sessionId: string,
    onEvent: (event: ChatStreamEvent) => void,
  ): () => void;
  setNativeTheme(mode: ThemeMode): Promise<void>;
  pickDirectory(): Promise<string | null>;
}
