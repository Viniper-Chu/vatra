import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { VENDOR_PRESETS, type ModelDescriptor, type ProviderProtocol, type ReasoningEffort, type VendorPresetId } from "../shared/model-presets";
import type {
  AppSettings,
  ChatMessage,
  ConnectionConfig,
  ConnectionSaveInput,
  SessionDetail,
  SessionSummary,
  ThemeMode,
  ThinkingSegment,
  TurnUsage,
} from "../shared/protocol";

export interface VatreDatabaseOptions {
  dbPath: string;
}

export function defaultDataDir(appName = "Vatre"): string {
  if (process.platform === "darwin") {
    return join(process.env.HOME || "", "Library", "Application Support", appName);
  }
  return join(process.env.APPDATA || process.env.HOME || ".", appName);
}

export class VatreDatabase {
  readonly db: DatabaseSync;

  constructor(options: VatreDatabaseOptions) {
    mkdirSync(dirname(options.dbPath), { recursive: true });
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

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS settings (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        theme_mode TEXT NOT NULL DEFAULT 'system',
        sidebar_collapsed INTEGER NOT NULL DEFAULT 0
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

      CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        connection_id TEXT NOT NULL,
        model_id TEXT NOT NULL,
        reasoning_effort TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS messages (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        role TEXT NOT NULL CHECK (role IN ('user', 'assistant')),
        content TEXT NOT NULL,
        reasoning_raw TEXT,
        thinking_segments_json TEXT NOT NULL DEFAULT '[]',
        usage_json TEXT,
        connection_id TEXT,
        model_id TEXT,
        reasoning_effort TEXT,
        status TEXT NOT NULL DEFAULT 'completed',
        error_text TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_messages_session_created
        ON messages(session_id, created_at ASC);
      CREATE INDEX IF NOT EXISTS idx_sessions_updated
        ON sessions(updated_at DESC);
    `);
  }

  private ensureDefaults(): void {
    const existingSettings = this.db.prepare("SELECT id FROM settings WHERE id = 1").get();
    if (!existingSettings) {
      this.db.prepare("INSERT INTO settings (id, theme_mode, sidebar_collapsed) VALUES (1, 'system', 0)").run();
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
      .prepare("SELECT theme_mode, sidebar_collapsed FROM settings WHERE id = 1")
      .get() as { theme_mode: string; sidebar_collapsed: number };
    return {
      themeMode: (row?.theme_mode as ThemeMode) || "system",
      sidebarCollapsed: Boolean(row?.sidebar_collapsed),
    };
  }

  updateSettings(patch: Partial<AppSettings>): AppSettings {
    const current = this.getSettings();
    const next: AppSettings = {
      themeMode: patch.themeMode ?? current.themeMode,
      sidebarCollapsed: patch.sidebarCollapsed ?? current.sidebarCollapsed,
    };
    this.db
      .prepare("UPDATE settings SET theme_mode = ?, sidebar_collapsed = ? WHERE id = 1")
      .run(next.themeMode, next.sidebarCollapsed ? 1 : 0);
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

  listSessions(runningSessionIds: ReadonlySet<string>): SessionSummary[] {
    const rows = this.db
      .prepare("SELECT * FROM sessions ORDER BY updated_at DESC, created_at DESC")
      .all() as Array<Record<string, unknown>>;
    return rows.map((row) => rowToSessionSummary(row, runningSessionIds));
  }

  getSessionSummary(sessionId: string, runningSessionIds: ReadonlySet<string>): SessionSummary | undefined {
    const row = this.db.prepare("SELECT * FROM sessions WHERE id = ?").get(sessionId) as Record<string, unknown> | undefined;
    return row ? rowToSessionSummary(row, runningSessionIds) : undefined;
  }

  createSession(params: {
    id: string;
    title: string;
    connectionId: string;
    modelId: string;
    reasoningEffort: ReasoningEffort;
  }): SessionSummary {
    const now = Date.now();
    this.db
      .prepare(`
        INSERT INTO sessions (id, title, connection_id, model_id, reasoning_effort, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `)
      .run(params.id, params.title, params.connectionId, params.modelId, params.reasoningEffort, now, now);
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

  deleteSession(sessionId: string): void {
    this.db.prepare("DELETE FROM sessions WHERE id = ?").run(sessionId);
  }

  touchSession(sessionId: string, at = Date.now()): void {
    this.db.prepare("UPDATE sessions SET updated_at = ? WHERE id = ?").run(at, sessionId);
  }

  listMessages(sessionId: string): ChatMessage[] {
    const rows = this.db
      .prepare("SELECT * FROM messages WHERE session_id = ? ORDER BY created_at ASC")
      .all(sessionId) as Array<Record<string, unknown>>;
    return rows.map(rowToMessage);
  }

  getSessionDetail(sessionId: string, runningSessionIds: ReadonlySet<string>): SessionDetail | undefined {
    const summary = this.getSessionSummary(sessionId, runningSessionIds);
    if (!summary) return undefined;
    return {
      summary,
      messages: this.listMessages(sessionId),
    };
  }

  insertMessage(msg: ChatMessage): void {
    this.db
      .prepare(`
        INSERT INTO messages (
          id, session_id, role, content, reasoning_raw, thinking_segments_json,
          usage_json, connection_id, model_id, reasoning_effort, status, error_text,
          created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        msg.id,
        msg.sessionId,
        msg.role,
        msg.content,
        msg.reasoningRaw ?? null,
        JSON.stringify(msg.thinkingSegments),
        msg.usage ? JSON.stringify(msg.usage) : null,
        msg.connectionId ?? null,
        msg.modelId ?? null,
        msg.reasoningEffort ?? null,
        msg.status,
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
          usage_json = ?, status = ?, error_text = ?, updated_at = ?
        WHERE id = ?
      `)
      .run(
        msg.content,
        msg.reasoningRaw ?? null,
        JSON.stringify(msg.thinkingSegments),
        msg.usage ? JSON.stringify(msg.usage) : null,
        msg.status,
        msg.errorText ?? null,
        msg.updatedAt,
        msg.id,
      );
    this.touchSession(msg.sessionId, msg.updatedAt);
  }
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

function rowToSessionSummary(row: Record<string, unknown>, runningSessionIds: ReadonlySet<string>): SessionSummary {
  const id = String(row.id);
  return {
    id,
    title: String(row.title),
    connectionId: String(row.connection_id),
    modelId: String(row.model_id),
    reasoningEffort: String(row.reasoning_effort) as ReasoningEffort,
    isRunning: runningSessionIds.has(id),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

function rowToMessage(row: Record<string, unknown>): ChatMessage {
  return {
    id: String(row.id),
    sessionId: String(row.session_id),
    role: row.role === "user" ? "user" : "assistant",
    content: String(row.content),
    reasoningRaw: row.reasoning_raw == null ? undefined : String(row.reasoning_raw),
    thinkingSegments: safeJsonParse<ThinkingSegment[]>(row.thinking_segments_json, []),
    usage: row.usage_json ? safeJsonParse<TurnUsage | undefined>(row.usage_json, undefined) : undefined,
    connectionId: row.connection_id == null ? undefined : String(row.connection_id),
    modelId: row.model_id == null ? undefined : String(row.model_id),
    reasoningEffort: row.reasoning_effort == null ? undefined : (String(row.reasoning_effort) as ReasoningEffort),
    status: String(row.status) as ChatMessage["status"],
    errorText: row.error_text == null ? undefined : String(row.error_text),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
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
