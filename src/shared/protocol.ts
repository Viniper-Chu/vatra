import type {
  ModelDescriptor,
  ProviderProtocol,
  ReasoningEffort,
  VendorPresetId,
} from "./model-presets";

export const VATRE_APP_VERSION = "0.0.1";

export type ThemeMode = "light" | "dark" | "system";
export type ChatFontScale = "compact" | "default" | "comfortable";
export type SidebarSortMode = "project" | "time" | "manual";
export type ProjectIconKind = "folder" | "math" | "code" | "book";
export type WorkflowMode = "default" | "plan" | "goal" | "grill";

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
  | "web_search"
  | "web_fetch"
  | "memory_manage"
  | "delegate_subagents"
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
}

export type ArtifactKind =
  | "markdown"
  | "latex"
  | "math-canvas"
  | "svg"
  | "plan"
  | "image"
  | "doc-bundle"
  | "ocr-repair";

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
  approvalStatus?: "draft" | "awaiting_approval" | "approved" | "completed";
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

export type ApprovalDecision = "approve_once" | "approve_session" | "deny";

export interface ToolCallRecord {
  id: string;
  name: ExecutableToolName;
  argsJson: string;
  title: string;
  target: string;
  filePath?: string;
  lineRange?: string;
  searchQuery?: string;
  diffStat?: { added: number; removed: number };
  riskLevel: "read" | "write" | "command" | "sensitive";
  status: "running" | "awaiting_approval" | "completed" | "denied" | "error";
  output?: string;
  isError?: boolean;
  checkpointId?: string;
  startedAt: number;
  endedAt?: number;
}

export interface AgentStepRecord {
  stepIndex: number;
  reasoning?: string;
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

export interface AppSettings {
  themeMode: ThemeMode;
  fontScale: ChatFontScale;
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

export type SubagentRoleId = "researcher" | "math_verifier" | "coder" | "reviewer";

export interface SubagentRunRecord {
  id: string;
  parentToolCallId: string;
  role: SubagentRoleId;
  roleLabel: string;
  title: string;
  task: string;
  modelLabel: string;
  readOnly: boolean;
  status: "queued" | "running" | "completed" | "error" | "stopped";
  toolCallCount: number;
  toolSummaries: string[];
  outputSummary: string;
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

export interface McpServerConfig {
  id: string;
  name: string;
  description: string;
  transport: McpTransport;
  builtinId?: "vatre-math-solver" | "vatre-question-bank" | "vatre-math-doc" | "vatre-shuyanqiao";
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

export interface ChatMessage {
  id: string;
  sessionId: string;
  parentId: string | null;
  role: "user" | "assistant";
  content: string;
  quotedText?: string;
  referencedFiles?: string[];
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
  usage?: TurnUsage;
  connectionId?: string;
  modelId?: string;
  reasoningEffort?: ReasoningEffort;
  status: "streaming" | "completed" | "stopped" | "interrupted" | "error";
  steered?: boolean;
  errorText?: string;
  createdAt: number;
  updatedAt: number;
}

export type MemoryScope = "global" | "project";
export type MemoryEntryType = "user" | "feedback" | "project" | "reference";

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
  scope: "global" | "ancestor" | "workspace" | "local";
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
  simulated?: boolean;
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

export const RPC_METHODS = [
  "bootstrap.load",
  "settings.update",
  "usage.query",
  "combos.save",
  "combos.delete",
  "automations.save",
  "automations.delete",
  "extensions.list",
  "extensions.toggleSkill",
  "extensions.readRule",
  "extensions.saveRuleOrSkill",
  "commands.list",
  "commands.save",
  "commands.delete",
  "mcp.save",
  "mcp.delete",
  "mcp.probe",
  "attachments.ingest",
  "voice.transcribe",
  "questionBank.search",
  "memory.list",
  "memory.save",
  "memory.delete",
  "connections.save",
  "connections.delete",
  "connections.test",
  "models.probeStatus",
  "projects.create",
  "projects.update",
  "projects.delete",
  "projects.reorder",
  "sessions.create",
  "sessions.get",
  "sessions.rename",
  "sessions.delete",
  "sessions.updateModel",
  "sessions.updateAccess",
  "sessions.updateWorkflow",
  "sessions.organize",
  "sessions.saveDraft",
  "sessions.search",
  "sessions.exportMarkdown",
  "sessions.exportPdf",
  "workspace.searchFiles",
  "workspace.fileAction",
  "git.status",
  "git.diff",
  "git.commit",
  "tools.respondApproval",
  "questions.respond",
  "checkpoints.preview",
  "checkpoints.restore",
  "artifacts.save",
  "artifacts.delete",
  "plans.approve",
  "sandbox.enable",
  "sandbox.inspect",
  "sandbox.resolve",
  "chat.send",
  "chat.stop",
  "chat.enqueue",
  "chat.updateQueue",
  "chat.steer",
  "chat.regenerate",
  "chat.editAndResend",
  "chat.switchBranch",
  "chat.resumeInterrupted",
  "chat.blindVerify",
  "chat.compact",
  "shuyanqiao.normalize",
  "shuyanqiao.applyRepair",
  "jobs.list",
  "jobs.kill",
  "automations.runNow",
  "automations.markRead",
  "automations.deleteRun",
  "app.checkUpdate",
  "app.installUpdate",
] as const;

export type RpcMethod = (typeof RPC_METHODS)[number];

export interface VatreRpcMap {
  "bootstrap.load": {
    params: { activeSessionId?: string };
    result: {
      settings: AppSettings;
      connections: ConnectionConfig[];
      modelCombos: ModelCombo[];
      automations: AutomationItem[];
      automationRuns: AutomationRunItem[];
      backgroundJobs: BackgroundJobItem[];
      projects: ProjectSummary[];
      sessions: SessionSummary[];
      activeSession: SessionDetail | null;
      modelStatuses: Record<string, LocalModelStatus>;
    };
  };
  "settings.update": {
    params: Partial<AppSettings>;
    result: AppSettings;
  };
  "usage.query": {
    params: { range: UsageRangeKey };
    result: UsageAnalyticsSummary;
  };
  "combos.save": {
    params: ModelComboSaveInput;
    result: {
      combo: ModelCombo;
      combos: ModelCombo[];
      settings: AppSettings;
      sessions: SessionSummary[];
    };
  };
  "combos.delete": {
    params: { id: string };
    result: {
      deletedId: string;
      combos: ModelCombo[];
      settings: AppSettings;
      sessions: SessionSummary[];
    };
  };
  "automations.save": {
    params: AutomationSaveInput;
    result: {
      automation: AutomationItem;
      automations: AutomationItem[];
    };
  };
  "automations.delete": {
    params: { id: string };
    result: {
      deletedId: string;
      automations: AutomationItem[];
    };
  };
  "extensions.list": {
    params: { workspaceDir?: string | null };
    result: {
      skills: DiscoveredSkillItem[];
      mcpServers: McpServerConfig[];
    };
  };
  "extensions.toggleSkill": {
    params: { skillPath: string; enabled: boolean; workspaceDir?: string | null };
    result: {
      skills: DiscoveredSkillItem[];
    };
  };
  "extensions.readRule": {
    params: { workspaceDir: string | null };
    result: {
      filePath: string | null;
      content: string;
      exists: boolean;
    };
  };
  "extensions.saveRuleOrSkill": {
    params: {
      targetKind: "rule" | "skill";
      workspaceDir: string;
      name?: string;
      description?: string;
      content: string;
    };
    result: {
      filePath: string;
      skills: DiscoveredSkillItem[];
    };
  };
  "mcp.save": {
    params: {
      id?: string;
      name: string;
      description?: string;
      transport: McpTransport;
      command?: string;
      args?: string[];
      url?: string;
      enabled: boolean;
    };
    result: {
      server: McpServerConfig;
      mcpServers: McpServerConfig[];
    };
  };
  "mcp.delete": {
    params: { id: string };
    result: {
      deletedId: string;
      mcpServers: McpServerConfig[];
    };
  };
  "mcp.probe": {
    params: { id: string; workspaceDir?: string | null };
    result: {
      ok: boolean;
      server: McpServerConfig;
      mcpServers: McpServerConfig[];
    };
  };
  "attachments.ingest": {
    params: { name: string; mimeType: string; base64Data: string };
    result: ChatAttachment;
  };
  "questionBank.search": {
    params: {
      query: string;
      sessionId?: string | null;
      workspaceDir?: string | null;
      limit?: number;
    };
    result: {
      hits: QuestionBankHit[];
      searchedDirs: string[];
    };
  };
  "memory.list": {
    params: { workspaceDir?: string | null; projectId?: string | null };
    result: {
      globalEntries: MemoryEntryItem[];
      projectEntries: MemoryEntryItem[];
      ruleFiles: DiscoveredContextRuleItem[];
      memoryRootDir: string;
      projectMemoryDir: string | null;
    };
  };
  "memory.save": {
    params: {
      scope: MemoryScope;
      workspaceDir?: string | null;
      projectId?: string | null;
      slug?: string;
      type: MemoryEntryType;
      name: string;
      description: string;
      content: string;
    };
    result: {
      entry: MemoryEntryItem;
      globalEntries: MemoryEntryItem[];
      projectEntries: MemoryEntryItem[];
    };
  };
  "memory.delete": {
    params: {
      scope: MemoryScope;
      slug: string;
      workspaceDir?: string | null;
      projectId?: string | null;
    };
    result: {
      deletedSlug: string;
      globalEntries: MemoryEntryItem[];
      projectEntries: MemoryEntryItem[];
    };
  };
  "connections.save": {
    params: ConnectionSaveInput;
    result: {
      connection: ConnectionConfig;
      modelStatus?: LocalModelStatus;
    };
  };
  "connections.delete": {
    params: { id: string };
    result: {
      deletedId: string;
      nextConnections: ConnectionConfig[];
    };
  };
  "connections.test": {
    params: { id?: string; draft?: ConnectionSaveInput };
    result: ConnectionTestResult;
  };
  "models.probeStatus": {
    params: { connectionId?: string };
    result: Record<string, LocalModelStatus>;
  };
  "projects.create": {
    params: {
      name: string;
      folderPath?: string | null;
      customInstructions?: string;
      iconKind?: ProjectIconKind;
    };
    result: ProjectSummary;
  };
  "projects.update": {
    params: {
      projectId: string;
      name?: string;
      folderPath?: string | null;
      collapsed?: boolean;
      customInstructions?: string;
      iconKind?: ProjectIconKind;
    };
    result: ProjectSummary;
  };
  "projects.delete": {
    params: { projectId: string };
    result: {
      deletedId: string;
      sessions: SessionSummary[];
    };
  };
  "projects.reorder": {
    params: { projectIds: string[] };
    result: ProjectSummary[];
  };
  "sessions.create": {
    params: {
      connectionId?: string;
      modelId?: string;
      reasoningEffort?: ReasoningEffort;
      dualModelEnabled?: boolean;
      comboId?: string | null;
      plannerConnectionId?: string;
      plannerModelId?: string;
      plannerReasoningEffort?: ReasoningEffort;
      executorConnectionId?: string;
      executorModelId?: string;
      executorReasoningEffort?: ReasoningEffort;
      projectId?: string | null;
      permissionMode?: PermissionMode;
      workspaceDir?: string | null;
    };
    result: SessionDetail;
  };
  "sessions.get": {
    params: { sessionId: string };
    result: SessionDetail;
  };
  "sessions.rename": {
    params: { sessionId: string; title: string };
    result: SessionSummary;
  };
  "sessions.delete": {
    params: { sessionId: string };
    result: { deletedId: string };
  };
  "sessions.updateModel": {
    params: {
      sessionId: string;
      connectionId?: string;
      modelId?: string;
      reasoningEffort?: ReasoningEffort;
      dualModelEnabled?: boolean;
      comboId?: string | null;
      plannerConnectionId?: string;
      plannerModelId?: string;
      plannerReasoningEffort?: ReasoningEffort;
      executorConnectionId?: string;
      executorModelId?: string;
      executorReasoningEffort?: ReasoningEffort;
    };
    result: SessionSummary;
  };
  "sessions.updateAccess": {
    params: {
      sessionId: string;
      permissionMode?: PermissionMode;
      workspaceDir?: string | null;
    };
    result: SessionSummary;
  };
  "sessions.updateWorkflow": {
    params: {
      sessionId: string;
      workflowMode: WorkflowMode;
      clearGoal?: boolean;
    };
    result: SessionSummary;
  };
  "sessions.organize": {
    params: {
      sessionId?: string;
      pinned?: boolean;
      projectId?: string | null;
      orderedSessionIds?: string[];
    };
    result: SessionSummary[];
  };
  "sessions.saveDraft": {
    params: { sessionId: string | null; draftText: string };
    result: { ok: true };
  };
  "workspace.searchFiles": {
    params: {
      sessionId?: string | null;
      projectId?: string | null;
      query: string;
      limit?: number;
    };
    result: {
      workspaceRoot: string | null;
      files: WorkspaceFileItem[];
    };
  };
  "workspace.fileAction": {
    params: {
      sessionId?: string | null;
      filePath: string;
      action: "preview" | "open" | "reveal";
    };
    result: {
      ok: boolean;
      absPath: string;
      name: string;
      ext: string;
      sizeBytes: number;
      fileKind: "image" | "svg" | "markdown" | "latex" | "code" | "pdf" | "docx" | "binary";
      previewDataUrl?: string;
      textContent?: string;
      pageCount?: number;
    };
  };
  "tools.respondApproval": {
    params: {
      sessionId: string;
      approvalId: string;
      decision: ApprovalDecision;
    };
    result: { ok: true };
  };
  "questions.respond": {
    params: {
      sessionId: string;
      questionRequestId: string;
      answers: UserQuestionAnswer[];
      skipped?: boolean;
    };
    result: {
      ok: true;
      record: CompletedQuestionRecord;
    };
  };
  "checkpoints.preview": {
    params: { checkpointId: string };
    result: CheckpointDetail;
  };
  "checkpoints.restore": {
    params: { checkpointId: string };
    result: {
      checkpoint: WorkspaceCheckpoint;
      restoredFiles: string[];
    };
  };
  "artifacts.save": {
    params: {
      sessionId: string;
      id?: string;
      messageId?: string | null;
      kind: ArtifactKind;
      title: string;
      content: string;
      meta?: WorkbenchArtifactMeta;
    };
    result: {
      artifact: WorkbenchArtifact;
      artifacts: WorkbenchArtifact[];
      summary: SessionSummary;
    };
  };
  "artifacts.delete": {
    params: {
      sessionId: string;
      artifactId: string;
    };
    result: {
      deletedId: string;
      artifacts: WorkbenchArtifact[];
      summary: SessionSummary;
    };
  };
  "plans.approve": {
    params: {
      sessionId: string;
      artifactId: string;
      note?: string;
    };
    result: {
      runId: string;
      sessionId: string;
      assistantMessageId: string;
      artifact: WorkbenchArtifact;
    };
  };
  "sandbox.enable": {
    params: { sessionId: string };
    result: {
      summary: SessionSummary;
      sandbox: SandboxStatusDetail;
    };
  };
  "sandbox.inspect": {
    params: { sessionId: string };
    result: SandboxStatusDetail;
  };
  "sandbox.resolve": {
    params: { sessionId: string; action: "apply" | "discard" };
    result: {
      summary: SessionSummary;
      appliedCheckpoint?: WorkspaceCheckpoint;
      appliedCount: number;
    };
  };
  "chat.send": {
    params: {
      sessionId: string;
      content: string;
      quotedText?: string;
      workflowMode?: WorkflowMode;
      attachments?: ChatAttachment[];
    };
    result: {
      runId: string;
      sessionId: string;
      assistantMessageId: string;
    };
  };
  "chat.stop": {
    params: { sessionId: string };
    result: { stopped: boolean };
  };
  "chat.enqueue": {
    params: { sessionId: string; content: string };
    result: QueuedMessage[];
  };
  "chat.updateQueue": {
    params: {
      sessionId: string;
      action: "remove" | "clear";
      queueItemId?: string;
    };
    result: QueuedMessage[];
  };
  "chat.steer": {
    params: {
      sessionId: string;
      content?: string;
      queueItemId?: string;
      quotedText?: string;
      workflowMode?: WorkflowMode;
      attachments?: ChatAttachment[];
    };
    result: {
      runId: string;
      sessionId: string;
      assistantMessageId: string;
    };
  };
  "chat.regenerate": {
    params: { sessionId: string; assistantMessageId: string };
    result: {
      runId: string;
      sessionId: string;
      assistantMessageId: string;
    };
  };
  "chat.editAndResend": {
    params: { sessionId: string; userMessageId: string; content: string };
    result: {
      runId: string;
      sessionId: string;
      assistantMessageId: string;
    };
  };
  "chat.switchBranch": {
    params: { sessionId: string; targetMessageId: string };
    result: SessionDetail;
  };
  "chat.resumeInterrupted": {
    params: { sessionId: string; assistantMessageId?: string };
    result: {
      runId: string;
      sessionId: string;
      assistantMessageId: string;
    };
  };
  "chat.blindVerify": {
    params: { sessionId: string; assistantMessageId: string };
    result: BlindVerificationRecord;
  };
  "chat.compact": {
    params: { sessionId: string; focusHint?: string };
    result: {
      ok: boolean;
      summaryText: string;
      compactedCount: number;
      session: SessionDetail;
    };
  };
  "sessions.search": {
    params: { query: string; limit?: number };
    result: { hits: SessionSearchHit[] };
  };
  "sessions.exportMarkdown": {
    params: { sessionId: string };
    result: {
      ok: boolean;
      filePath: string;
      markdown: string;
      artifact: WorkbenchArtifact;
    };
  };
  "sessions.exportPdf": {
    params: { sessionId: string };
    result: {
      ok: boolean;
      pdfPath: string;
      texPath?: string;
      pageCount: number;
      artifact: WorkbenchArtifact;
    };
  };
  "commands.list": {
    params: { workspaceDir?: string | null };
    result: { commands: CustomSlashCommandItem[] };
  };
  "commands.save": {
    params: {
      scope: "workspace" | "user";
      workspaceDir?: string | null;
      name: string;
      description?: string;
      argumentHint?: string;
      content: string;
    };
    result: { command: CustomSlashCommandItem; commands: CustomSlashCommandItem[] };
  };
  "commands.delete": {
    params: { scope: "workspace" | "user"; workspaceDir?: string | null; name: string };
    result: { deletedName: string; commands: CustomSlashCommandItem[] };
  };
  "voice.transcribe": {
    params: { wavBase64: string };
    result: VoiceTranscribeResult;
  };
  "git.status": {
    params: { sessionId?: string | null; workspaceDir?: string | null };
    result: GitWorkspaceStatus;
  };
  "git.diff": {
    params: { sessionId?: string | null; workspaceDir?: string | null; relativePath: string };
    result: { diff: string };
  };
  "git.commit": {
    params: { sessionId?: string | null; workspaceDir?: string | null; message: string; paths?: string[] };
    result: { ok: boolean; commitHash: string; summary: string; status: GitWorkspaceStatus };
  };
  "shuyanqiao.normalize": {
    params: { text: string; mode?: "text" | "formula" | "table"; endpointUrl?: string };
    result: {
      text: string;
      changed: boolean;
      counts: Record<string, number>;
      warnings: string[];
      source: "shuyanqiao" | "builtin";
    };
  };
  "shuyanqiao.applyRepair": {
    params: {
      sessionId: string;
      artifactId: string;
      repairedText: string;
      targetWriteback?: OcrRepairTargetWriteback;
    };
    result: {
      ok: boolean;
      artifact: WorkbenchArtifact;
      artifacts: WorkbenchArtifact[];
      writtenTarget?: string;
      checkpoint?: WorkspaceCheckpoint;
    };
  };
  "jobs.list": {
    params: { sessionId?: string | null };
    result: { jobs: BackgroundJobItem[] };
  };
  "jobs.kill": {
    params: { jobId: string };
    result: { ok: boolean; jobs: BackgroundJobItem[] };
  };
  "automations.runNow": {
    params: { id: string };
    result: {
      run: AutomationRunItem;
      automations: AutomationItem[];
      automationRuns: AutomationRunItem[];
      sessions: SessionSummary[];
    };
  };
  "automations.markRead": {
    params: { runId?: string; all?: boolean };
    result: { automationRuns: AutomationRunItem[] };
  };
  "automations.deleteRun": {
    params: { runId: string };
    result: { deletedId: string; automationRuns: AutomationRunItem[] };
  };
  "app.checkUpdate": {
    params: { simulateVersion?: string; apiBaseUrl?: string };
    result: AppUpdateCheckResult;
  };
  "app.installUpdate": {
    params: { downloadUrl: string; targetVersion: string; dryRun?: boolean };
    result: AppUpdateInstallResult;
  };
}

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
      type: "text.delta";
      sessionId: string;
      messageId: string;
      delta: string;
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

export interface VatreDesktopApi {
  rpc<M extends RpcMethod>(
    method: M,
    params: VatreRpcMap[M]["params"],
  ): Promise<VatreRpcMap[M]["result"]>;
  subscribeStream(
    sessionId: string,
    onEvent: (event: ChatStreamEvent) => void,
  ): () => void;
  setNativeTheme(mode: ThemeMode): Promise<void>;
  pickDirectory(): Promise<string | null>;
}
