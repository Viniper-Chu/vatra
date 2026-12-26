import type {
  ModelDescriptor,
  ProviderProtocol,
  ReasoningEffort,
  VendorPresetId,
} from "../model-presets";

/** 新建会话的默认标题；首轮对话后仍为此标题的会话会被自动命名。 */
export const DEFAULT_SESSION_TITLE = "新对话";

export const VATRA_APP_VERSION = "0.1.1";

export type ThemeMode = "light" | "dark" | "system";
/** 取值是否属于给定枚举表（各枚举类型以 `as const` 表为唯一来源，归一函数一律经此判定）。 */
export function isOneOf<T extends string>(values: readonly T[], raw: unknown): raw is T {
  return typeof raw === "string" && (values as readonly string[]).includes(raw);
}

export const CHAT_FONT_SCALES = ["compact", "default", "comfortable"] as const;
export type ChatFontScale = (typeof CHAT_FONT_SCALES)[number];
export type ReplyFontFamily = "sans" | "serif";
export type ChatWidthMode = "narrow" | "wide";
export type MotionPreference = "system" | "on" | "off";
export const SIDEBAR_SORT_MODES = ["project", "time", "manual"] as const;
export type SidebarSortMode = (typeof SIDEBAR_SORT_MODES)[number];
export const PROJECT_ICON_KINDS = ["folder", "math", "code", "book"] as const;
export type ProjectIconKind = (typeof PROJECT_ICON_KINDS)[number];
export const WORKFLOW_MODES = ["default", "plan", "goal", "grill"] as const;
export type WorkflowMode = (typeof WORKFLOW_MODES)[number];

export const PERMISSION_MODES = ["ask", "sensitive", "auto", "full"] as const;
export type PermissionMode = (typeof PERMISSION_MODES)[number];

export const PERMISSION_MODE_LABELS: Record<PermissionMode, string> = {
  ask: "请求审查",
  sensitive: "敏感访问",
  auto: "自动审查",
  full: "完全访问",
};

export const PERMISSION_MODE_DESCRIPTIONS: Record<PermissionMode, string> = {
  ask: "允许只读查看；修改文件、终端命令与敏感路径均需确认",
  sensitive: "放行工作区常规读写；敏感文件与终端命令需确认",
  auto: "放行常规读写及安全检查/测试命令；高危或越界操作需确认",
  full: "工作区内直接读写与执行命令，不再逐次弹窗确认",
};

export type WorkspaceToolName =
  | "list_files"
  | "search_text"
  | "read_file"
  | "write_file"
  | "edit_file"
  | "run_command";

export type MathAndMcpToolName =
  | "math_sympy_solve"
  | "math_generate_plot"
  | "math_doc_manage"
  | "shuyanqiao_ocr_repair"
  | "office_document_tool"
  | "search_question_bank"
  | "mcp_call_tool"
  | "list_sessions"
  | "read_session"
  | "configure_session"
  | "create_session"
  | "send_session_message"
  | "code_intelligence"
  | "browser_automate"
  | "web_search"
  | "web_fetch"
  | "memory_manage"
  | "delegate_subagents"
  | "run_prompt_chain"
  | "evaluate_and_optimize"
  | "job_start"
  | "job_list"
  | "job_output"
  | "job_kill";

export type ExecutableToolName = WorkspaceToolName | MathAndMcpToolName;

export type AgentCoordinationToolName =
  | "exit_plan_mode"
  | "enter_plan_mode"
  | "ask_user_question"
  | "publish_artifact"
  | "update_goal_state"
  | "update_steps";
export type AgentToolName = ExecutableToolName | AgentCoordinationToolName;

export type AttachmentKind = "image" | "pdf" | "docx" | "text";

export interface ChatAttachment {
  id: string;
  name: string;
  mimeType: string;
  kind: AttachmentKind;
  sizeBytes: number;
  storagePath?: string;
  previewDataUrl?: string;
  extractedText?: string;
  pageCount?: number;
  formulaCount?: number;
}

export interface UserQuestionOption {
  id: string;
  label: string;
  description?: string;
  recommended?: boolean;
}

export interface UserQuestionItem {
  id: string;
  header?: string;
  question: string;
  multiSelect?: boolean;
  allowCustom?: boolean;
  options: UserQuestionOption[];
}

export interface PendingUserQuestion {
  id: string;
  sessionId: string;
  messageId: string;
  toolCallId: string;
  title?: string;
  questions: UserQuestionItem[];
  createdAt: number;
}

export interface UserQuestionAnswer {
  questionId: string;
  selectedOptionIds: string[];
  customText?: string;
}

export interface CompletedQuestionRecord {
  id: string;
  toolCallId: string;
  title?: string;
  questions: UserQuestionItem[];
  answers: UserQuestionAnswer[];
  skipped?: boolean;
  createdAt: number;
  answeredAt: number;
}

export type GoalCriterionStatus = "pending" | "in_progress" | "passed" | "failed";

export interface GoalCriterionItem {
  id: string;
  title: string;
  status: GoalCriterionStatus;
  evidence?: string;
}

export interface SessionGoalState {
  id: string;
  objective: string;
  status: "active" | "verifying" | "achieved" | "paused" | "failed";
  criteria: GoalCriterionItem[];
  currentIteration: number;
  maxIterations: number;
  summary?: string;
  updatedAt: number;
}

export type TaskStepStatus = "pending" | "in_progress" | "done" | "skipped" | "failed";

export interface TaskStepItem {
  id: string;
  title: string;
  status: TaskStepStatus;
  dependsOn?: string[];
  note?: string;
}

export const ARTIFACT_KINDS = [
  "markdown",
  "latex",
  "math-canvas",
  "svg",
  "plan",
  "image",
  "doc-bundle",
  "ocr-repair",
] as const;
export type ArtifactKind = (typeof ARTIFACT_KINDS)[number];

export interface DocBundlePagePreview {
  page: number;
  dataUrl: string;
  footerNote?: string;
}

export interface DocBundleEdition {
  id: "student" | "teacher" | "single";
  label: string;
  pdfPath?: string;
  docxPath?: string;
  xlsxPath?: string;
  pageCount: number;
  pagePreviews: DocBundlePagePreview[];
}

export interface DocBundleMeta {
  editions: DocBundleEdition[];
  studentLeakFree?: boolean;
  ruleCounts?: Record<string, number>;
  warnings?: string[];
  tableMarkdown?: string;
}

export interface OcrRepairTargetWriteback {
  kind: "file" | "sqlite";
  path: string;
  table?: string;
  rowId?: string | number;
  idColumn?: string;
  column?: string;
}

export interface OcrRepairMeta {
  sourcePath?: string;
  cropImagePath?: string;
  cropImageDataUrl?: string;
  rawText: string;
  repairedText: string;
  ruleCounts: Record<string, number>;
  warnings: string[];
  serviceOnline: boolean;
  serviceModel?: string;
  targetWriteback?: OcrRepairTargetWriteback;
}

export interface MathCanvasExpression {
  expr: string;
  label?: string;
  color?: string;
}

export interface MathCanvasSpec {
  expressions: MathCanvasExpression[];
  domain?: [number, number];
  parameter?: {
    name: string;
    min: number;
    max: number;
    step: number;
    initial: number;
  };
  showDerivative?: boolean;
  tangentX?: number | null;
  notes?: string;
}

export interface WorkbenchArtifactMeta {
  approvalStatus?: "draft" | "awaiting_approval" | "approved" | "completed" | "incomplete";
  approvedAt?: number;
  language?: string;
  filePath?: string;
  previewDataUrl?: string;
  mathSpec?: MathCanvasSpec;
  docBundle?: DocBundleMeta;
  ocrRepair?: OcrRepairMeta;
}

export interface WorkbenchArtifact {
  id: string;
  sessionId: string;
  messageId: string | null;
  kind: ArtifactKind;
  title: string;
  content: string;
  meta: WorkbenchArtifactMeta;
  createdAt: number;
  updatedAt: number;
}

export type AgentPhase = "single" | "plan" | "execute";

export interface PlanHandoffRecord {
  index: number;
  plannerConnectionId: string;
  plannerModelId: string;
  plannerModelLabel: string;
  plannerEffort: ReasoningEffort;
  executorConnectionId: string;
  executorModelId: string;
  executorModelLabel: string;
  executorEffort: ReasoningEffort;
  plan: string;
  replanReason?: string;
  status: "planning" | "handed_off" | "completed";
  startedAt: number;
  handedOffAt?: number;
  completedAt?: number;
}

export type ApprovalDecision = "approve_once" | "approve_session" | "revise" | "deny";

export interface ToolCallRecord {
  subagentId?: string;
  id: string;
  name: ExecutableToolName;
  argsJson: string;
  title: string;
  target: string;
  filePath?: string;
  lineRange?: string;
  searchQuery?: string;
  diffStat?: { added: number; removed: number };
  fileActionKind?: "created" | "modified";
  diffPatch?: string;
  riskLevel: "read" | "write" | "command" | "sensitive";
  status: "running" | "awaiting_approval" | "completed" | "denied" | "error";
  output?: string;
  isError?: boolean;
  checkpointId?: string;
  startedAt: number;
  endedAt?: number;
}

/**
 * 厂商侧必须原样回放的推理凭据（不可见、不可编辑）。
 * - Anthropic：开启 extended / adaptive thinking 且发生工具调用时，下一次请求必须把同一步的 thinking / redacted_thinking 块连同签名原样带回，否则 400。
 * - Gemini：思考模型的 functionCall part 携带 thoughtSignature，回传缺失会导致 400 或推理链断裂。
 * 仅在「同一协议 + 同一模型」下回放；换模型后签名失效，自动丢弃。
 */
export type ProviderReplayBlock =
  | { type: "thinking"; thinking: string; signature: string }
  | { type: "redacted_thinking"; data: string };

export interface ProviderReplayState {
  protocol: "anthropic" | "gemini";
  modelId: string;
  thinkingBlocks?: ProviderReplayBlock[];
  /** Gemini：工具调用 id → thoughtSignature；键 "" 表示首个文本 part 的签名 */
  signatures?: Record<string, string>;
}

export interface AgentStepRecord {
  stepIndex: number;
  reasoning?: string;
  /** 厂商推理签名回放状态（见 ProviderReplayState） */
  replay?: ProviderReplayState;
  content?: string;
  toolCalls: Array<{
    id: string;
    name: AgentToolName;
    argsJson: string;
    output: string;
    isError?: boolean;
  }>;
}

export interface PendingToolApproval {
  id: string;
  sessionId: string;
  messageId: string;
  toolCallId: string;
  toolName: ExecutableToolName;
  title: string;
  target: string;
  preview: string;
  riskLevel: "write" | "command" | "sensitive";
  createdAt: number;
}

export interface WorkspaceFileItem {
  relativePath: string;
  sizeBytes: number;
  isDir: boolean;
}

export interface CheckpointFileSummary {
  relativePath: string;
  action: "created" | "modified" | "deleted";
  addedLines: number;
  removedLines: number;
}

export interface WorkspaceCheckpoint {
  id: string;
  sessionId: string;
  messageId: string | null;
  workspaceRoot: string;
  label: string;
  files: CheckpointFileSummary[];
  reverted: boolean;
  createdAt: number;
}

export interface CheckpointFileDiff {
  relativePath: string;
  action: "created" | "modified" | "deleted";
  beforeText: string;
  afterText: string;
  addedLines: number;
  removedLines: number;
}

export interface CheckpointDetail {
  checkpoint: WorkspaceCheckpoint;
  diffs: CheckpointFileDiff[];
}

export interface SandboxChangedFile {
  relativePath: string;
  status: "added" | "modified" | "deleted";
}

export interface SandboxStatusDetail {
  active: boolean;
  sandboxPath: string | null;
  sandboxBranch: string | null;
  baseDir: string | null;
  changedFiles: SandboxChangedFile[];
}

export const RESPONSE_STYLES = {
  default: "默认",
  pragmatic: "务实",
  friendly: "友好",
  concise: "精简",
} as const;
export type ResponseStyle = keyof typeof RESPONSE_STYLES;

export function normalizeResponseStyle(value: unknown): ResponseStyle {
  return typeof value === "string" && Object.hasOwn(RESPONSE_STYLES, value) ? value as ResponseStyle : "default";
}

export function normalizeReplyFontFamily(value: unknown): ReplyFontFamily {
  return value === "serif" ? "serif" : "sans";
}

export function normalizeChatWidthMode(value: unknown): ChatWidthMode {
  return value === "wide" ? "wide" : "narrow";
}

export function normalizeMotionPreference(value: unknown): MotionPreference {
  return value === "on" || value === "off" ? value : "system";
}

/** 用户头像 data URL 的存储上限（字符数）：渲染层压缩后校验与持久化归一共用。 */
export const MAX_AVATAR_DATA_URL_CHARS = 512_000;

const SAFE_AVATAR_DATA_URL_RE = /^data:image\/(?:png|jpeg|jpg|webp|gif|svg\+xml);base64,[a-z0-9+/=\s]+$/iu;

export function normalizeUserAvatarDataUrl(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > MAX_AVATAR_DATA_URL_CHARS) return null;
  if (!SAFE_AVATAR_DATA_URL_RE.test(trimmed)) return null;
  return trimmed;
}

export interface AppSettings {
  responseStyle: ResponseStyle;
  subagentAccess: "inherit" | "read_only";
  themeMode: ThemeMode;
  fontScale: ChatFontScale;
  replyFontFamily: ReplyFontFamily;
  chatWidthMode: ChatWidthMode;
  reduceMotion: MotionPreference;
  userAvatarDataUrl: string | null;
  sidebarCollapsed: boolean;
  sidebarWidth: number;
  sidebarSortMode: SidebarSortMode;
  newSessionDraft: string;
  defaultPermissionMode: PermissionMode;
  defaultDualModelEnabled: boolean;
  defaultComboId: string | null;
  defaultPlannerConnectionId: string;
  defaultPlannerModelId: string;
  defaultPlannerEffort: ReasoningEffort;
  defaultExecutorConnectionId: string;
  defaultExecutorModelId: string;
  defaultExecutorEffort: ReasoningEffort;
  questionBankDirs: string[];
  updateRepo: string;
}

/** 侧栏宽度允许范围（像素）：持久化归一与拖拽夹取共用。 */
export const SIDEBAR_WIDTH_RANGE = { min: 204, max: 380 } as const;

export const DEFAULT_APP_SETTINGS: AppSettings = {
  themeMode: "system",
  fontScale: "default",
  replyFontFamily: "sans",
  chatWidthMode: "narrow",
  reduceMotion: "system",
  userAvatarDataUrl: null,
  responseStyle: "default",
  subagentAccess: "inherit",
  sidebarCollapsed: false,
  sidebarWidth: 248,
  sidebarSortMode: "project",
  newSessionDraft: "",
  defaultPermissionMode: "ask",
  defaultDualModelEnabled: false,
  defaultComboId: null,
  defaultPlannerConnectionId: "conn-deepseek",
  defaultPlannerModelId: "deepseek-flash",
  defaultPlannerEffort: "high",
  defaultExecutorConnectionId: "conn-deepseek",
  defaultExecutorModelId: "deepseek-flash",
  defaultExecutorEffort: "low",
  questionBankDirs: [],
  updateRepo: "Viniper-Chu/vatra",
};

export interface ModelCombo {
  id: string;
  name: string;
  plannerConnectionId: string;
  plannerModelId: string;
  plannerEffort: ReasoningEffort;
  executorConnectionId: string;
  executorModelId: string;
  executorEffort: ReasoningEffort;
  createdAt: number;
  updatedAt: number;
}

export interface ModelComboSaveInput {
  id?: string;
  name: string;
  plannerConnectionId: string;
  plannerModelId: string;
  plannerEffort: ReasoningEffort;
  executorConnectionId: string;
  executorModelId: string;
  executorEffort: ReasoningEffort;
  setAsDefault?: boolean;
}

export type SubagentRoleId = "planner" | "researcher" | "math_verifier" | "coder" | "reviewer";

export interface SubagentRunRecord {
  id: string;
  parentToolCallId: string;
  role: SubagentRoleId;
  roleLabel: string;
  title: string;
  task: string;
  modelLabel: string;
  readOnly: boolean;
  permissionMode?: PermissionMode;
  readOnlyReason?: "phase" | "settings" | "task";
  toolResults?: Array<{ id: string; name: AgentToolName; status: "running" | "completed" | "error"; detail?: string }>;
  status: "queued" | "running" | "completed" | "error" | "stopped";
  toolCallCount: number;
  toolSummaries: string[];
  outputSummary: string;
  wave?: number;
  retried?: boolean;
  startedAt: number;
  completedAt?: number;
}

export type BackgroundJobStatus = "running" | "exited" | "failed" | "killed";

export interface BackgroundJobItem {
  id: string;
  sessionId: string;
  command: string;
  cwd: string;
  pid: number | null;
  status: BackgroundJobStatus;
  exitCode: number | null;
  startedAt: number;
  endedAt?: number;
  outputTail: string;
  totalBytes: number;
}

export type AutomationFrequency = "daily" | "weekly" | "interval";

export interface AutomationItem {
  id: string;
  name: string;
  prompt: string;
  frequency: AutomationFrequency;
  scheduleText: string;
  projectId: string | null;
  enabled: boolean;
  lastRunAt?: number | null;
  nextRunAt?: number | null;
  lastStatus?: "idle" | "running" | "completed" | "error";
  createdAt: number;
  updatedAt: number;
}

export interface AutomationSaveInput {
  id?: string;
  name: string;
  prompt: string;
  frequency: AutomationFrequency;
  scheduleText: string;
  projectId?: string | null;
  enabled?: boolean;
}

export interface AutomationRunItem {
  id: string;
  automationId: string;
  automationName: string;
  sessionId: string | null;
  projectId: string | null;
  status: "running" | "completed" | "error";
  summary: string;
  unread: boolean;
  startedAt: number;
  completedAt?: number;
}

export interface DiscoveredSkillItem {
  id: string;
  name: string;
  description: string;
  scope: "builtin" | "workspace" | "user";
  filePath: string;
  enabled: boolean;
  editable: boolean;
}

export type McpTransport = "builtin" | "stdio" | "http";

/** 内置 MCP 引擎 id 的唯一清单（落库值）。 */
export const BUILTIN_MCP_IDS = [
  "vatra-math-solver",
  "vatra-question-bank",
  "vatra-math-doc",
  "vatra-shuyanqiao",
  "vatra-app-tools",
] as const;
export type BuiltinMcpId = (typeof BUILTIN_MCP_IDS)[number];

export interface McpServerConfig {
  id: string;
  name: string;
  description: string;
  transport: McpTransport;
  builtinId?: BuiltinMcpId;
  command?: string;
  args?: string[];
  url?: string;
  enabled: boolean;
  toolNames: string[];
  lastStatus?: "ready" | "error";
  lastMessage?: string;
  updatedAt: number;
}

export interface QuestionBankHit {
  id: string;
  sourcePath: string;
  locator: string;
  snippet: string;
  answerSnippet?: string;
  similarity: number;
  visual: boolean;
  format: "sqlite" | "json" | "tex" | "markdown";
}

export interface BlindVerificationRecord {
  id: string;
  status: "running" | "matched" | "diverged" | "error";
  verifierModelLabel: string;
  reasoning: string;
  blindAnswer: string;
  comparisonSummary: string;
  sympySummary?: string;
  startedAt: number;
  completedAt?: number;
}

export type UsageRangeKey = "1d" | "7d" | "30d" | "all";

export interface UsageDailyBucket {
  dateKey: string;
  label: string;
  uncachedInputTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  requests: number;
}

export interface UsageModelRow {
  key: string;
  connectionId: string;
  connectionName: string;
  modelId: string;
  modelLabel: string;
  requests: number;
  planRequests: number;
  executeRequests: number;
  singleRequests: number;
  inputTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  cacheReadTokens: number;
  totalTokens: number;
  cacheHitRate: number | null;
  avgTokensPerSecond: number | null;
}

export interface UsagePhaseBreakdown {
  phase: AgentPhase;
  requests: number;
  inputTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  totalTokens: number;
}

export interface UsageAnalyticsSummary {
  range: UsageRangeKey;
  totals: {
    requests: number;
    sessionsCount: number;
    inputTokens: number;
    outputTokens: number;
    reasoningTokens: number;
    cacheReadTokens: number;
    totalTokens: number;
    cacheHitRate: number | null;
    avgTokensPerSecond: number | null;
  };
  buckets: UsageDailyBucket[];
  byModel: UsageModelRow[];
  byPhase: UsagePhaseBreakdown[];
}

export interface ProjectSummary {
  id: string;
  name: string;
  folderPath: string | null;
  customInstructions: string;
  iconKind: ProjectIconKind;
  collapsed: boolean;
  sortOrder: number;
  createdAt: number;
  updatedAt: number;
}

export interface QueuedMessage {
  id: string;
  sessionId: string;
  content: string;
  createdAt: number;
}

export interface ConnectionConfig {
  id: string;
  name: string;
  presetId: VendorPresetId;
  protocol: ProviderProtocol;
  baseUrl: string;
  models: ModelDescriptor[];
  defaultModelId: string;
  requiresApiKey: boolean;
  hasApiKey: boolean;
  isLocal: boolean;
  enabled: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface ConnectionSaveInput {
  id?: string;
  name: string;
  presetId: VendorPresetId;
  protocol: ProviderProtocol;
  baseUrl: string;
  models: ModelDescriptor[];
  defaultModelId: string;
  requiresApiKey: boolean;
  apiKey?: string;
  clearApiKey?: boolean;
  enabled?: boolean;
}

export interface LocalModelStatus {
  connectionId: string;
  isLocal: boolean;
  online: boolean;
  modelDisplay?: string;
  contextTokens?: number;
  outputLimit?: number;
  supportedEfforts?: ReasoningEffort[];
  defaultEffort?: ReasoningEffort;
  checkedAt: number;
  message: string;
}

export interface ThinkingSegment {
  index: number;
  text: string;
  phase?: AgentPhase;
  modelLabel?: string;
  startedAt: number;
  endedAt?: number;
  durationMs: number;
  tokens: number;
}

export interface TurnUsage {
  inputTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  cacheReadTokens: number;
  cacheHitRate: number | null;
  promptMs: number | null;
  tokensPerSecond: number | null;
}

export type TurnRouteKind =
  | "direct_qa"
  | "math_reasoning"
  | "code_engineering"
  | "doc_publishing"
  | "research_multi"
  | "clarify_fallback";

export interface TurnRouteDecision {
  kind: TurnRouteKind;
  label: string;
  confidence: number;
  reason: string;
  rerouted?: boolean;
}

export interface PromptChainStageRecord {
  index: number;
  name: string;
  status: "running" | "passed" | "retrying" | "failed";
  attempts: number;
  outputSummary: string;
  validationNote?: string;
}

export interface QualityLoopRoundRecord {
  round: number;
  mode: "reflection" | "evaluator_optimizer";
  evaluatorLabel: string;
  passed: boolean;
  score: number;
  issues: string[];
  revisionSummary?: string;
  sympyNote?: string;
}

export interface QualityLoopTrace {
  mode: "reflection" | "evaluator_optimizer";
  status: "running" | "passed" | "capped";
  criteria: string[];
  rounds: QualityLoopRoundRecord[];
  unresolvedNote?: string;
}

export interface MultiAgentCollaborationTrace {
  mode: "parallel" | "sequential" | "collaborative";
  concurrency: number;
  waves: number;
  sharedBlackboard: Array<{
    role: SubagentRoleId;
    roleLabel: string;
    title: string;
    summary: string;
  }>;
  crossReviewSummary?: string;
  partialFailureNote?: string;
}

export interface MemoryTurnTrace {
  recalled: Array<{
    slug: string;
    name: string;
    scope: MemoryScope;
    type: MemoryEntryType;
    score: number;
  }>;
  saved: Array<{
    slug: string;
    name: string;
    scope: MemoryScope;
    deduplicated: boolean;
  }>;
}

export interface HitlDecisionRecord {
  id: string;
  toolName: ExecutableToolName;
  title: string;
  decision: ApprovalDecision | "timeout";
  feedback?: string;
  decidedAt: number;
}

export interface TurnPatternTrace {
  route?: TurnRouteDecision;
  planRevisions?: Array<{ revision: number; reason: string; updatedAt: number }>;
  promptChain?: PromptChainStageRecord[];
  qualityLoop?: QualityLoopTrace;
  multiAgent?: MultiAgentCollaborationTrace;
  memory?: MemoryTurnTrace;
  hitlDecisions?: HitlDecisionRecord[];
}

export interface ChatMessage {
  id: string;
  sessionId: string;
  parentId: string | null;
  role: "user" | "assistant";
  content: string;
  quotedText?: string;
  referencedFiles?: string[];
  referencedContextBlock?: string;
  attachments?: ChatAttachment[];
  reasoningRaw?: string;
  thinkingSegments: ThinkingSegment[];
  toolCalls: ToolCallRecord[];
  planHandoffs?: PlanHandoffRecord[];
  agentSteps?: AgentStepRecord[];
  workflowMode?: WorkflowMode;
  taskSteps?: TaskStepItem[];
  questionRecords?: CompletedQuestionRecord[];
  artifactIds?: string[];
  blindVerifications?: BlindVerificationRecord[];
  subagentRuns?: SubagentRunRecord[];
  patternTrace?: TurnPatternTrace;
  usage?: TurnUsage;
  connectionId?: string;
  modelId?: string;
  reasoningEffort?: ReasoningEffort;
  status: "streaming" | "completed" | "stopped" | "interrupted" | "error";
  steered?: boolean;
  /** 仅前端流式瞬态：模型正在生成参数、尚未开始执行的工具调用（不落库） */
  preparingTool?: { callId: string; toolName: string; startedAt: number };
  feedback?: "up" | "down" | null;
  errorText?: string;
  createdAt: number;
  updatedAt: number;
}

export type MemoryScope = "global" | "project";
export const MEMORY_ENTRY_TYPES = ["user", "feedback", "project", "reference"] as const;
export type MemoryEntryType = (typeof MEMORY_ENTRY_TYPES)[number];

export interface MemoryEntryItem {
  id: string;
  slug: string;
  scope: MemoryScope;
  type: MemoryEntryType;
  name: string;
  description: string;
  content: string;
  filePath: string;
  updatedAt: number;
}

export interface DiscoveredContextRuleItem {
  scope: "builtin" | "global" | "ancestor" | "workspace" | "local";
  label: string;
  filePath: string;
  preview: string;
  charCount: number;
}

export interface SessionSummary {
  id: string;
  title: string;
  connectionId: string;
  modelId: string;
  reasoningEffort: ReasoningEffort;
  dualModelEnabled: boolean;
  comboId: string | null;
  plannerConnectionId: string;
  plannerModelId: string;
  plannerReasoningEffort: ReasoningEffort;
  executorConnectionId: string;
  executorModelId: string;
  executorReasoningEffort: ReasoningEffort;
  projectId: string | null;
  permissionMode: PermissionMode;
  workflowMode: WorkflowMode;
  goalState: SessionGoalState | null;
  artifactCount: number;
  workspaceDir: string | null;
  effectiveWorkspaceDir: string | null;
  sandboxPath: string | null;
  sandboxBranch: string | null;
  sandboxBaseDir: string | null;
  pinned: boolean;
  sortOrder: number;
  draftText: string;
  activeLeafId: string | null;
  queuedCount: number;
  hasInterrupted: boolean;
  hasContextSummary?: boolean;
  isRunning: boolean;
  lastCompletedAt?: number | null;
  createdAt: number;
  updatedAt: number;
}

export interface SessionDetail {
  summary: SessionSummary;
  messages: ChatMessage[];
  allMessages: ChatMessage[];
  queuedMessages: QueuedMessage[];
  checkpoints: WorkspaceCheckpoint[];
  artifacts: WorkbenchArtifact[];
  pendingApproval: PendingToolApproval | null;
  pendingQuestion: PendingUserQuestion | null;
  contextSummary?: string | null;
  compactedUntilMessageId?: string | null;
}

export interface ConnectionTestResult {
  ok: boolean;
  latencyMs: number;
  message: string;
  detectedWindowTokens?: number;
  detectedModel?: string;
}

export interface AppUpdateCheckResult {
  hasUpdate: boolean;
  currentVersion: string;
  latestVersion: string;
  repo: string;
  releaseName?: string;
  releaseNotes?: string;
  releaseUrl?: string;
  downloadUrl?: string;
  checkedAt: number;
  statusText: string;
}

export interface AppUpdateInstallResult {
  ok: boolean;
  targetVersion: string;
  dryRun: boolean;
  restartRequired: boolean;
  message: string;
}

export interface SessionSearchHit {
  sessionId: string;
  sessionTitle: string;
  projectId: string | null;
  matchedIn: "title" | "message";
  snippet: string;
  updatedAt: number;
}

export interface GitChangedFileItem {
  relativePath: string;
  status: "modified" | "added" | "deleted" | "untracked" | "renamed";
  staged: boolean;
}

export interface GitWorkspaceStatus {
  isGitRepo: boolean;
  repoRoot: string;
  branch: string;
  ahead: number;
  behind: number;
  files: GitChangedFileItem[];
}

export interface CustomSlashCommandItem {
  name: string;
  description: string;
  argumentHint?: string;
  content: string;
  scope: "workspace" | "user";
  filePath: string;
}

export interface VoiceTranscribeResult {
  ok: boolean;
  transcript: string;
  engine: string;
  error?: string;
}

export type MainSurface = "chat" | "automations" | "extensions";
export type WorkbenchTab = "preview" | "browser" | "canvas" | "diff" | "plan" | "jobs";
export type SettingsTab = "general" | "appearance" | "memory" | "combos" | "connections" | "usage";

export interface DraftModelConfig {
  comboId: string | null;
  connectionId: string;
  modelId: string;
  reasoningEffort: ReasoningEffort;
  dualModelEnabled: boolean;
  plannerConnectionId: string;
  plannerModelId: string;
  plannerReasoningEffort: ReasoningEffort;
  executorConnectionId: string;
  executorModelId: string;
  executorReasoningEffort: ReasoningEffort;
}

export type InteractionTelemetryType =
  | "turn_completed"
  | "file_link_jump"
  | "inline_diff_toggle"
  | "review_panel_open"
  | "thinking_toggle"
  | "feedback_up"
  | "feedback_down";

export interface InteractionTelemetryInput {
  eventType: InteractionTelemetryType;
  sessionId?: string | null;
  messageId?: string | null;
  detail?: Record<string, unknown>;
}

export interface InteractionTelemetrySummary {
  rangeDays: number;
  totalEvents: number;
  completedTurns: number;
  avgTurnDurationMs: number | null;
  thinkingToggles: number;
  thinkingExpandRate: number | null;
  inlineDiffToggles: number;
  reviewPanelOpens: number;
  fileLinkJumps: number;
  feedbackUpCount: number;
  feedbackDownCount: number;
  eventsByType: Array<{ eventType: InteractionTelemetryType; count: number }>;
  recentEvents: Array<{
    id: string;
    eventType: InteractionTelemetryType;
    sessionId: string | null;
    messageId: string | null;
    detail: Record<string, unknown>;
    createdAt: number;
  }>;
}

