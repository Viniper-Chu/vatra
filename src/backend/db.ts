import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { resolveBranchView } from "../shared/branch-tree";
import { nearestSupportedEffort, type ReasoningEffort } from "../shared/model-presets";
import {
  type AppSettings,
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
  type TurnPatternTrace,
  type UsageAnalyticsSummary,
  type UsageRangeKey,
  type WorkbenchArtifact,
  type WorkbenchArtifactMeta,
  type WorkflowMode,
  type WorkspaceCheckpoint,
  type DraftModelConfig,
  type RpcParams,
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
  isAutomationSessionSql,
  markUnattendedSessionSql,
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
  normalizePermissionMode,
  normalizeProjectIconKind,
  normalizeWorkflowMode,
  rowToArtifact,
  rowToConnection,
  rowToMessage,
  rowToProject,
  rowToQueuedMessage,
  rowToSessionSummary,
} from "./db/row-mappers";
import { ensureDatabaseDefaults, migrateSchema } from "./db/schema-migrations";
import { readSettingsFromDb, updateSettingsInDb } from "./db/settings-repo";
import { inTransaction } from "./db/transaction";
import { queryInteractionTelemetrySummarySql, recordInteractionTelemetrySql } from "./db/telemetry-repo";
import {
  getCheckpointDetailSql,
  listCheckpointsSql,
  markCheckpointRevertedSql,
  queryUsageAnalyticsSql,
  recordUsageEventSql,
  searchSessionsSql,
  upsertCheckpointSql,
} from "./db/usage-and-checkpoints";

interface VatraDatabaseOptions {
  dbPath: string;
}

interface InterruptedBootRecord {
  sessionId: string;
  assistantMessageId: string;
}

type SqlValue = string | number | null;

/** 消息写入后不再变化的列（仅 INSERT）。 */
function messageInsertOnlyColumns(msg: ChatMessage): Record<string, SqlValue> {
  return {
    id: msg.id,
    session_id: msg.sessionId,
    parent_id: msg.parentId ?? null,
    role: msg.role,
    quoted_text: msg.quotedText ?? null,
    referenced_files_json: JSON.stringify(msg.referencedFiles ?? []),
    referenced_context_block: msg.referencedContextBlock ?? null,
    attachments_json: JSON.stringify(msg.attachments ?? []),
    connection_id: msg.connectionId ?? null,
    model_id: msg.modelId ?? null,
    reasoning_effort: msg.reasoningEffort ?? null,
    created_at: msg.createdAt,
  };
}

/** 流式过程中持续更新的列（INSERT 与 UPDATE 共用，列名与取值唯一真源）。 */
function messageMutableColumns(msg: ChatMessage): Record<string, SqlValue> {
  return {
    content: msg.content,
    reasoning_raw: msg.reasoningRaw ?? null,
    thinking_segments_json: JSON.stringify(msg.thinkingSegments),
    tool_calls_json: JSON.stringify(msg.toolCalls ?? []),
    plan_handoffs_json: msg.planHandoffs ? JSON.stringify(msg.planHandoffs) : null,
    agent_steps_json: msg.agentSteps ? JSON.stringify(msg.agentSteps) : null,
    workflow_mode: msg.workflowMode ?? null,
    task_steps_json: msg.taskSteps ? JSON.stringify(msg.taskSteps) : null,
    question_records_json: JSON.stringify(msg.questionRecords ?? []),
    artifact_ids_json: JSON.stringify(msg.artifactIds ?? []),
    blind_verifications_json: JSON.stringify(msg.blindVerifications ?? []),
    subagent_runs_json: JSON.stringify(msg.subagentRuns ?? []),
    pattern_trace_json: msg.patternTrace ? JSON.stringify(msg.patternTrace) : null,
    usage_json: msg.usage ? JSON.stringify(msg.usage) : null,
    status: msg.status,
    steered: msg.steered ? 1 : 0,
    feedback: msg.feedback ?? null,
    error_text: msg.errorText ?? null,
    updated_at: msg.updatedAt,
  };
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
    this.db.exec("PRAGMA busy_timeout = 5000;");
    this.db.exec("PRAGMA foreign_keys = ON;");
    this.db.exec("PRAGMA synchronous = NORMAL;");
    migrateSchema(this.db, this.interruptedOnBoot);
    ensureDatabaseDefaults(this.db);
  }

  close(): void {
    this.db.close();
  }

  getSettings(): AppSettings {
    return readSettingsFromDb(this.db);
  }

  updateSettings(patch: Partial<AppSettings>): AppSettings {
    return inTransaction(this.db, () => updateSettingsInDb(this.db, patch));
  }

  // ---- 自定义规划/执行模型组合管理 ----

  listModelCombos(): ModelCombo[] {
    return listModelCombosSql(this.db);
  }
  getModelCombo(id: string): ModelCombo | undefined {
    return getModelComboSql(this.db, id);
  }
  upsertModelCombo(params: Parameters<typeof upsertModelComboSql>[1]): ModelCombo {
    return inTransaction(this.db, () => {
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
    });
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
  markUnattendedSession(sessionId: string): void {
    markUnattendedSessionSql(this.db, sessionId);
  }
  isAutomationSession(sessionId: string): boolean {
    return isAutomationSessionSql(this.db, sessionId);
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
    inTransaction(this.db, () => {
      const remaining = this.listConnections().filter((c) => c.id !== id);
      if (remaining.length === 0) {
        throw new Error("至少需保留一条模型连接。");
      }
      // P-19：原子自动重绑所有引用该连接的会话、双模型组合与默认设置
      const fallback = remaining.find((c) => c.enabled) ?? remaining[0]!;
      const fallbackModelId = fallback.defaultModelId || fallback.models[0]?.id || "";
      const fallbackModelDesc =
        fallback.models.find((m) => m.id === fallbackModelId) ?? fallback.models[0];
      const supported = fallbackModelDesc?.supportedEfforts ?? [];
      const rebindEffort = (raw: unknown): ReasoningEffort => {
        const cur = typeof raw === "string" && raw.trim() ? raw.trim() : "medium";
        return supported.length > 0 ? nearestSupportedEffort(supported, cur as ReasoningEffort) : ("medium" as ReasoningEffort);
      };

      const sessionRows = this.db
        .prepare(
          `SELECT id, connection_id, reasoning_effort, planner_connection_id, planner_reasoning_effort,
                  executor_connection_id, executor_reasoning_effort
           FROM sessions
           WHERE connection_id = ? OR planner_connection_id = ? OR executor_connection_id = ?`,
        )
        .all(id, id, id) as Array<Record<string, unknown>>;
      for (const r of sessionRows) {
        const sets: string[] = [];
        const vals: Array<string> = [];
        if (r.connection_id === id) {
          sets.push("connection_id = ?", "model_id = ?", "reasoning_effort = ?");
          vals.push(fallback.id, fallbackModelId, rebindEffort(r.reasoning_effort));
        }
        if (r.planner_connection_id === id) {
          sets.push("planner_connection_id = ?", "planner_model_id = ?", "planner_reasoning_effort = ?");
          vals.push(fallback.id, fallbackModelId, rebindEffort(r.planner_reasoning_effort));
        }
        if (r.executor_connection_id === id) {
          sets.push("executor_connection_id = ?", "executor_model_id = ?", "executor_reasoning_effort = ?");
          vals.push(fallback.id, fallbackModelId, rebindEffort(r.executor_reasoning_effort));
        }
        if (sets.length > 0) {
          this.db.prepare(`UPDATE sessions SET ${sets.join(", ")} WHERE id = ?`).run(...vals, String(r.id));
        }
      }

      const comboRows = this.db
        .prepare(
          `SELECT id, planner_connection_id, planner_effort, executor_connection_id, executor_effort
           FROM model_combos
           WHERE planner_connection_id = ? OR executor_connection_id = ?`,
        )
        .all(id, id) as Array<Record<string, unknown>>;
      for (const r of comboRows) {
        const sets: string[] = [];
        const vals: Array<string> = [];
        if (r.planner_connection_id === id) {
          sets.push("planner_connection_id = ?", "planner_model_id = ?", "planner_effort = ?");
          vals.push(fallback.id, fallbackModelId, rebindEffort(r.planner_effort));
        }
        if (r.executor_connection_id === id) {
          sets.push("executor_connection_id = ?", "executor_model_id = ?", "executor_effort = ?");
          vals.push(fallback.id, fallbackModelId, rebindEffort(r.executor_effort));
        }
        if (sets.length > 0) {
          this.db.prepare(`UPDATE model_combos SET ${sets.join(", ")} WHERE id = ?`).run(...vals, String(r.id));
        }
      }

      const settingRow = this.db
        .prepare(
          `SELECT default_planner_connection_id, default_planner_effort,
                  default_executor_connection_id, default_executor_effort
           FROM settings WHERE id = 1`,
        )
        .get() as Record<string, unknown> | undefined;
      if (settingRow) {
        const sets: string[] = [];
        const vals: Array<string> = [];
        if (settingRow.default_planner_connection_id === id) {
          sets.push("default_planner_connection_id = ?", "default_planner_model_id = ?", "default_planner_effort = ?");
          vals.push(fallback.id, fallbackModelId, rebindEffort(settingRow.default_planner_effort));
        }
        if (settingRow.default_executor_connection_id === id) {
          sets.push("default_executor_connection_id = ?", "default_executor_model_id = ?", "default_executor_effort = ?");
          vals.push(fallback.id, fallbackModelId, rebindEffort(settingRow.default_executor_effort));
        }
        if (sets.length > 0) {
          this.db.prepare(`UPDATE settings SET ${sets.join(", ")} WHERE id = 1`).run(...vals);
        }
      }

      this.db.prepare("DELETE FROM connections WHERE id = ?").run(id);
    });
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
    patch: Omit<RpcParams<"projects.update">, "projectId">,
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
    inTransaction(this.db, () => {
      this.db.prepare("UPDATE sessions SET project_id = NULL WHERE project_id = ?").run(projectId);
      this.db.prepare("UPDATE automations SET project_id = NULL WHERE project_id = ?").run(projectId);
      this.db.prepare("DELETE FROM projects WHERE id = ?").run(projectId);
    });
  }

  reorderProjects(projectIds: string[]): ProjectSummary[] {
    if (projectIds.length > 0) {
      const stmt = this.db.prepare("UPDATE projects SET sort_order = ? WHERE id = ?");
      inTransaction(this.db, () => {
        projectIds.forEach((pid, idx) => stmt.run(idx * 10, pid));
      });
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

  createSession(
    params: RpcParams<"sessions.create"> &
      Pick<DraftModelConfig, "connectionId" | "modelId" | "reasoningEffort"> & { id: string; title: string },
  ): SessionSummary {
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
    patch: Partial<DraftModelConfig>,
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

  upsertArtifact(input: RpcParams<"artifacts.save">): WorkbenchArtifact {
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
    params: RpcParams<"sessions.organize">,
    runningSessionIds: ReadonlySet<string>,
  ): SessionSummary[] {
    inTransaction(this.db, () => {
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
    });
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
    inTransaction(this.db, () => {
      this.db.prepare("UPDATE automation_runs SET session_id = NULL WHERE session_id = ?").run(sessionId);
      this.db.prepare("DELETE FROM unattended_sessions WHERE session_id = ?").run(sessionId);
      this.db.prepare("DELETE FROM sessions WHERE id = ?").run(sessionId);
    });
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
    const row = { ...messageInsertOnlyColumns(msg), ...messageMutableColumns(msg) };
    const cols = Object.keys(row);
    this.db
      .prepare(`INSERT INTO messages (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`)
      .run(...Object.values(row));
    this.touchSession(msg.sessionId, msg.updatedAt);
  }

  updateMessage(msg: ChatMessage): void {
    const row = messageMutableColumns(msg);
    this.db
      .prepare(`UPDATE messages SET ${Object.keys(row).map((c) => `${c} = ?`).join(", ")} WHERE id = ?`)
      .run(...Object.values(row), msg.id);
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

