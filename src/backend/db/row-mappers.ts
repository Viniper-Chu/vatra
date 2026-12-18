import { REASONING_EFFORTS, type ModelDescriptor, type ProviderProtocol, type ReasoningEffort, type VendorPresetId } from "../../shared/model-presets";
import { safeJsonParse } from "../../shared/path-utils";
import {
  DEFAULT_APP_SETTINGS,
  SIDEBAR_WIDTH_RANGE,
  PERMISSION_MODES,
  type AgentStepRecord,
  type ArtifactKind,
  type AutomationFrequency,
  type AutomationItem,
  type AutomationRunItem,
  type BlindVerificationRecord,
  type ChatAttachment,
  type ChatFontScale,
  type ChatMessage,
  type CheckpointFileSummary,
  type CompletedQuestionRecord,
  type ConnectionConfig,
  type McpServerConfig,
  type McpTransport,
  type ModelCombo,
  type PermissionMode,
  type PlanHandoffRecord,
  type ProjectIconKind,
  type ProjectSummary,
  type QueuedMessage,
  type SessionGoalState,
  type SessionSummary,
  type SidebarSortMode,
  type SubagentRunRecord,
  type TaskStepItem,
  type ThinkingSegment,
  type ToolCallRecord,
  type TurnPatternTrace,
  type TurnUsage,
  type UsageDailyBucket,
  type UsageRangeKey,
  type WorkbenchArtifact,
  type WorkbenchArtifactMeta,
  type WorkflowMode,
  type WorkspaceCheckpoint,
} from "../../shared/protocol";

export interface StoredFileSnapshot {
  relativePath: string;
  action: "created" | "modified" | "deleted";
  existedBefore: boolean;
  beforeText: string;
  afterText: string;
  addedLines: number;
  removedLines: number;
}

export function normalizeSidebarWidth(raw: unknown): number {
  const num = typeof raw === "number" ? raw : Number(raw);
  if (Number.isFinite(num) && num > 0) {
    return Math.round(Math.min(SIDEBAR_WIDTH_RANGE.max, Math.max(SIDEBAR_WIDTH_RANGE.min, num)));
  }
  return DEFAULT_APP_SETTINGS.sidebarWidth;
}

export function normalizeFontScale(raw: unknown): ChatFontScale {
  if (raw === "compact" || raw === "comfortable" || raw === "default") return raw;
  return "default";
}

export function normalizeWorkflowMode(raw: unknown): WorkflowMode {
  if (raw === "plan" || raw === "goal" || raw === "grill" || raw === "default") return raw;
  return "default";
}

export function normalizeArtifactKind(raw: unknown): ArtifactKind {
  if (
    raw === "markdown" ||
    raw === "latex" ||
    raw === "math-canvas" ||
    raw === "svg" ||
    raw === "plan" ||
    raw === "image" ||
    raw === "doc-bundle" ||
    raw === "ocr-repair"
  ) {
    return raw;
  }
  return "markdown";
}

export function normalizeProjectIconKind(raw: unknown): ProjectIconKind {
  if (raw === "math" || raw === "code" || raw === "book" || raw === "folder") return raw;
  return "folder";
}

export function normalizeSortMode(raw: unknown): SidebarSortMode {
  if (raw === "time" || raw === "manual" || raw === "project") return raw;
  return "project";
}

export function normalizePermissionMode(raw: unknown): PermissionMode {
  if (typeof raw === "string" && (PERMISSION_MODES as readonly string[]).includes(raw)) {
    return raw as PermissionMode;
  }
  return "ask";
}

export function normalizeEffort(raw: unknown, fallback: ReasoningEffort): ReasoningEffort {
  if (typeof raw === "string" && (REASONING_EFFORTS as readonly string[]).includes(raw)) {
    return raw as ReasoningEffort;
  }
  return fallback;
}

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

function localDayKey(ms: number): string {
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

export function formatBucketKey(range: UsageRangeKey, ms: number): string {
  if (range === "1d") {
    const d = new Date(ms);
    const evenHour = d.getHours() - (d.getHours() % 2);
    return `${localDayKey(ms)}T${pad2(evenHour)}`;
  }
  return localDayKey(ms);
}

export function computeRangeCutoffMs(range: UsageRangeKey, nowMs: number): number | null {
  if (range === "all") return null;
  if (range === "1d") {
    return nowMs - 24 * 60 * 60 * 1000;
  }
  const days = range === "7d" ? 7 : 30;
  const start = new Date(nowMs);
  start.setHours(0, 0, 0, 0);
  start.setDate(start.getDate() - (days - 1));
  return start.getTime();
}

export function initUsageBuckets(range: UsageRangeKey, nowMs: number): UsageDailyBucket[] {
  const out: UsageDailyBucket[] = [];
  if (range === "all") return out;

  if (range === "1d") {
    const anchor = new Date(nowMs);
    const currentEven = anchor.getHours() - (anchor.getHours() % 2);
    anchor.setHours(currentEven, 0, 0, 0);
    const stepMs = 2 * 60 * 60 * 1000;
    for (let i = 11; i >= 0; i--) {
      const t = anchor.getTime() - i * stepMs;
      const d = new Date(t);
      const hourLabel = `${pad2(d.getHours())}:00`;
      out.push({
        dateKey: `${localDayKey(t)}T${pad2(d.getHours())}`,
        label: hourLabel,
        uncachedInputTokens: 0,
        cacheReadTokens: 0,
        outputTokens: 0,
        reasoningTokens: 0,
        requests: 0,
      });
    }
    return out;
  }

  const days = range === "7d" ? 7 : 30;
  const base = new Date(nowMs);
  base.setHours(0, 0, 0, 0);
  for (let i = days - 1; i >= 0; i--) {
    const d = new Date(base.getTime());
    d.setDate(d.getDate() - i);
    const key = localDayKey(d.getTime());
    out.push({
      dateKey: key,
      label: key.slice(5),
      uncachedInputTokens: 0,
      cacheReadTokens: 0,
      outputTokens: 0,
      reasoningTokens: 0,
      requests: 0,
    });
  }
  return out;
}

export function rowToConnection(row: Record<string, unknown>): ConnectionConfig {
  return {
    id: String(row.id),
    name: String(row.name),
    presetId: String(row.preset_id) as VendorPresetId,
    protocol: String(row.protocol) as ProviderProtocol,
    baseUrl: String(row.base_url),
    models: safeJsonParse<ModelDescriptor[]>(row.models_json, []),
    defaultModelId: String(row.default_model_id),
    requiresApiKey: Boolean(row.requires_api_key),
    hasApiKey: Boolean(row.has_api_key),
    isLocal: Boolean(row.is_local),
    enabled: Boolean(row.enabled),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

export function rowToModelCombo(row: Record<string, unknown>): ModelCombo {
  return {
    id: String(row.id),
    name: String(row.name),
    plannerConnectionId: String(row.planner_connection_id),
    plannerModelId: String(row.planner_model_id),
    plannerEffort: normalizeEffort(row.planner_effort, "high"),
    executorConnectionId: String(row.executor_connection_id),
    executorModelId: String(row.executor_model_id),
    executorEffort: normalizeEffort(row.executor_effort, "low"),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

export function computeNextAutomationRun(
  frequency: AutomationFrequency,
  scheduleText: string,
  fromMs = Date.now(),
): number {
  const text = (scheduleText || "").trim();
  const timeMatch = /(\d{1,2})\s*[:：]\s*(\d{2})/u.exec(text);
  const hour = timeMatch ? Math.min(23, Math.max(0, Number(timeMatch[1]))) : 9;
  const minute = timeMatch ? Math.min(59, Math.max(0, Number(timeMatch[2]))) : 0;

  if (frequency === "interval") {
    const secMatch = /每\s*(\d+(?:\.\d+)?)\s*(秒|sec|s\b)/iu.exec(text);
    if (secMatch) {
      return fromMs + Math.max(5_000, Math.round(Number(secMatch[1]) * 1000));
    }
    const minMatch = /每\s*(\d+(?:\.\d+)?)\s*(分|分钟|min|m\b)/iu.exec(text);
    if (minMatch) {
      return fromMs + Math.max(60_000, Math.round(Number(minMatch[1]) * 60_000));
    }
    const hourMatch = /每\s*(\d+(?:\.\d+)?)\s*(小时|时|hour|h\b)/iu.exec(text);
    if (hourMatch) {
      return fromMs + Math.max(60_000, Math.round(Number(hourMatch[1]) * 3600_000));
    }
    return fromMs + 4 * 3600_000;
  }

  if (frequency === "weekly") {
    const weekdayMap: Array<[RegExp, number]> = [
      [/周日|星期日|星期天|周天|sun/iu, 0],
      [/周一|星期一|mon/iu, 1],
      [/周二|星期二|tue/iu, 2],
      [/周三|星期三|wed/iu, 3],
      [/周四|星期四|thu/iu, 4],
      [/周五|星期五|fri/iu, 5],
      [/周六|星期六|sat/iu, 6],
    ];
    let targetDay = 1;
    for (const [re, dayNum] of weekdayMap) {
      if (re.test(text)) {
        targetDay = dayNum;
        break;
      }
    }
    const candidate = new Date(fromMs);
    candidate.setHours(hour, minute, 0, 0);
    const diffDays = (targetDay - candidate.getDay() + 7) % 7;
    candidate.setDate(candidate.getDate() + diffDays);
    if (candidate.getTime() <= fromMs + 5000) {
      candidate.setDate(candidate.getDate() + 7);
    }
    return candidate.getTime();
  }

  // daily
  const candidate = new Date(fromMs);
  candidate.setHours(hour, minute, 0, 0);
  if (candidate.getTime() <= fromMs + 5000) {
    candidate.setDate(candidate.getDate() + 1);
  }
  return candidate.getTime();
}

export function rowToAutomation(row: Record<string, unknown>): AutomationItem {
  const freq = row.frequency === "weekly" || row.frequency === "interval" ? row.frequency : "daily";
  const lastStatusRaw = String(row.last_status ?? "idle");
  const lastStatus: AutomationItem["lastStatus"] =
    lastStatusRaw === "running" || lastStatusRaw === "completed" || lastStatusRaw === "error"
      ? lastStatusRaw
      : "idle";
  return {
    id: String(row.id),
    name: String(row.name),
    prompt: String(row.prompt),
    frequency: freq,
    scheduleText: String(row.schedule_text || "每天 09:00"),
    projectId: row.project_id == null ? null : String(row.project_id),
    enabled: Boolean(row.enabled),
    lastRunAt: row.last_run_at == null ? null : Number(row.last_run_at),
    nextRunAt: row.next_run_at == null ? null : Number(row.next_run_at),
    lastStatus,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

export function rowToAutomationRun(row: Record<string, unknown>): AutomationRunItem {
  const st = String(row.status ?? "completed");
  const status: AutomationRunItem["status"] = st === "running" || st === "error" ? st : "completed";
  return {
    id: String(row.id),
    automationId: String(row.automation_id),
    automationName: String(row.automation_name),
    sessionId: row.session_id == null ? null : String(row.session_id),
    projectId: row.project_id == null ? null : String(row.project_id),
    status,
    summary: String(row.summary ?? ""),
    unread: Boolean(row.unread),
    startedAt: Number(row.started_at),
    completedAt: row.completed_at == null ? undefined : Number(row.completed_at),
  };
}

export function rowToProject(row: Record<string, unknown>): ProjectSummary {
  return {
    id: String(row.id),
    name: String(row.name),
    folderPath: row.folder_path == null ? null : String(row.folder_path),
    customInstructions: row.custom_instructions == null ? "" : String(row.custom_instructions),
    iconKind: normalizeProjectIconKind(row.icon_kind),
    collapsed: Boolean(row.collapsed),
    sortOrder: Number(row.sort_order ?? 0),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

export function rowToSessionSummary(
  row: Record<string, unknown>,
  runningSessionIds: ReadonlySet<string>,
  queuedCount: number,
  hasInterrupted: boolean,
  artifactCount: number,
  projectFolderPath: string | null,
  lastCompletedAt: number | null = null,
): SessionSummary {
  const id = String(row.id);
  const connectionId = String(row.connection_id);
  const modelId = String(row.model_id);
  const reasoningEffort = String(row.reasoning_effort) as ReasoningEffort;
  const plannerConnectionId = row.planner_connection_id ? String(row.planner_connection_id) : connectionId;
  const plannerModelId = row.planner_model_id ? String(row.planner_model_id) : modelId;
  const plannerReasoningEffort = row.planner_reasoning_effort
    ? normalizeEffort(row.planner_reasoning_effort, "high")
    : "high";
  const executorConnectionId = row.executor_connection_id ? String(row.executor_connection_id) : connectionId;
  const executorModelId = row.executor_model_id ? String(row.executor_model_id) : modelId;
  const executorReasoningEffort = row.executor_reasoning_effort
    ? normalizeEffort(row.executor_reasoning_effort, reasoningEffort)
    : reasoningEffort;
  const workspaceDir = row.workspace_dir == null ? null : String(row.workspace_dir);
  const sandboxPath = row.sandbox_path == null ? null : String(row.sandbox_path);
  const sandboxBranch = row.sandbox_branch == null ? null : String(row.sandbox_branch);
  const sandboxBaseDir = row.sandbox_base_dir == null ? null : String(row.sandbox_base_dir);
  const effectiveWorkspaceDir = sandboxPath ?? workspaceDir ?? projectFolderPath ?? null;
  const goalState = row.goal_state_json
    ? safeJsonParse<SessionGoalState | null>(row.goal_state_json, null)
    : null;

  return {
    id,
    title: String(row.title),
    connectionId,
    modelId,
    reasoningEffort,
    dualModelEnabled: Boolean(row.dual_model_enabled),
    comboId: row.combo_id == null ? null : String(row.combo_id),
    plannerConnectionId,
    plannerModelId,
    plannerReasoningEffort,
    executorConnectionId,
    executorModelId,
    executorReasoningEffort,
    projectId: row.project_id == null ? null : String(row.project_id),
    permissionMode: normalizePermissionMode(row.permission_mode),
    workflowMode: normalizeWorkflowMode(row.workflow_mode),
    goalState,
    artifactCount,
    workspaceDir,
    effectiveWorkspaceDir,
    sandboxPath,
    sandboxBranch,
    sandboxBaseDir,
    pinned: Boolean(row.pinned),
    sortOrder: Number(row.sort_order ?? 0),
    draftText: row.draft_text == null ? "" : String(row.draft_text),
    activeLeafId: row.active_leaf_id == null ? null : String(row.active_leaf_id),
    queuedCount,
    hasInterrupted,
    hasContextSummary: Boolean(row.context_summary),
    isRunning: runningSessionIds.has(id),
    lastCompletedAt,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

export function rowToArtifact(row: Record<string, unknown>): WorkbenchArtifact {
  return {
    id: String(row.id),
    sessionId: String(row.session_id),
    messageId: row.message_id == null ? null : String(row.message_id),
    kind: normalizeArtifactKind(row.kind),
    title: String(row.title),
    content: String(row.content),
    meta: safeJsonParse<WorkbenchArtifactMeta>(row.meta_json, {}),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

export function rowToMessage(row: Record<string, unknown>): ChatMessage {
  const status = String(row.status) as ChatMessage["status"];
  const isFinished = status !== "streaming";
  const rawStepsParsed = row.agent_steps_json
    ? safeJsonParse<AgentStepRecord[] | undefined>(row.agent_steps_json, undefined)
    : undefined;
  const stepsParsed =
    isFinished && rawStepsParsed
      ? rawStepsParsed.map((st) => ({
          ...st,
          toolCalls: st.toolCalls.map((tc) =>
            tc.isError === undefined && (tc as { status?: string }).status === "running"
              ? { ...tc, isError: true }
              : tc,
          ),
        }))
      : rawStepsParsed;
  const handoffsParsed = row.plan_handoffs_json
    ? safeJsonParse<PlanHandoffRecord[] | undefined>(row.plan_handoffs_json, undefined)
    : undefined;
  const questionRecords = safeJsonParse<CompletedQuestionRecord[]>(row.question_records_json, []);
  const rawTaskSteps = row.task_steps_json
    ? safeJsonParse<TaskStepItem[] | undefined>(row.task_steps_json, undefined)
    : undefined;
  const taskSteps =
    isFinished && rawTaskSteps
      ? rawTaskSteps.map((st) =>
          st.status === "in_progress" ? { ...st, status: "pending" as const } : st,
        )
      : rawTaskSteps;
  const rawToolCalls = safeJsonParse<ToolCallRecord[]>(row.tool_calls_json, []);
  const toolCalls = isFinished
    ? rawToolCalls.map((tc) =>
        tc.status === "running" || tc.status === "awaiting_approval"
          ? {
              ...tc,
              status: status === "stopped" ? ("denied" as const) : ("error" as const),
              isError: true,
              endedAt: tc.endedAt ?? Number(row.updated_at),
            }
          : tc,
      )
    : rawToolCalls;
  const artifactIds = safeJsonParse<string[]>(row.artifact_ids_json, []);
  const attachments = safeJsonParse<ChatAttachment[]>(row.attachments_json, []);
  const blindVerifications = safeJsonParse<BlindVerificationRecord[]>(row.blind_verifications_json, []);
  const subagentRuns = safeJsonParse<SubagentRunRecord[]>(row.subagent_runs_json, []);
  const patternTrace = row.pattern_trace_json
    ? safeJsonParse<TurnPatternTrace | undefined>(row.pattern_trace_json, undefined)
    : undefined;
  return {
    id: String(row.id),
    sessionId: String(row.session_id),
    parentId: row.parent_id == null ? null : String(row.parent_id),
    role: row.role === "user" ? "user" : "assistant",
    content: String(row.content),
    quotedText: row.quoted_text == null ? undefined : String(row.quoted_text),
    referencedFiles: safeJsonParse<string[]>(row.referenced_files_json, []),
    ...(row.referenced_context_block != null
      ? { referencedContextBlock: String(row.referenced_context_block) }
      : {}),
    ...(attachments.length > 0 ? { attachments } : {}),
    reasoningRaw: row.reasoning_raw == null ? undefined : String(row.reasoning_raw),
    thinkingSegments: safeJsonParse<ThinkingSegment[]>(row.thinking_segments_json, []),
    toolCalls,
    planHandoffs: handoffsParsed,
    agentSteps: stepsParsed,
    ...(row.workflow_mode ? { workflowMode: normalizeWorkflowMode(row.workflow_mode) } : {}),
    ...(taskSteps && taskSteps.length > 0 ? { taskSteps } : {}),
    ...(questionRecords.length > 0 ? { questionRecords } : {}),
    ...(artifactIds.length > 0 ? { artifactIds } : {}),
    ...(blindVerifications.length > 0 ? { blindVerifications } : {}),
    ...(subagentRuns.length > 0 ? { subagentRuns } : {}),
    ...(patternTrace ? { patternTrace } : {}),
    usage: row.usage_json ? safeJsonParse<TurnUsage | undefined>(row.usage_json, undefined) : undefined,
    connectionId: row.connection_id == null ? undefined : String(row.connection_id),
    modelId: row.model_id == null ? undefined : String(row.model_id),
    reasoningEffort: row.reasoning_effort == null ? undefined : (String(row.reasoning_effort) as ReasoningEffort),
    status,
    steered: Boolean(row.steered),
    feedback: row.feedback === "up" || row.feedback === "down" ? row.feedback : null,
    errorText: row.error_text == null ? undefined : String(row.error_text),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

export function rowToMcpServer(row: Record<string, unknown>): McpServerConfig {
  const tRaw = String(row.transport ?? "stdio");
  const transport: McpTransport =
    tRaw === "builtin" || tRaw === "http" ? tRaw : "stdio";
  const bRaw = row.builtin_id == null ? undefined : String(row.builtin_id);
  const builtinId: McpServerConfig["builtinId"] =
    bRaw === "vatra-math-solver" ||
    bRaw === "vatra-question-bank" ||
    bRaw === "vatra-math-doc" ||
    bRaw === "vatra-shuyanqiao" ||
    bRaw === "vatra-app-tools"
      ? bRaw
      : undefined;
  return {
    id: String(row.id),
    name: String(row.name),
    description: row.description == null ? "" : String(row.description),
    transport,
    ...(builtinId ? { builtinId } : {}),
    ...(row.command != null ? { command: String(row.command) } : {}),
    args: safeJsonParse<string[]>(row.args_json, []),
    ...(row.url != null ? { url: String(row.url) } : {}),
    enabled: Boolean(row.enabled),
    toolNames: safeJsonParse<string[]>(row.tool_names_json, []),
    ...(row.last_status === "ready" || row.last_status === "error"
      ? { lastStatus: row.last_status }
      : {}),
    ...(row.last_message != null ? { lastMessage: String(row.last_message) } : {}),
    updatedAt: Number(row.updated_at ?? Date.now()),
  };
}

export function rowToCheckpoint(row: Record<string, unknown>): {
  checkpoint: WorkspaceCheckpoint;
  snapshots: StoredFileSnapshot[];
} {
  const snapshots = safeJsonParse<StoredFileSnapshot[]>(row.snapshots_json, []);
  const files: CheckpointFileSummary[] = snapshots.map((s) => ({
    relativePath: s.relativePath,
    action: s.action,
    addedLines: s.addedLines,
    removedLines: s.removedLines,
  }));
  return {
    checkpoint: {
      id: String(row.id),
      sessionId: String(row.session_id),
      messageId: row.message_id == null ? null : String(row.message_id),
      workspaceRoot: String(row.workspace_root),
      label: String(row.label),
      files,
      reverted: Boolean(row.reverted),
      createdAt: Number(row.created_at),
    },
    snapshots,
  };
}

export function rowToQueuedMessage(row: Record<string, unknown>): QueuedMessage {
  return {
    id: String(row.id),
    sessionId: String(row.session_id),
    content: String(row.content),
    createdAt: Number(row.created_at),
  };
}
