import { normalizeChatWidthMode, normalizeMotionPreference, normalizeReplyFontFamily, normalizeResponseStyle } from "../shared/protocol";
import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { resolveBranchView } from "../shared/branch-tree";
import { safeJsonParse } from "../shared/path-utils";
import type { ReasoningEffort } from "../shared/model-presets";
import {
  type AppSettings,
  type ArtifactKind,
  type AutomationItem,
  type AutomationRunItem,
  type BlindVerificationRecord,
  type ChatMessage,
  type ConnectionConfig,
  type ConnectionSaveInput,
  type InteractionTelemetryInput,
  type InteractionTelemetrySummary,
  type McpServerConfig,
  type ModelCombo,
  type PermissionMode,
  type ProjectIconKind,
  type ProjectSummary,
  type QueuedMessage,
  type SessionDetail,
  type SessionGoalState,
  type SessionSearchHit,
  type SessionSummary,
  type SubagentRunRecord,
  type ThemeMode,
  type TurnPatternTrace,
  type UsageAnalyticsSummary,
  type UsageRangeKey,
  type WorkbenchArtifact,
  type WorkbenchArtifactMeta,
  type WorkflowMode,
  type WorkspaceCheckpoint,
} from "../shared/protocol";
import {
  deleteAutomationRunSql,
  deleteAutomationSql,
  deleteMcpServerSql,
  deleteModelComboSql,
  getAutomationSql,
  getMcpServerSql,
  getModelComboSql,
  insertAutomationRunSql,
  listAutomationRunsSql,
  listAutomationsSql,
  listDisabledSkillPathsSql,
  listMcpServersSql,
  listModelCombosSql,
  markAutomationRunsReadSql,
  setSkillEnabledSql,
  updateAutomationRunSql,
  updateAutomationRuntimeSql,
  upsertAutomationSql,
  upsertMcpServerSql,
  upsertModelComboSql,
} from "./db/automation-and-mcp-repo";
import {
  normalizeArtifactKind,
  normalizeEffort,
  normalizeFontScale,
  normalizePermissionMode,
  normalizeProjectIconKind,
  normalizeSidebarWidth,
  normalizeSortMode,
  normalizeWorkflowMode,
  rowToArtifact,
  rowToConnection,
  rowToMessage,
  rowToProject,
  rowToQueuedMessage,
  rowToSessionSummary,
} from "./db/row-mappers";
import { ensureDatabaseDefaults, migrateSchema } from "./db/schema-migrations";
import { queryInteractionTelemetrySummarySql, recordInteractionTelemetrySql } from "./telemetry-store";
import {
  getCheckpointDetailSql,
  listCheckpointsSql,
  markCheckpointRevertedSql,
  queryUsageAnalyticsSql,
  recordUsageEventSql,
  searchSessionsSql,
  upsertCheckpointSql,
} from "./db/usage-and-checkpoints";

export interface VatraDatabaseOptions {
  dbPath: string;
}

export interface InterruptedBootRecord {
  sessionId: string;
  assistantMessageId: string;
}

export function defaultDataDir(appName = "Vatra"): string {
  if (process.platform === "darwin") {
    return join(process.env.HOME || "", "Library", "Application Support", appName);
  }
  return join(process.env.APPDATA || process.env.HOME || ".", appName);
}

export class VatraDatabase {
  readonly db: DatabaseSync;
  readonly dbPath: string;
  readonly dataDir: string;
  readonly interruptedOnBoot: InterruptedBootRecord[] = [];

  constructor(options: VatraDatabaseOptions) {
    this.dbPath = options.dbPath;
    this.dataDir = dirname(options.dbPath);
    mkdirSync(this.dataDir, { recursive: true });
    this.db = new DatabaseSync(options.dbPath);
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec("PRAGMA foreign_keys = ON;");
    this.db.exec("PRAGMA synchronous = NORMAL;");
    migrateSchema(this.db, this.interruptedOnBoot);
    ensureDatabaseDefaults(this.db);
  }

  close(): void {
    this.db.close();
  }

  getSettings(): AppSettings {
    const row = this.db
      .prepare(
        `SELECT theme_mode, subagent_access, response_style, font_scale, reply_font_family, chat_width_mode, reduce_motion, sidebar_collapsed, sidebar_width, sidebar_sort_mode, new_session_draft, default_permission_mode,
                default_dual_model_enabled, default_combo_id, default_planner_connection_id, default_planner_model_id, default_planner_effort,
                default_executor_connection_id, default_executor_model_id, default_executor_effort, question_bank_dirs_json, update_repo
         FROM settings WHERE id = 1`,
      )
      .get() as Record<string, unknown>;
    return {
      themeMode: (row?.theme_mode as ThemeMode) || "system",
      subagentAccess: row?.subagent_access === "read_only" ? "read_only" : "inherit",
      responseStyle: normalizeResponseStyle(row?.response_style),
      fontScale: normalizeFontScale(row?.font_scale),
      replyFontFamily: normalizeReplyFontFamily(row?.reply_font_family),
      chatWidthMode: normalizeChatWidthMode(row?.chat_width_mode),
      reduceMotion: normalizeMotionPreference(row?.reduce_motion),
      sidebarCollapsed: Boolean(row?.sidebar_collapsed),
      sidebarWidth: normalizeSidebarWidth(row?.sidebar_width),
      sidebarSortMode: normalizeSortMode(row?.sidebar_sort_mode),
      newSessionDraft: row?.new_session_draft == null ? "" : String(row.new_session_draft),
      defaultPermissionMode: normalizePermissionMode(row?.default_permission_mode),
      defaultDualModelEnabled: Boolean(row?.default_dual_model_enabled),
      defaultComboId: row?.default_combo_id == null ? null : String(row.default_combo_id),
      defaultPlannerConnectionId: String(row?.default_planner_connection_id || "conn-deepseek"),
      defaultPlannerModelId: String(row?.default_planner_model_id || "deepseek-flash"),
      defaultPlannerEffort: normalizeEffort(row?.default_planner_effort, "high"),
      defaultExecutorConnectionId: String(row?.default_executor_connection_id || "conn-deepseek"),
      defaultExecutorModelId: String(row?.default_executor_model_id || "deepseek-flash"),
      defaultExecutorEffort: normalizeEffort(row?.default_executor_effort, "low"),
      questionBankDirs: safeJsonParse<string[]>(row?.question_bank_dirs_json, []).filter(
        (x) => typeof x === "string" && x.trim().length > 0,
      ),
      updateRepo: row?.update_repo == null ? "Viniper-Chu/vatra" : String(row.update_repo).trim() || "Viniper-Chu/vatra",
    };
  }

  updateSettings(patch: Partial<AppSettings>): AppSettings {
    const current = this.getSettings();
    const next: AppSettings = {
      themeMode: patch.themeMode ?? current.themeMode,
      subagentAccess: patch.subagentAccess === "read_only" || patch.subagentAccess === "inherit"
        ? patch.subagentAccess : current.subagentAccess,
      responseStyle: normalizeResponseStyle(patch.responseStyle ?? current.responseStyle),
      fontScale: patch.fontScale ? normalizeFontScale(patch.fontScale) : current.fontScale,
      replyFontFamily: normalizeReplyFontFamily(patch.replyFontFamily ?? current.replyFontFamily),
      chatWidthMode: normalizeChatWidthMode(patch.chatWidthMode ?? current.chatWidthMode),
      reduceMotion: normalizeMotionPreference(patch.reduceMotion ?? current.reduceMotion),
      sidebarCollapsed: patch.sidebarCollapsed ?? current.sidebarCollapsed,
      sidebarWidth:
        patch.sidebarWidth !== undefined ? normalizeSidebarWidth(patch.sidebarWidth) : current.sidebarWidth,
      sidebarSortMode: patch.sidebarSortMode ? normalizeSortMode(patch.sidebarSortMode) : current.sidebarSortMode,
      newSessionDraft: patch.newSessionDraft ?? current.newSessionDraft,
      defaultPermissionMode: patch.defaultPermissionMode
        ? normalizePermissionMode(patch.defaultPermissionMode)
        : current.defaultPermissionMode,
      defaultDualModelEnabled: patch.defaultDualModelEnabled ?? current.defaultDualModelEnabled,
      defaultComboId: patch.defaultComboId !== undefined ? patch.defaultComboId : current.defaultComboId,
      defaultPlannerConnectionId: patch.defaultPlannerConnectionId ?? current.defaultPlannerConnectionId,
      defaultPlannerModelId: patch.defaultPlannerModelId ?? current.defaultPlannerModelId,
      defaultPlannerEffort: patch.defaultPlannerEffort
        ? normalizeEffort(patch.defaultPlannerEffort, current.defaultPlannerEffort)
        : current.defaultPlannerEffort,
      defaultExecutorConnectionId: patch.defaultExecutorConnectionId ?? current.defaultExecutorConnectionId,
      defaultExecutorModelId: patch.defaultExecutorModelId ?? current.defaultExecutorModelId,
      defaultExecutorEffort: patch.defaultExecutorEffort
        ? normalizeEffort(patch.defaultExecutorEffort, current.defaultExecutorEffort)
        : current.defaultExecutorEffort,
      questionBankDirs: Array.isArray(patch.questionBankDirs)
        ? [...new Set(patch.questionBankDirs.map((d) => d.trim()).filter(Boolean))]
        : current.questionBankDirs,
      updateRepo: patch.updateRepo !== undefined ? patch.updateRepo.trim() || "Viniper-Chu/vatra" : current.updateRepo,
    };
    this.db
      .prepare(
        `UPDATE settings SET
           theme_mode = ?, subagent_access = ?, response_style = ?, font_scale = ?, reply_font_family = ?, chat_width_mode = ?, reduce_motion = ?, sidebar_collapsed = ?, sidebar_width = ?, sidebar_sort_mode = ?, new_session_draft = ?, default_permission_mode = ?,
           default_dual_model_enabled = ?, default_combo_id = ?, default_planner_connection_id = ?, default_planner_model_id = ?, default_planner_effort = ?,
           default_executor_connection_id = ?, default_executor_model_id = ?, default_executor_effort = ?, question_bank_dirs_json = ?, update_repo = ?
         WHERE id = 1`,
      )
      .run(
        next.themeMode,
        next.subagentAccess,
        next.responseStyle,
        next.fontScale,
        next.replyFontFamily,
        next.chatWidthMode,
        next.reduceMotion,
        next.sidebarCollapsed ? 1 : 0,
        next.sidebarWidth,
        next.sidebarSortMode,
        next.newSessionDraft,
        next.defaultPermissionMode,
        next.defaultDualModelEnabled ? 1 : 0,
        next.defaultComboId,
        next.defaultPlannerConnectionId,
        next.defaultPlannerModelId,
        next.defaultPlannerEffort,
        next.defaultExecutorConnectionId,
        next.defaultExecutorModelId,
        next.defaultExecutorEffort,
        JSON.stringify(next.questionBankDirs),
        next.updateRepo,
      );

    const syncClauses: string[] = [];
    const syncValues: Array<string | number | null> = [];
    if (patch.defaultDualModelEnabled !== undefined) {
      syncClauses.push("dual_model_enabled = ?");
      syncValues.push(next.defaultDualModelEnabled ? 1 : 0);
    }
    if (patch.defaultComboId !== undefined) {
      syncClauses.push("combo_id = ?");
      syncValues.push(next.defaultComboId);
    }
    if (patch.defaultPlannerConnectionId !== undefined) {
      syncClauses.push("planner_connection_id = ?");
      syncValues.push(next.defaultPlannerConnectionId);
    }
    if (patch.defaultPlannerModelId !== undefined) {
      syncClauses.push("planner_model_id = ?");
      syncValues.push(next.defaultPlannerModelId);
    }
    if (patch.defaultPlannerEffort !== undefined) {
      syncClauses.push("planner_reasoning_effort = ?");
      syncValues.push(next.defaultPlannerEffort);
    }
    if (patch.defaultExecutorConnectionId !== undefined) {
      syncClauses.push("executor_connection_id = ?");
      syncValues.push(next.defaultExecutorConnectionId);
    }
    if (patch.defaultExecutorModelId !== undefined) {
      syncClauses.push("executor_model_id = ?");
      syncValues.push(next.defaultExecutorModelId);
    }
    if (patch.defaultExecutorEffort !== undefined) {
      syncClauses.push("executor_reasoning_effort = ?");
      syncValues.push(next.defaultExecutorEffort);
    }
    if (syncClauses.length > 0) {
      this.db.prepare(`UPDATE sessions SET ${syncClauses.join(", ")}`).run(...syncValues);
    }

    return next;
  }

  // ---- 自定义规划/执行模型组合管理 ----

  listModelCombos(): ModelCombo[] {
    return listModelCombosSql(this.db);
  }
  getModelCombo(id: string): ModelCombo | undefined {
    return getModelComboSql(this.db, id);
  }
  upsertModelCombo(params: Parameters<typeof upsertModelComboSql>[1]): ModelCombo {
    const combo = upsertModelComboSql(this.db, params);
    if (params.setAsDefault) {
      this.updateSettings({
        defaultDualModelEnabled: true,
        defaultComboId: params.id,
        defaultPlannerConnectionId: params.plannerConnectionId,
        defaultPlannerModelId: params.plannerModelId,
        defaultPlannerEffort: params.plannerEffort,
        defaultExecutorConnectionId: params.executorConnectionId,
        defaultExecutorModelId: params.executorModelId,
        defaultExecutorEffort: params.executorEffort,
      });
    }
    return combo;
  }
  deleteModelCombo(id: string): void {
    deleteModelComboSql(this.db, id);
  }
  listAutomations(): AutomationItem[] {
    return listAutomationsSql(this.db);
  }
  getAutomation(id: string): AutomationItem | undefined {
    return getAutomationSql(this.db, id);
  }
  upsertAutomation(params: Parameters<typeof upsertAutomationSql>[1]): AutomationItem {
    return upsertAutomationSql(this.db, params);
  }
  updateAutomationRuntime(id: string, patch: Parameters<typeof updateAutomationRuntimeSql>[2]): void {
    updateAutomationRuntimeSql(this.db, id, patch);
  }
  deleteAutomation(id: string): void {
    deleteAutomationSql(this.db, id);
  }
  listAutomationRuns(limit = 60): AutomationRunItem[] {
    return listAutomationRunsSql(this.db, limit);
  }
  insertAutomationRun(run: AutomationRunItem): AutomationRunItem {
    return insertAutomationRunSql(this.db, run);
  }
  updateAutomationRun(id: string, patch: Parameters<typeof updateAutomationRunSql>[2]): void {
    updateAutomationRunSql(this.db, id, patch);
  }
  markAutomationRunsRead(opts: { runId?: string; all?: boolean }): AutomationRunItem[] {
    return markAutomationRunsReadSql(this.db, opts);
  }
  deleteAutomationRun(runId: string): boolean {
    return deleteAutomationRunSql(this.db, runId);
  }
  listDisabledSkillPaths(): string[] {
    return listDisabledSkillPathsSql(this.db);
  }
  setSkillEnabled(skillPath: string, enabled: boolean): string[] {
    return setSkillEnabledSql(this.db, skillPath, enabled);
  }
  listMcpServers(): McpServerConfig[] {
    return listMcpServersSql(this.db);
  }
  getMcpServer(id: string): McpServerConfig | undefined {
    return getMcpServerSql(this.db, id);
  }
  upsertMcpServer(input: Parameters<typeof upsertMcpServerSql>[1]): McpServerConfig {
    return upsertMcpServerSql(this.db, input);
  }
  deleteMcpServer(id: string): boolean {
    return deleteMcpServerSql(this.db, id);
  }

  listConnections(): ConnectionConfig[] {
    const rows = this.db
      .prepare("SELECT * FROM connections ORDER BY is_local DESC, created_at ASC")
      .all() as Array<Record<string, unknown>>;
    return rows.map(rowToConnection);
  }

  getConnection(id: string): ConnectionConfig | undefined {
    const row = this.db.prepare("SELECT * FROM connections WHERE id = ?").get(id) as Record<string, unknown> | undefined;
    return row ? rowToConnection(row) : undefined;
  }

  upsertConnection(input: ConnectionSaveInput, id: string, isLocal: boolean, hasApiKey: boolean): ConnectionConfig {
    const now = Date.now();
    const existing = this.getConnection(id);
    const modelsJson = JSON.stringify(input.models);
    if (existing) {
      this.db
        .prepare(`
          UPDATE connections SET
            name = ?, preset_id = ?, protocol = ?, base_url = ?, models_json = ?,
            default_model_id = ?, requires_api_key = ?, has_api_key = ?, is_local = ?,
            enabled = ?, updated_at = ?
          WHERE id = ?
        `)
        .run(
          input.name,
          input.presetId,
          input.protocol,
          input.baseUrl,
          modelsJson,
          input.defaultModelId,
          input.requiresApiKey ? 1 : 0,
          hasApiKey ? 1 : 0,
          isLocal ? 1 : 0,
          input.enabled === false ? 0 : 1,
          now,
          id,
        );
    } else {
      this.db
        .prepare(`
          INSERT INTO connections (
            id, name, preset_id, protocol, base_url, models_json, default_model_id,
            requires_api_key, has_api_key, is_local, enabled, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `)
        .run(
          id,
          input.name,
          input.presetId,
          input.protocol,
          input.baseUrl,
          modelsJson,
          input.defaultModelId,
          input.requiresApiKey ? 1 : 0,
          hasApiKey ? 1 : 0,
          isLocal ? 1 : 0,
          input.enabled === false ? 0 : 1,
          now,
          now,
        );
    }
    return this.getConnection(id)!;
  }

  deleteConnection(id: string): void {
    this.db.prepare("DELETE FROM connections WHERE id = ?").run(id);
  }

  // ---- 项目分组与专属规范管理 ----

  listProjects(): ProjectSummary[] {
    const rows = this.db
      .prepare("SELECT * FROM projects ORDER BY sort_order ASC, created_at ASC")
      .all() as Array<Record<string, unknown>>;
    return rows.map(rowToProject);
  }

  getProject(projectId: string): ProjectSummary | undefined {
    const row = this.db.prepare("SELECT * FROM projects WHERE id = ?").get(projectId) as
      | Record<string, unknown>
      | undefined;
    return row ? rowToProject(row) : undefined;
  }

  createProject(params: {
    id: string;
    name: string;
    folderPath?: string | null;
    customInstructions?: string;
    iconKind?: ProjectIconKind;
  }): ProjectSummary {
    const now = Date.now();
    const maxRow = this.db.prepare("SELECT MAX(sort_order) AS maxOrder FROM projects").get() as {
      maxOrder: number | null;
    };
    const nextOrder = typeof maxRow?.maxOrder === "number" ? maxRow.maxOrder + 10 : 0;
    this.db
      .prepare(`
        INSERT INTO projects (id, name, folder_path, custom_instructions, icon_kind, collapsed, sort_order, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?)
      `)
      .run(
        params.id,
        params.name,
        params.folderPath ?? null,
        params.customInstructions ?? "",
        normalizeProjectIconKind(params.iconKind),
        nextOrder,
        now,
        now,
      );
    return this.getProject(params.id)!;
  }

  updateProject(
    projectId: string,
    patch: {
      name?: string;
      folderPath?: string | null;
      collapsed?: boolean;
      customInstructions?: string;
      iconKind?: ProjectIconKind;
    },
  ): ProjectSummary | undefined {
    const existing = this.getProject(projectId);
    if (!existing) return undefined;
    const now = Date.now();
    this.db
      .prepare(`
        UPDATE projects SET name = ?, folder_path = ?, custom_instructions = ?, icon_kind = ?, collapsed = ?, updated_at = ?
        WHERE id = ?
      `)
      .run(
        patch.name !== undefined ? patch.name : existing.name,
        patch.folderPath !== undefined ? patch.folderPath : existing.folderPath,
        patch.customInstructions !== undefined ? patch.customInstructions : existing.customInstructions,
        patch.iconKind !== undefined ? normalizeProjectIconKind(patch.iconKind) : existing.iconKind,
        patch.collapsed !== undefined ? (patch.collapsed ? 1 : 0) : existing.collapsed ? 1 : 0,
        now,
        projectId,
      );
    return this.getProject(projectId);
  }

  deleteProject(projectId: string): void {
    this.db.exec("BEGIN");
    try {
      this.db.prepare("UPDATE sessions SET project_id = NULL WHERE project_id = ?").run(projectId);
      this.db.prepare("DELETE FROM projects WHERE id = ?").run(projectId);
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  reorderProjects(projectIds: string[]): ProjectSummary[] {
    if (projectIds.length > 0) {
      const stmt = this.db.prepare("UPDATE projects SET sort_order = ? WHERE id = ?");
      this.db.exec("BEGIN");
      try {
        projectIds.forEach((pid, idx) => stmt.run(idx * 10, pid));
        this.db.exec("COMMIT");
      } catch (err) {
        this.db.exec("ROLLBACK");
        throw err;
      }
    }
    return this.listProjects();
  }

  // ---- 会话组织、权限/目录、草稿与查询 ----

  private getProjectFolderMap(): Map<string, string | null> {
    const rows = this.db.prepare("SELECT id, folder_path FROM projects").all() as Array<{
      id: string;
      folder_path: string | null;
    }>;
    return new Map(rows.map((r) => [r.id, r.folder_path ?? null]));
  }

  private getSessionMetaMaps(): {
    queuedCountBySession: Map<string, number>;
    interruptedBySession: Map<string, boolean>;
    artifactCountBySession: Map<string, number>;
    lastCompletedAtBySession: Map<string, number>;
    projectFolders: Map<string, string | null>;
  } {
    const queueRows = this.db
      .prepare("SELECT session_id, COUNT(*) AS cnt FROM queued_messages GROUP BY session_id")
      .all() as Array<{ session_id: string; cnt: number }>;
    const queuedCountBySession = new Map<string, number>();
    for (const r of queueRows) {
      queuedCountBySession.set(r.session_id, Number(r.cnt));
    }

    const intRows = this.db
      .prepare("SELECT DISTINCT session_id FROM messages WHERE status = 'interrupted'")
      .all() as Array<{ session_id: string }>;
    const interruptedBySession = new Map<string, boolean>();
    for (const r of intRows) {
      interruptedBySession.set(r.session_id, true);
    }

    const artRows = this.db
      .prepare("SELECT session_id, COUNT(*) AS cnt FROM session_artifacts GROUP BY session_id")
      .all() as Array<{ session_id: string; cnt: number }>;
    const artifactCountBySession = new Map<string, number>();
    for (const r of artRows) {
      artifactCountBySession.set(r.session_id, Number(r.cnt));
    }

    const completedRows = this.db
      .prepare(
        "SELECT session_id, MAX(updated_at) AS ts FROM messages WHERE role = 'assistant' AND status IN ('completed', 'stopped') GROUP BY session_id",
      )
      .all() as Array<{ session_id: string; ts: number | null }>;
    const lastCompletedAtBySession = new Map<string, number>();
    for (const r of completedRows) {
      const ts = Number(r.ts);
      if (Number.isFinite(ts) && ts > 0) {
        lastCompletedAtBySession.set(r.session_id, ts);
      }
    }

    return {
      queuedCountBySession,
      interruptedBySession,
      artifactCountBySession,
      lastCompletedAtBySession,
      projectFolders: this.getProjectFolderMap(),
    };
  }

  listSessions(runningSessionIds: ReadonlySet<string>): SessionSummary[] {
    const rows = this.db
      .prepare("SELECT * FROM sessions ORDER BY pinned DESC, sort_order ASC, updated_at DESC, created_at DESC")
      .all() as Array<Record<string, unknown>>;
    const {
      queuedCountBySession,
      interruptedBySession,
      artifactCountBySession,
      lastCompletedAtBySession,
      projectFolders,
    } = this.getSessionMetaMaps();
    return rows.map((row) => {
      const id = String(row.id);
      const pid = row.project_id == null ? null : String(row.project_id);
      return rowToSessionSummary(
        row,
        runningSessionIds,
        queuedCountBySession.get(id) ?? 0,
        interruptedBySession.get(id) ?? false,
        artifactCountBySession.get(id) ?? 0,
        pid ? (projectFolders.get(pid) ?? null) : null,
        lastCompletedAtBySession.get(id) ?? null,
      );
    });
  }

  getSessionSummary(sessionId: string, runningSessionIds: ReadonlySet<string>): SessionSummary | undefined {
    const row = this.db.prepare("SELECT * FROM sessions WHERE id = ?").get(sessionId) as
      | Record<string, unknown>
      | undefined;
    if (!row) return undefined;
    const qRow = this.db
      .prepare("SELECT COUNT(*) AS cnt FROM queued_messages WHERE session_id = ?")
      .get(sessionId) as { cnt: number };
    const iRow = this.db
      .prepare("SELECT 1 AS hit FROM messages WHERE session_id = ? AND status = 'interrupted' LIMIT 1")
      .get(sessionId) as { hit?: number } | undefined;
    const aRow = this.db
      .prepare("SELECT COUNT(*) AS cnt FROM session_artifacts WHERE session_id = ?")
      .get(sessionId) as { cnt: number };
    const cRow = this.db
      .prepare(
        "SELECT MAX(updated_at) AS ts FROM messages WHERE session_id = ? AND role = 'assistant' AND status IN ('completed', 'stopped')",
      )
      .get(sessionId) as { ts?: number | null } | undefined;
    const pid = row.project_id == null ? null : String(row.project_id);
    const projectFolder = pid ? (this.getProject(pid)?.folderPath ?? null) : null;
    const lastCompletedTs = cRow?.ts != null ? Number(cRow.ts) : 0;
    return rowToSessionSummary(
      row,
      runningSessionIds,
      Number(qRow?.cnt ?? 0),
      Boolean(iRow?.hit),
      Number(aRow?.cnt ?? 0),
      projectFolder,
      Number.isFinite(lastCompletedTs) && lastCompletedTs > 0 ? lastCompletedTs : null,
    );
  }

  createSession(params: {
    id: string;
    title: string;
    connectionId: string;
    modelId: string;
    reasoningEffort: ReasoningEffort;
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
  }): SessionSummary {
    const now = Date.now();
    const minRow = this.db.prepare("SELECT MIN(sort_order) AS minOrder FROM sessions").get() as {
      minOrder: number | null;
    };
    const nextSortOrder = typeof minRow?.minOrder === "number" ? minRow.minOrder - 10 : 0;
    const settings = this.getSettings();
    const perm = params.permissionMode ?? settings.defaultPermissionMode;
    const dualModelEnabled = params.dualModelEnabled ?? settings.defaultDualModelEnabled;
    const comboId = params.comboId !== undefined ? params.comboId : settings.defaultComboId;
    const plannerConnectionId = params.plannerConnectionId ?? params.connectionId;
    const plannerModelId = params.plannerModelId ?? params.modelId;
    const plannerReasoningEffort = params.plannerReasoningEffort ?? settings.defaultPlannerEffort;
    const executorConnectionId = params.executorConnectionId ?? params.connectionId;
    const executorModelId = params.executorModelId ?? params.modelId;
    const executorReasoningEffort = params.executorReasoningEffort ?? params.reasoningEffort;

    this.db
      .prepare(`
        INSERT INTO sessions (
          id, title, connection_id, model_id, reasoning_effort,
          dual_model_enabled, combo_id, planner_connection_id, planner_model_id, planner_reasoning_effort,
          executor_connection_id, executor_model_id, executor_reasoning_effort,
          project_id, permission_mode, workspace_dir,
          sandbox_path, sandbox_branch, sandbox_base_dir,
          pinned, sort_order, draft_text, active_leaf_id,
          created_at, updated_at
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, 0, ?, '', NULL, ?, ?)
      `)
      .run(
        params.id,
        params.title,
        params.connectionId,
        params.modelId,
        params.reasoningEffort,
        dualModelEnabled ? 1 : 0,
        comboId,
        plannerConnectionId,
        plannerModelId,
        plannerReasoningEffort,
        executorConnectionId,
        executorModelId,
        executorReasoningEffort,
        params.projectId ?? null,
        perm,
        params.workspaceDir ?? null,
        nextSortOrder,
        now,
        now,
      );
    return this.getSessionSummary(params.id, new Set())!;
  }

  renameSession(sessionId: string, title: string, runningSessionIds: ReadonlySet<string>): SessionSummary | undefined {
    const now = Date.now();
    this.db.prepare("UPDATE sessions SET title = ?, updated_at = ? WHERE id = ?").run(title, now, sessionId);
    return this.getSessionSummary(sessionId, runningSessionIds);
  }

  saveSessionCompaction(
    sessionId: string,
    summaryText: string | null,
    compactedUntilMsgId: string | null,
  ): void {
    const now = Date.now();
    this.db
      .prepare(
        "UPDATE sessions SET context_summary = ?, compacted_until_msg_id = ?, updated_at = ? WHERE id = ?",
      )
      .run(summaryText, compactedUntilMsgId, now, sessionId);
  }

  searchSessions(query: string, limit = 24): SessionSearchHit[] {
    return searchSessionsSql(this.db, query, limit);
  }

  updateSessionModel(
    sessionId: string,
    patch: {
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
    },
    runningSessionIds: ReadonlySet<string>,
  ): SessionSummary | undefined {
    const existing = this.getSessionSummary(sessionId, runningSessionIds);
    if (!existing) return undefined;
    const now = Date.now();
    const nextConnId = patch.connectionId ?? existing.connectionId;
    const nextModelId = patch.modelId ?? existing.modelId;
    const nextEffort = patch.reasoningEffort ?? existing.reasoningEffort;
    const nextDual = patch.dualModelEnabled ?? existing.dualModelEnabled;
    const nextComboId = patch.comboId !== undefined ? patch.comboId : existing.comboId;
    const nextPlannerConn = patch.plannerConnectionId ?? existing.plannerConnectionId;
    const nextPlannerModel = patch.plannerModelId ?? existing.plannerModelId;
    const nextPlannerEffort = patch.plannerReasoningEffort ?? existing.plannerReasoningEffort;
    const nextExecConn = patch.executorConnectionId ?? existing.executorConnectionId;
    const nextExecModel = patch.executorModelId ?? existing.executorModelId;
    const nextExecEffort = patch.executorReasoningEffort ?? existing.executorReasoningEffort;
    this.db
      .prepare(`
        UPDATE sessions SET
          connection_id = ?, model_id = ?, reasoning_effort = ?,
          dual_model_enabled = ?, combo_id = ?, planner_connection_id = ?, planner_model_id = ?, planner_reasoning_effort = ?,
          executor_connection_id = ?, executor_model_id = ?, executor_reasoning_effort = ?,
          updated_at = ?
        WHERE id = ?
      `)
      .run(
        nextConnId,
        nextModelId,
        nextEffort,
        nextDual ? 1 : 0,
        nextComboId,
        nextPlannerConn,
        nextPlannerModel,
        nextPlannerEffort,
        nextExecConn,
        nextExecModel,
        nextExecEffort,
        now,
        sessionId,
      );
    return this.getSessionSummary(sessionId, runningSessionIds);
  }

  updateSessionAccess(
    sessionId: string,
    patch: { permissionMode?: PermissionMode; workspaceDir?: string | null },
    runningSessionIds: ReadonlySet<string>,
  ): SessionSummary | undefined {
    const existing = this.getSessionSummary(sessionId, runningSessionIds);
    if (!existing) return undefined;
    const nextPerm = patch.permissionMode
      ? normalizePermissionMode(patch.permissionMode)
      : existing.permissionMode;
    const nextDir = patch.workspaceDir !== undefined ? patch.workspaceDir : existing.workspaceDir;
    this.db
      .prepare("UPDATE sessions SET permission_mode = ?, workspace_dir = ? WHERE id = ?")
      .run(nextPerm, nextDir ?? null, sessionId);
    return this.getSessionSummary(sessionId, runningSessionIds);
  }

  updateSessionSandbox(
    sessionId: string,
    sandbox: {
      sandboxPath: string | null;
      sandboxBranch: string | null;
      sandboxBaseDir: string | null;
    },
    runningSessionIds: ReadonlySet<string>,
  ): SessionSummary | undefined {
    this.db
      .prepare("UPDATE sessions SET sandbox_path = ?, sandbox_branch = ?, sandbox_base_dir = ? WHERE id = ?")
      .run(sandbox.sandboxPath, sandbox.sandboxBranch, sandbox.sandboxBaseDir, sessionId);
    return this.getSessionSummary(sessionId, runningSessionIds);
  }

  updateSessionWorkflow(
    sessionId: string,
    patch: { workflowMode: WorkflowMode; clearGoal?: boolean },
    runningSessionIds: ReadonlySet<string>,
  ): SessionSummary | undefined {
    const mode = normalizeWorkflowMode(patch.workflowMode);
    if (patch.clearGoal) {
      this.db
        .prepare("UPDATE sessions SET workflow_mode = ?, goal_state_json = NULL WHERE id = ?")
        .run(mode, sessionId);
    } else {
      this.db.prepare("UPDATE sessions SET workflow_mode = ? WHERE id = ?").run(mode, sessionId);
    }
    return this.getSessionSummary(sessionId, runningSessionIds);
  }

  updateSessionGoalState(
    sessionId: string,
    goalState: SessionGoalState | null,
    runningSessionIds: ReadonlySet<string>,
  ): SessionSummary | undefined {
    this.db
      .prepare("UPDATE sessions SET goal_state_json = ? WHERE id = ?")
      .run(goalState ? JSON.stringify(goalState) : null, sessionId);
    return this.getSessionSummary(sessionId, runningSessionIds);
  }

  // ---- 右侧工作台辅助产物 ----

  listArtifacts(sessionId: string): WorkbenchArtifact[] {
    const rows = this.db
      .prepare("SELECT * FROM session_artifacts WHERE session_id = ? ORDER BY updated_at DESC, created_at DESC")
      .all(sessionId) as Array<Record<string, unknown>>;
    return rows.map(rowToArtifact);
  }

  getArtifact(artifactId: string): WorkbenchArtifact | undefined {
    const row = this.db.prepare("SELECT * FROM session_artifacts WHERE id = ?").get(artifactId) as
      | Record<string, unknown>
      | undefined;
    return row ? rowToArtifact(row) : undefined;
  }

  upsertArtifact(input: {
    id?: string;
    sessionId: string;
    messageId?: string | null;
    kind: ArtifactKind;
    title: string;
    content: string;
    meta?: WorkbenchArtifactMeta;
  }): WorkbenchArtifact {
    const now = Date.now();
    const existing = input.id ? this.getArtifact(input.id) : undefined;
    const id = existing ? existing.id : (input.id?.trim() || `art_${randomUUID().slice(0, 10)}`);
    const kind = normalizeArtifactKind(input.kind);
    const title = input.title.trim() || "工作台内容";
    const meta: WorkbenchArtifactMeta = input.meta
      ? { ...(existing?.meta ?? {}), ...input.meta }
      : (existing?.meta ?? {});
    const messageId =
      input.messageId !== undefined ? input.messageId : (existing?.messageId ?? null);

    if (existing) {
      this.db
        .prepare(
          "UPDATE session_artifacts SET message_id = ?, kind = ?, title = ?, content = ?, meta_json = ?, updated_at = ? WHERE id = ?",
        )
        .run(messageId, kind, title, input.content, JSON.stringify(meta), now, id);
    } else {
      this.db
        .prepare(
          `INSERT INTO session_artifacts (id, session_id, message_id, kind, title, content, meta_json, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(id, input.sessionId, messageId, kind, title, input.content, JSON.stringify(meta), now, now);
    }
    this.touchSession(input.sessionId, now);
    return this.getArtifact(id)!;
  }

  deleteArtifact(sessionId: string, artifactId: string): boolean {
    const res = this.db
      .prepare("DELETE FROM session_artifacts WHERE id = ? AND session_id = ?")
      .run(artifactId, sessionId);
    return res.changes > 0;
  }

  organizeSessions(
    params: {
      sessionId?: string;
      pinned?: boolean;
      projectId?: string | null;
      orderedSessionIds?: string[];
    },
    runningSessionIds: ReadonlySet<string>,
  ): SessionSummary[] {
    this.db.exec("BEGIN");
    try {
      if (params.sessionId) {
        if (params.pinned !== undefined) {
          this.db.prepare("UPDATE sessions SET pinned = ? WHERE id = ?").run(params.pinned ? 1 : 0, params.sessionId);
        }
        if (params.projectId !== undefined) {
          this.db
            .prepare("UPDATE sessions SET project_id = ? WHERE id = ?")
            .run(params.projectId ?? null, params.sessionId);
        }
      }
      if (Array.isArray(params.orderedSessionIds) && params.orderedSessionIds.length > 0) {
        const stmt = this.db.prepare("UPDATE sessions SET sort_order = ? WHERE id = ?");
        params.orderedSessionIds.forEach((sid, idx) => stmt.run(idx * 10, sid));
      }
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
    return this.listSessions(runningSessionIds);
  }

  saveDraft(sessionId: string | null, draftText: string): void {
    if (sessionId) {
      this.db.prepare("UPDATE sessions SET draft_text = ? WHERE id = ?").run(draftText, sessionId);
    } else {
      this.db.prepare("UPDATE settings SET new_session_draft = ? WHERE id = 1").run(draftText);
    }
  }

  setActiveLeaf(sessionId: string, leafId: string | null): void {
    this.db.prepare("UPDATE sessions SET active_leaf_id = ? WHERE id = ?").run(leafId, sessionId);
  }

  deleteSession(sessionId: string): void {
    this.db.prepare("UPDATE automation_runs SET session_id = NULL WHERE session_id = ?").run(sessionId);
    this.db.prepare("DELETE FROM sessions WHERE id = ?").run(sessionId);
  }

  touchSession(sessionId: string, at = Date.now()): void {
    this.db.prepare("UPDATE sessions SET updated_at = ? WHERE id = ?").run(at, sessionId);
  }

  // ---- 消息树与分支 ----

  listMessages(sessionId: string): ChatMessage[] {
    const rows = this.db
      .prepare("SELECT * FROM messages WHERE session_id = ? ORDER BY created_at ASC, rowid ASC")
      .all(sessionId) as Array<Record<string, unknown>>;
    return rows.map(rowToMessage);
  }

  getMessage(messageId: string): ChatMessage | undefined {
    const row = this.db.prepare("SELECT * FROM messages WHERE id = ?").get(messageId) as
      | Record<string, unknown>
      | undefined;
    return row ? rowToMessage(row) : undefined;
  }

  getSessionDetail(sessionId: string, runningSessionIds: ReadonlySet<string>): SessionDetail | undefined {
    const summary = this.getSessionSummary(sessionId, runningSessionIds);
    if (!summary) return undefined;
    const allMessages = this.listMessages(sessionId);
    const branchView = resolveBranchView(allMessages, summary.activeLeafId);
    const queuedMessages = this.listQueuedMessages(sessionId);
    const checkpoints = this.listCheckpoints(sessionId);
    const artifacts = this.listArtifacts(sessionId);
    const compactRow = this.db
      .prepare("SELECT context_summary, compacted_until_msg_id FROM sessions WHERE id = ?")
      .get(sessionId) as { context_summary?: string | null; compacted_until_msg_id?: string | null } | undefined;
    const hasInterrupted = branchView.visibleMessages.some((m) => m.status === "interrupted") || summary.hasInterrupted;
    return {
      summary: {
        ...summary,
        activeLeafId: branchView.effectiveLeafId,
        queuedCount: queuedMessages.length,
        artifactCount: artifacts.length,
        hasInterrupted,
      },
      messages: branchView.visibleMessages,
      allMessages,
      queuedMessages,
      checkpoints,
      artifacts,
      pendingApproval: null,
      pendingQuestion: null,
      contextSummary: compactRow?.context_summary ?? null,
      compactedUntilMessageId: compactRow?.compacted_until_msg_id ?? null,
    };
  }

  insertMessage(msg: ChatMessage): void {
    this.db
      .prepare(`
        INSERT INTO messages (
          id, session_id, parent_id, role, content, quoted_text, referenced_files_json, referenced_context_block, attachments_json,
          reasoning_raw, thinking_segments_json, tool_calls_json, plan_handoffs_json, agent_steps_json,
          workflow_mode, task_steps_json, question_records_json, artifact_ids_json, blind_verifications_json,
          subagent_runs_json, pattern_trace_json,
          usage_json, connection_id, model_id, reasoning_effort, status, steered, feedback, error_text,
          created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        msg.id,
        msg.sessionId,
        msg.parentId ?? null,
        msg.role,
        msg.content,
        msg.quotedText ?? null,
        JSON.stringify(msg.referencedFiles ?? []),
        msg.referencedContextBlock ?? null,
        JSON.stringify(msg.attachments ?? []),
        msg.reasoningRaw ?? null,
        JSON.stringify(msg.thinkingSegments),
        JSON.stringify(msg.toolCalls ?? []),
        msg.planHandoffs ? JSON.stringify(msg.planHandoffs) : null,
        msg.agentSteps ? JSON.stringify(msg.agentSteps) : null,
        msg.workflowMode ?? null,
        msg.taskSteps ? JSON.stringify(msg.taskSteps) : null,
        JSON.stringify(msg.questionRecords ?? []),
        JSON.stringify(msg.artifactIds ?? []),
        JSON.stringify(msg.blindVerifications ?? []),
        JSON.stringify(msg.subagentRuns ?? []),
        msg.patternTrace ? JSON.stringify(msg.patternTrace) : null,
        msg.usage ? JSON.stringify(msg.usage) : null,
        msg.connectionId ?? null,
        msg.modelId ?? null,
        msg.reasoningEffort ?? null,
        msg.status,
        msg.steered ? 1 : 0,
        msg.feedback ?? null,
        msg.errorText ?? null,
        msg.createdAt,
        msg.updatedAt,
      );
    this.touchSession(msg.sessionId, msg.updatedAt);
  }

  updateMessage(msg: ChatMessage): void {
    this.db
      .prepare(`
        UPDATE messages SET
          content = ?, reasoning_raw = ?, thinking_segments_json = ?,
          tool_calls_json = ?, plan_handoffs_json = ?, agent_steps_json = ?,
          workflow_mode = ?, task_steps_json = ?, question_records_json = ?, artifact_ids_json = ?,
          blind_verifications_json = ?, subagent_runs_json = ?, pattern_trace_json = ?,
          usage_json = ?, status = ?, steered = ?, feedback = ?, error_text = ?, updated_at = ?
        WHERE id = ?
      `)
      .run(
        msg.content,
        msg.reasoningRaw ?? null,
        JSON.stringify(msg.thinkingSegments),
        JSON.stringify(msg.toolCalls ?? []),
        msg.planHandoffs ? JSON.stringify(msg.planHandoffs) : null,
        msg.agentSteps ? JSON.stringify(msg.agentSteps) : null,
        msg.workflowMode ?? null,
        msg.taskSteps ? JSON.stringify(msg.taskSteps) : null,
        JSON.stringify(msg.questionRecords ?? []),
        JSON.stringify(msg.artifactIds ?? []),
        JSON.stringify(msg.blindVerifications ?? []),
        JSON.stringify(msg.subagentRuns ?? []),
        msg.patternTrace ? JSON.stringify(msg.patternTrace) : null,
        msg.usage ? JSON.stringify(msg.usage) : null,
        msg.status,
        msg.steered ? 1 : 0,
        msg.feedback ?? null,
        msg.errorText ?? null,
        msg.updatedAt,
        msg.id,
      );
    this.touchSession(msg.sessionId, msg.updatedAt);
  }

  updateMessageBlindVerifications(
    messageId: string,
    records: BlindVerificationRecord[],
  ): void {
    const now = Date.now();
    this.db
      .prepare("UPDATE messages SET blind_verifications_json = ?, updated_at = ? WHERE id = ?")
      .run(JSON.stringify(records), now, messageId);
  }

  updateMessageSubagentRuns(
    messageId: string,
    runs: SubagentRunRecord[],
  ): void {
    const now = Date.now();
    this.db
      .prepare("UPDATE messages SET subagent_runs_json = ?, updated_at = ? WHERE id = ?")
      .run(JSON.stringify(runs), now, messageId);
  }

  updateMessagePatternTrace(messageId: string, patternTrace: TurnPatternTrace): void {
    const now = Date.now();
    this.db
      .prepare("UPDATE messages SET pattern_trace_json = ?, updated_at = ? WHERE id = ?")
      .run(JSON.stringify(patternTrace), now, messageId);
  }

  updateMessageExecutionIdentity(
    messageId: string,
    connectionId: string,
    modelId: string,
    reasoningEffort: string,
  ): void {
    const now = Date.now();
    this.db
      .prepare("UPDATE messages SET connection_id = ?, model_id = ?, reasoning_effort = ?, updated_at = ? WHERE id = ?")
      .run(connectionId, modelId, reasoningEffort, now, messageId);
  }

  updateMessageReferencedContext(messageId: string, block: string | null): void {
    const now = Date.now();
    this.db
      .prepare("UPDATE messages SET referenced_context_block = ?, updated_at = ? WHERE id = ?")
      .run(block, now, messageId);
  }

  // ---- 模型用量账本（Codex 式多维聚合） ----

  recordUsageEvent(event: Parameters<typeof recordUsageEventSql>[1]): void {
    recordUsageEventSql(this.db, event);
  }
  queryUsageAnalytics(range: UsageRangeKey, nowMs = Date.now()): UsageAnalyticsSummary {
    return queryUsageAnalyticsSql(this.db, this.listConnections(), range, nowMs);
  }
  recordInteractionTelemetry(input: InteractionTelemetryInput): { ok: true; feedback?: "up" | "down" | null } {
    return recordInteractionTelemetrySql(this.db, input);
  }
  queryInteractionTelemetrySummary(rangeDays = 14, nowMs = Date.now()): InteractionTelemetrySummary {
    return queryInteractionTelemetrySummarySql(this.db, rangeDays, nowMs);
  }
  upsertCheckpoint(record: Parameters<typeof upsertCheckpointSql>[1]): WorkspaceCheckpoint {
    return upsertCheckpointSql(this.db, record);
  }
  listCheckpoints(sessionId: string): WorkspaceCheckpoint[] {
    return listCheckpointsSql(this.db, sessionId);
  }
  getCheckpointDetail(checkpointId: string) {
    return getCheckpointDetailSql(this.db, checkpointId);
  }
  markCheckpointReverted(checkpointId: string): WorkspaceCheckpoint | undefined {
    return markCheckpointRevertedSql(this.db, checkpointId);
  }

  // ---- 待发队列 ----

  listQueuedMessages(sessionId: string): QueuedMessage[] {
    const rows = this.db
      .prepare("SELECT * FROM queued_messages WHERE session_id = ? ORDER BY sort_order ASC, created_at ASC")
      .all(sessionId) as Array<Record<string, unknown>>;
    return rows.map(rowToQueuedMessage);
  }

  getQueuedMessage(sessionId: string, queueItemId: string): QueuedMessage | undefined {
    const row = this.db
      .prepare("SELECT * FROM queued_messages WHERE session_id = ? AND id = ?")
      .get(sessionId, queueItemId) as Record<string, unknown> | undefined;
    return row ? rowToQueuedMessage(row) : undefined;
  }

  enqueueMessage(sessionId: string, id: string, content: string): QueuedMessage[] {
    const now = Date.now();
    const maxRow = this.db
      .prepare("SELECT MAX(sort_order) AS maxOrder FROM queued_messages WHERE session_id = ?")
      .get(sessionId) as { maxOrder: number | null };
    const nextOrder = typeof maxRow?.maxOrder === "number" ? maxRow.maxOrder + 10 : 0;
    this.db
      .prepare(`
        INSERT INTO queued_messages (id, session_id, content, sort_order, created_at)
        VALUES (?, ?, ?, ?, ?)
      `)
      .run(id, sessionId, content, nextOrder, now);
    return this.listQueuedMessages(sessionId);
  }

  removeQueuedMessage(sessionId: string, queueItemId: string): QueuedMessage[] {
    this.db.prepare("DELETE FROM queued_messages WHERE session_id = ? AND id = ?").run(sessionId, queueItemId);
    return this.listQueuedMessages(sessionId);
  }

  clearQueuedMessages(sessionId: string): QueuedMessage[] {
    this.db.prepare("DELETE FROM queued_messages WHERE session_id = ?").run(sessionId);
    return [];
  }

  popNextQueuedMessage(sessionId: string): { popped: QueuedMessage | null; remaining: QueuedMessage[] } {
    const row = this.db
      .prepare("SELECT * FROM queued_messages WHERE session_id = ? ORDER BY sort_order ASC, created_at ASC LIMIT 1")
      .get(sessionId) as Record<string, unknown> | undefined;
    if (!row) {
      return { popped: null, remaining: [] };
    }
    const popped = rowToQueuedMessage(row);
    this.db.prepare("DELETE FROM queued_messages WHERE id = ?").run(popped.id);
    return {
      popped,
      remaining: this.listQueuedMessages(sessionId),
    };
  }
}

