import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { resolveBranchView } from "../shared/branch-tree";
import { VENDOR_PRESETS, type ModelDescriptor, type ProviderProtocol, type ReasoningEffort, type VendorPresetId } from "../shared/model-presets";
import {
  PERMISSION_MODES,
  type AgentStepRecord,
  type AppSettings,
  type ChatMessage,
  type CheckpointFileSummary,
  type ConnectionConfig,
  type ConnectionSaveInput,
  type PermissionMode,
  type ProjectSummary,
  type QueuedMessage,
  type SessionDetail,
  type SessionSummary,
  type SidebarSortMode,
  type ThemeMode,
  type ThinkingSegment,
  type ToolCallRecord,
  type TurnUsage,
  type WorkspaceCheckpoint,
} from "../shared/protocol";

export interface VatreDatabaseOptions {
  dbPath: string;
}

export interface InterruptedBootRecord {
  sessionId: string;
  assistantMessageId: string;
}

export interface StoredFileSnapshot {
  relativePath: string;
  action: "created" | "modified" | "deleted";
  existedBefore: boolean;
  beforeText: string;
  afterText: string;
  addedLines: number;
  removedLines: number;
}

export function defaultDataDir(appName = "Vatre"): string {
  if (process.platform === "darwin") {
    return join(process.env.HOME || "", "Library", "Application Support", appName);
  }
  return join(process.env.APPDATA || process.env.HOME || ".", appName);
}

export class VatreDatabase {
  readonly db: DatabaseSync;
  readonly dataDir: string;
  readonly interruptedOnBoot: InterruptedBootRecord[] = [];

  constructor(options: VatreDatabaseOptions) {
    this.dataDir = dirname(options.dbPath);
    mkdirSync(this.dataDir, { recursive: true });
    this.db = new DatabaseSync(options.dbPath);
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec("PRAGMA foreign_keys = ON;");
    this.db.exec("PRAGMA synchronous = NORMAL;");
    this.migrate();
    this.ensureDefaults();
  }

  close(): void {
    this.db.close();
  }

  private ensureColumn(table: string, column: string, definitionSql: string): void {
    const cols = this.db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
    if (!cols.some((c) => c.name === column)) {
      this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definitionSql};`);
    }
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS settings (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        theme_mode TEXT NOT NULL DEFAULT 'system',
        sidebar_collapsed INTEGER NOT NULL DEFAULT 0,
        sidebar_sort_mode TEXT NOT NULL DEFAULT 'project',
        new_session_draft TEXT NOT NULL DEFAULT '',
        default_permission_mode TEXT NOT NULL DEFAULT 'ask'
      );

      CREATE TABLE IF NOT EXISTS connections (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        preset_id TEXT NOT NULL,
        protocol TEXT NOT NULL,
        base_url TEXT NOT NULL,
        models_json TEXT NOT NULL,
        default_model_id TEXT NOT NULL,
        requires_api_key INTEGER NOT NULL DEFAULT 1,
        has_api_key INTEGER NOT NULL DEFAULT 0,
        is_local INTEGER NOT NULL DEFAULT 0,
        enabled INTEGER NOT NULL DEFAULT 1,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS projects (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        folder_path TEXT,
        custom_instructions TEXT NOT NULL DEFAULT '',
        collapsed INTEGER NOT NULL DEFAULT 0,
        sort_order INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        connection_id TEXT NOT NULL,
        model_id TEXT NOT NULL,
        reasoning_effort TEXT NOT NULL,
        project_id TEXT,
        permission_mode TEXT NOT NULL DEFAULT 'ask',
        workspace_dir TEXT,
        sandbox_path TEXT,
        sandbox_branch TEXT,
        sandbox_base_dir TEXT,
        pinned INTEGER NOT NULL DEFAULT 0,
        sort_order INTEGER NOT NULL DEFAULT 0,
        draft_text TEXT NOT NULL DEFAULT '',
        active_leaf_id TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS messages (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        parent_id TEXT,
        role TEXT NOT NULL CHECK (role IN ('user', 'assistant')),
        content TEXT NOT NULL,
        quoted_text TEXT,
        referenced_files_json TEXT NOT NULL DEFAULT '[]',
        reasoning_raw TEXT,
        thinking_segments_json TEXT NOT NULL DEFAULT '[]',
        tool_calls_json TEXT NOT NULL DEFAULT '[]',
        agent_steps_json TEXT,
        usage_json TEXT,
        connection_id TEXT,
        model_id TEXT,
        reasoning_effort TEXT,
        status TEXT NOT NULL DEFAULT 'completed',
        steered INTEGER NOT NULL DEFAULT 0,
        error_text TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS queued_messages (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        content TEXT NOT NULL,
        sort_order INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS checkpoints (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        message_id TEXT,
        workspace_root TEXT NOT NULL,
        label TEXT NOT NULL,
        snapshots_json TEXT NOT NULL,
        reverted INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL
      );
    `);

    // 幂等补齐阶段 1A / 1B / 2 新增列
    this.ensureColumn("settings", "sidebar_sort_mode", "TEXT NOT NULL DEFAULT 'project'");
    this.ensureColumn("settings", "new_session_draft", "TEXT NOT NULL DEFAULT ''");
    this.ensureColumn("settings", "default_permission_mode", "TEXT NOT NULL DEFAULT 'ask'");

    this.ensureColumn("projects", "custom_instructions", "TEXT NOT NULL DEFAULT ''");

    this.ensureColumn("sessions", "project_id", "TEXT");
    this.ensureColumn("sessions", "permission_mode", "TEXT NOT NULL DEFAULT 'ask'");
    this.ensureColumn("sessions", "workspace_dir", "TEXT");
    this.ensureColumn("sessions", "sandbox_path", "TEXT");
    this.ensureColumn("sessions", "sandbox_branch", "TEXT");
    this.ensureColumn("sessions", "sandbox_base_dir", "TEXT");
    this.ensureColumn("sessions", "pinned", "INTEGER NOT NULL DEFAULT 0");
    this.ensureColumn("sessions", "sort_order", "INTEGER NOT NULL DEFAULT 0");
    this.ensureColumn("sessions", "draft_text", "TEXT NOT NULL DEFAULT ''");
    this.ensureColumn("sessions", "active_leaf_id", "TEXT");

    this.ensureColumn("messages", "parent_id", "TEXT");
    this.ensureColumn("messages", "quoted_text", "TEXT");
    this.ensureColumn("messages", "referenced_files_json", "TEXT NOT NULL DEFAULT '[]'");
    this.ensureColumn("messages", "tool_calls_json", "TEXT NOT NULL DEFAULT '[]'");
    this.ensureColumn("messages", "agent_steps_json", "TEXT");
    this.ensureColumn("messages", "steered", "INTEGER NOT NULL DEFAULT 0");

    this.db.exec(`
      CREATE INDEX IF NOT EXISTS idx_messages_session_created
        ON messages(session_id, created_at ASC);
      CREATE INDEX IF NOT EXISTS idx_messages_parent
        ON messages(session_id, parent_id);
      CREATE INDEX IF NOT EXISTS idx_sessions_updated
        ON sessions(updated_at DESC);
      CREATE INDEX IF NOT EXISTS idx_sessions_order
        ON sessions(pinned DESC, sort_order ASC, updated_at DESC);
      CREATE INDEX IF NOT EXISTS idx_queue_session_order
        ON queued_messages(session_id, sort_order ASC, created_at ASC);
      CREATE INDEX IF NOT EXISTS idx_projects_order
        ON projects(sort_order ASC, created_at ASC);
      CREATE INDEX IF NOT EXISTS idx_checkpoints_session
        ON checkpoints(session_id, created_at ASC);
    `);

    this.reconcileInterruptedStreaming();
    this.backfillLegacyMessageParents();
  }

  private reconcileInterruptedStreaming(): void {
    const rows = this.db
      .prepare("SELECT id, session_id FROM messages WHERE status = 'streaming' ORDER BY created_at ASC")
      .all() as Array<{ id: string; session_id: string }>;

    if (rows.length === 0) return;

    const dedupBySession = new Map<string, string>();
    for (const r of rows) {
      dedupBySession.set(r.session_id, r.id);
    }
    for (const [sessionId, assistantMessageId] of dedupBySession.entries()) {
      this.interruptedOnBoot.push({ sessionId, assistantMessageId });
    }

    this.db
      .prepare("UPDATE messages SET status = 'interrupted', updated_at = ? WHERE status = 'streaming'")
      .run(Date.now());
  }

  private backfillLegacyMessageParents(): void {
    const legacySessions = this.db
      .prepare("SELECT id, active_leaf_id FROM sessions")
      .all() as Array<{ id: string; active_leaf_id: string | null }>;

    for (const sess of legacySessions) {
      const msgs = this.db
        .prepare("SELECT id, parent_id FROM messages WHERE session_id = ? ORDER BY created_at ASC, rowid ASC")
        .all(sess.id) as Array<{ id: string; parent_id: string | null }>;
      if (msgs.length === 0) continue;

      const hasAnyParent = msgs.some((m) => m.parent_id !== null);
      if (!hasAnyParent && !sess.active_leaf_id) {
        if (msgs.length > 1) {
          const updateStmt = this.db.prepare("UPDATE messages SET parent_id = ? WHERE id = ?");
          this.db.exec("BEGIN");
          try {
            for (let i = 1; i < msgs.length; i++) {
              updateStmt.run(msgs[i - 1].id, msgs[i].id);
            }
            this.db.exec("COMMIT");
          } catch (err) {
            this.db.exec("ROLLBACK");
            throw err;
          }
        }
        const lastId = msgs[msgs.length - 1].id;
        this.db.prepare("UPDATE sessions SET active_leaf_id = ? WHERE id = ?").run(lastId, sess.id);
      }
    }
  }

  private ensureDefaults(): void {
    const existingSettings = this.db.prepare("SELECT id FROM settings WHERE id = 1").get();
    if (!existingSettings) {
      this.db
        .prepare(
          "INSERT INTO settings (id, theme_mode, sidebar_collapsed, sidebar_sort_mode, new_session_draft, default_permission_mode) VALUES (1, 'system', 0, 'project', '', 'ask')",
        )
        .run();
    }

    const connCountRow = this.db.prepare("SELECT COUNT(*) AS cnt FROM connections").get() as { cnt: number };
    if (connCountRow.cnt === 0) {
      const now = Date.now();
      const preset = VENDOR_PRESETS["local-qwen4"];
      this.db
        .prepare(`
          INSERT INTO connections (
            id, name, preset_id, protocol, base_url, models_json, default_model_id,
            requires_api_key, has_api_key, is_local, enabled, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `)
        .run(
          "conn-local-qwen4",
          preset.displayName,
          preset.id,
          preset.protocol,
          preset.defaultBaseUrl,
          JSON.stringify(preset.defaultModels),
          preset.defaultModelId,
          0,
          0,
          1,
          1,
          now,
          now,
        );
    }
  }

  getSettings(): AppSettings {
    const row = this.db
      .prepare(
        "SELECT theme_mode, sidebar_collapsed, sidebar_sort_mode, new_session_draft, default_permission_mode FROM settings WHERE id = 1",
      )
      .get() as {
      theme_mode: string;
      sidebar_collapsed: number;
      sidebar_sort_mode: string;
      new_session_draft: string;
      default_permission_mode: string;
    };
    return {
      themeMode: (row?.theme_mode as ThemeMode) || "system",
      sidebarCollapsed: Boolean(row?.sidebar_collapsed),
      sidebarSortMode: normalizeSortMode(row?.sidebar_sort_mode),
      newSessionDraft: row?.new_session_draft ?? "",
      defaultPermissionMode: normalizePermissionMode(row?.default_permission_mode),
    };
  }

  updateSettings(patch: Partial<AppSettings>): AppSettings {
    const current = this.getSettings();
    const next: AppSettings = {
      themeMode: patch.themeMode ?? current.themeMode,
      sidebarCollapsed: patch.sidebarCollapsed ?? current.sidebarCollapsed,
      sidebarSortMode: patch.sidebarSortMode ? normalizeSortMode(patch.sidebarSortMode) : current.sidebarSortMode,
      newSessionDraft: patch.newSessionDraft ?? current.newSessionDraft,
      defaultPermissionMode: patch.defaultPermissionMode
        ? normalizePermissionMode(patch.defaultPermissionMode)
        : current.defaultPermissionMode,
    };
    this.db
      .prepare(
        "UPDATE settings SET theme_mode = ?, sidebar_collapsed = ?, sidebar_sort_mode = ?, new_session_draft = ?, default_permission_mode = ? WHERE id = 1",
      )
      .run(
        next.themeMode,
        next.sidebarCollapsed ? 1 : 0,
        next.sidebarSortMode,
        next.newSessionDraft,
        next.defaultPermissionMode,
      );
    return next;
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
  }): ProjectSummary {
    const now = Date.now();
    const maxRow = this.db.prepare("SELECT MAX(sort_order) AS maxOrder FROM projects").get() as {
      maxOrder: number | null;
    };
    const nextOrder = typeof maxRow?.maxOrder === "number" ? maxRow.maxOrder + 10 : 0;
    this.db
      .prepare(`
        INSERT INTO projects (id, name, folder_path, custom_instructions, collapsed, sort_order, created_at, updated_at)
        VALUES (?, ?, ?, ?, 0, ?, ?, ?)
      `)
      .run(
        params.id,
        params.name,
        params.folderPath ?? null,
        params.customInstructions ?? "",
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
    },
  ): ProjectSummary | undefined {
    const existing = this.getProject(projectId);
    if (!existing) return undefined;
    const now = Date.now();
    this.db
      .prepare(`
        UPDATE projects SET name = ?, folder_path = ?, custom_instructions = ?, collapsed = ?, updated_at = ?
        WHERE id = ?
      `)
      .run(
        patch.name !== undefined ? patch.name : existing.name,
        patch.folderPath !== undefined ? patch.folderPath : existing.folderPath,
        patch.customInstructions !== undefined ? patch.customInstructions : existing.customInstructions,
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

    return {
      queuedCountBySession,
      interruptedBySession,
      projectFolders: this.getProjectFolderMap(),
    };
  }

  listSessions(runningSessionIds: ReadonlySet<string>): SessionSummary[] {
    const rows = this.db
      .prepare("SELECT * FROM sessions ORDER BY pinned DESC, sort_order ASC, updated_at DESC, created_at DESC")
      .all() as Array<Record<string, unknown>>;
    const { queuedCountBySession, interruptedBySession, projectFolders } = this.getSessionMetaMaps();
    return rows.map((row) => {
      const id = String(row.id);
      const pid = row.project_id == null ? null : String(row.project_id);
      return rowToSessionSummary(
        row,
        runningSessionIds,
        queuedCountBySession.get(id) ?? 0,
        interruptedBySession.get(id) ?? false,
        pid ? (projectFolders.get(pid) ?? null) : null,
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
    const pid = row.project_id == null ? null : String(row.project_id);
    const projectFolder = pid ? (this.getProject(pid)?.folderPath ?? null) : null;
    return rowToSessionSummary(
      row,
      runningSessionIds,
      Number(qRow?.cnt ?? 0),
      Boolean(iRow?.hit),
      projectFolder,
    );
  }

  createSession(params: {
    id: string;
    title: string;
    connectionId: string;
    modelId: string;
    reasoningEffort: ReasoningEffort;
    projectId?: string | null;
    permissionMode?: PermissionMode;
    workspaceDir?: string | null;
  }): SessionSummary {
    const now = Date.now();
    const minRow = this.db.prepare("SELECT MIN(sort_order) AS minOrder FROM sessions").get() as {
      minOrder: number | null;
    };
    const nextSortOrder = typeof minRow?.minOrder === "number" ? minRow.minOrder - 10 : 0;
    const perm = params.permissionMode ?? this.getSettings().defaultPermissionMode;
    this.db
      .prepare(`
        INSERT INTO sessions (
          id, title, connection_id, model_id, reasoning_effort,
          project_id, permission_mode, workspace_dir,
          sandbox_path, sandbox_branch, sandbox_base_dir,
          pinned, sort_order, draft_text, active_leaf_id,
          created_at, updated_at
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, 0, ?, '', NULL, ?, ?)
      `)
      .run(
        params.id,
        params.title,
        params.connectionId,
        params.modelId,
        params.reasoningEffort,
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

  updateSessionModel(
    sessionId: string,
    connectionId: string,
    modelId: string,
    reasoningEffort: ReasoningEffort,
    runningSessionIds: ReadonlySet<string>,
  ): SessionSummary | undefined {
    const now = Date.now();
    this.db
      .prepare("UPDATE sessions SET connection_id = ?, model_id = ?, reasoning_effort = ?, updated_at = ? WHERE id = ?")
      .run(connectionId, modelId, reasoningEffort, now, sessionId);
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
    const hasInterrupted = branchView.visibleMessages.some((m) => m.status === "interrupted") || summary.hasInterrupted;
    return {
      summary: {
        ...summary,
        activeLeafId: branchView.effectiveLeafId,
        queuedCount: queuedMessages.length,
        hasInterrupted,
      },
      messages: branchView.visibleMessages,
      allMessages,
      queuedMessages,
      checkpoints,
      pendingApproval: null,
    };
  }

  insertMessage(msg: ChatMessage): void {
    this.db
      .prepare(`
        INSERT INTO messages (
          id, session_id, parent_id, role, content, quoted_text, referenced_files_json,
          reasoning_raw, thinking_segments_json, tool_calls_json, agent_steps_json,
          usage_json, connection_id, model_id, reasoning_effort, status, steered, error_text,
          created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        msg.id,
        msg.sessionId,
        msg.parentId ?? null,
        msg.role,
        msg.content,
        msg.quotedText ?? null,
        JSON.stringify(msg.referencedFiles ?? []),
        msg.reasoningRaw ?? null,
        JSON.stringify(msg.thinkingSegments),
        JSON.stringify(msg.toolCalls ?? []),
        msg.agentSteps ? JSON.stringify(msg.agentSteps) : null,
        msg.usage ? JSON.stringify(msg.usage) : null,
        msg.connectionId ?? null,
        msg.modelId ?? null,
        msg.reasoningEffort ?? null,
        msg.status,
        msg.steered ? 1 : 0,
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
          tool_calls_json = ?, agent_steps_json = ?,
          usage_json = ?, status = ?, steered = ?, error_text = ?, updated_at = ?
        WHERE id = ?
      `)
      .run(
        msg.content,
        msg.reasoningRaw ?? null,
        JSON.stringify(msg.thinkingSegments),
        JSON.stringify(msg.toolCalls ?? []),
        msg.agentSteps ? JSON.stringify(msg.agentSteps) : null,
        msg.usage ? JSON.stringify(msg.usage) : null,
        msg.status,
        msg.steered ? 1 : 0,
        msg.errorText ?? null,
        msg.updatedAt,
        msg.id,
      );
    this.touchSession(msg.sessionId, msg.updatedAt);
  }

  // ---- 检查点持久化 ----

  upsertCheckpoint(record: {
    id: string;
    sessionId: string;
    messageId: string | null;
    workspaceRoot: string;
    label: string;
    snapshots: StoredFileSnapshot[];
    reverted: boolean;
    createdAt: number;
  }): WorkspaceCheckpoint {
    const existing = this.db.prepare("SELECT id FROM checkpoints WHERE id = ?").get(record.id);
    const json = JSON.stringify(record.snapshots);
    if (existing) {
      this.db
        .prepare("UPDATE checkpoints SET label = ?, snapshots_json = ?, reverted = ? WHERE id = ?")
        .run(record.label, json, record.reverted ? 1 : 0, record.id);
    } else {
      this.db
        .prepare(`
          INSERT INTO checkpoints (id, session_id, message_id, workspace_root, label, snapshots_json, reverted, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        `)
        .run(
          record.id,
          record.sessionId,
          record.messageId,
          record.workspaceRoot,
          record.label,
          json,
          record.reverted ? 1 : 0,
          record.createdAt,
        );
    }
    return this.getCheckpointDetail(record.id)!.checkpoint;
  }

  listCheckpoints(sessionId: string): WorkspaceCheckpoint[] {
    const rows = this.db
      .prepare("SELECT * FROM checkpoints WHERE session_id = ? ORDER BY created_at ASC")
      .all(sessionId) as Array<Record<string, unknown>>;
    return rows.map((row) => rowToCheckpoint(row).checkpoint);
  }

  getCheckpointDetail(checkpointId: string): {
    checkpoint: WorkspaceCheckpoint;
    snapshots: StoredFileSnapshot[];
  } | undefined {
    const row = this.db.prepare("SELECT * FROM checkpoints WHERE id = ?").get(checkpointId) as
      | Record<string, unknown>
      | undefined;
    return row ? rowToCheckpoint(row) : undefined;
  }

  markCheckpointReverted(checkpointId: string): WorkspaceCheckpoint | undefined {
    this.db.prepare("UPDATE checkpoints SET reverted = 1 WHERE id = ?").run(checkpointId);
    return this.getCheckpointDetail(checkpointId)?.checkpoint;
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

function normalizeSortMode(raw: unknown): SidebarSortMode {
  if (raw === "time" || raw === "manual" || raw === "project") return raw;
  return "project";
}

function normalizePermissionMode(raw: unknown): PermissionMode {
  if (typeof raw === "string" && (PERMISSION_MODES as readonly string[]).includes(raw)) {
    return raw as PermissionMode;
  }
  return "ask";
}

function rowToConnection(row: Record<string, unknown>): ConnectionConfig {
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

function rowToProject(row: Record<string, unknown>): ProjectSummary {
  return {
    id: String(row.id),
    name: String(row.name),
    folderPath: row.folder_path == null ? null : String(row.folder_path),
    customInstructions: row.custom_instructions == null ? "" : String(row.custom_instructions),
    collapsed: Boolean(row.collapsed),
    sortOrder: Number(row.sort_order ?? 0),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

function rowToSessionSummary(
  row: Record<string, unknown>,
  runningSessionIds: ReadonlySet<string>,
  queuedCount: number,
  hasInterrupted: boolean,
  projectFolderPath: string | null,
): SessionSummary {
  const id = String(row.id);
  const workspaceDir = row.workspace_dir == null ? null : String(row.workspace_dir);
  const sandboxPath = row.sandbox_path == null ? null : String(row.sandbox_path);
  const sandboxBranch = row.sandbox_branch == null ? null : String(row.sandbox_branch);
  const sandboxBaseDir = row.sandbox_base_dir == null ? null : String(row.sandbox_base_dir);
  const effectiveWorkspaceDir = sandboxPath ?? workspaceDir ?? projectFolderPath ?? null;

  return {
    id,
    title: String(row.title),
    connectionId: String(row.connection_id),
    modelId: String(row.model_id),
    reasoningEffort: String(row.reasoning_effort) as ReasoningEffort,
    projectId: row.project_id == null ? null : String(row.project_id),
    permissionMode: normalizePermissionMode(row.permission_mode),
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
    isRunning: runningSessionIds.has(id),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

function rowToMessage(row: Record<string, unknown>): ChatMessage {
  const stepsParsed = row.agent_steps_json
    ? safeJsonParse<AgentStepRecord[] | undefined>(row.agent_steps_json, undefined)
    : undefined;
  return {
    id: String(row.id),
    sessionId: String(row.session_id),
    parentId: row.parent_id == null ? null : String(row.parent_id),
    role: row.role === "user" ? "user" : "assistant",
    content: String(row.content),
    quotedText: row.quoted_text == null ? undefined : String(row.quoted_text),
    referencedFiles: safeJsonParse<string[]>(row.referenced_files_json, []),
    reasoningRaw: row.reasoning_raw == null ? undefined : String(row.reasoning_raw),
    thinkingSegments: safeJsonParse<ThinkingSegment[]>(row.thinking_segments_json, []),
    toolCalls: safeJsonParse<ToolCallRecord[]>(row.tool_calls_json, []),
    agentSteps: stepsParsed,
    usage: row.usage_json ? safeJsonParse<TurnUsage | undefined>(row.usage_json, undefined) : undefined,
    connectionId: row.connection_id == null ? undefined : String(row.connection_id),
    modelId: row.model_id == null ? undefined : String(row.model_id),
    reasoningEffort: row.reasoning_effort == null ? undefined : (String(row.reasoning_effort) as ReasoningEffort),
    status: String(row.status) as ChatMessage["status"],
    steered: Boolean(row.steered),
    errorText: row.error_text == null ? undefined : String(row.error_text),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

function rowToCheckpoint(row: Record<string, unknown>): {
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

function rowToQueuedMessage(row: Record<string, unknown>): QueuedMessage {
  return {
    id: String(row.id),
    sessionId: String(row.session_id),
    content: String(row.content),
    createdAt: Number(row.created_at),
  };
}

function safeJsonParse<T>(raw: unknown, fallback: T): T {
  if (typeof raw !== "string" || !raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}
