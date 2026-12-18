import type {
  ReasoningEffort,
} from "../model-presets";
import type {
  ProjectIconKind,
  WorkflowMode,
  PermissionMode,
  ChatAttachment,
  UserQuestionAnswer,
  CompletedQuestionRecord,
  ArtifactKind,
  OcrRepairTargetWriteback,
  WorkbenchArtifactMeta,
  WorkbenchArtifact,
  ApprovalDecision,
  WorkspaceFileItem,
  WorkspaceCheckpoint,
  CheckpointDetail,
  SandboxStatusDetail,
  AppSettings,
  ModelCombo,
  ModelComboSaveInput,
  BackgroundJobItem,
  AutomationItem,
  AutomationSaveInput,
  AutomationRunItem,
  DiscoveredSkillItem,
  McpTransport,
  McpServerConfig,
  QuestionBankHit,
  BlindVerificationRecord,
  UsageRangeKey,
  UsageAnalyticsSummary,
  ProjectSummary,
  QueuedMessage,
  ConnectionConfig,
  ConnectionSaveInput,
  LocalModelStatus,
  MemoryScope,
  MemoryEntryType,
  MemoryEntryItem,
  DiscoveredContextRuleItem,
  SessionSummary,
  SessionDetail,
  ConnectionTestResult,
  AppUpdateCheckResult,
  AppUpdateInstallResult,
  SessionSearchHit,
  GitWorkspaceStatus,
  InteractionTelemetryInput,
  InteractionTelemetrySummary,
  CustomSlashCommandItem,
  VoiceTranscribeResult,
} from "./domain-types";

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
  "chat.stopSubagent",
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
  "telemetry.record",
  "telemetry.summary",
] as const;

export type RpcMethod = (typeof RPC_METHODS)[number];
/** 前端回调/后端实现引用 RPC 形状时一律由契约派生，禁止手抄字段。 */
export type RpcParams<M extends RpcMethod> = VatraRpcMap[M]["params"];
export type RpcResult<M extends RpcMethod> = VatraRpcMap[M]["result"];

export interface VatraRpcMap {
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
      focusLineRange?: string;
      previewDataUrl?: string;
      previewPages?: Array<{ page: number; dataUrl: string }>;
      textContent?: string;
      pageCount?: number;
    };
  };
  "tools.respondApproval": {
    params: {
      sessionId: string;
      approvalId: string;
      decision: ApprovalDecision;
      feedback?: string;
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
  "chat.stopSubagent": {
    params: { sessionId: string; subagentId: string };
    result: { stopped: boolean };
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
    params: { apiBaseUrl?: string };
    result: AppUpdateCheckResult;
  };
  "app.installUpdate": {
    params: { downloadUrl: string; targetVersion: string; dryRun?: boolean };
    result: AppUpdateInstallResult;
  };
  "telemetry.record": {
    params: InteractionTelemetryInput;
    result: { ok: true; feedback?: "up" | "down" | null };
  };
  "telemetry.summary": {
    params: { rangeDays?: number };
    result: InteractionTelemetrySummary;
  };
}

