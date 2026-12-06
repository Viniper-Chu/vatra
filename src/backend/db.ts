import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { resolveBranchView } from "../shared/branch-tree";
import { VENDOR_PRESETS, type ModelDescriptor, type ProviderProtocol, type ReasoningEffort, type VendorPresetId } from "../shared/model-presets";
import {
  PERMISSION_MODES,
  type AgentPhase,
  type AgentStepRecord,
  type AppSettings,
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
  type ConnectionSaveInput,
  type McpServerConfig,
  type McpTransport,
  type ModelCombo,
  type PermissionMode,
  type PlanHandoffRecord,
  type ProjectIconKind,
  type ProjectSummary,
  type QueuedMessage,
  type SessionDetail,
  type SessionGoalState,
  type SessionSearchHit,
  type SessionSummary,
  type SidebarSortMode,
  type SubagentRunRecord,
  type TaskStepItem,
  type ThemeMode,
  type ThinkingSegment,
  type ToolCallRecord,
  type TurnUsage,
  type UsageAnalyticsSummary,
  type UsageDailyBucket,
  type UsageModelRow,
  type UsagePhaseBreakdown,
  type UsageRangeKey,
  type WorkbenchArtifact,
  type WorkbenchArtifactMeta,
  type WorkflowMode,
  type WorkspaceCheckpoint,
} from "../shared/protocol";
import { REASONING_EFFORTS } from "../shared/model-presets";
import { resolveLocalCuaDriverBinary } from "./mcp-client";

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

function normalizeSidebarWidth(raw: unknown): number {
  const num = typeof raw === "number" ? raw : Number(raw);
  if (Number.isFinite(num) && num > 0) {
    return Math.round(Math.min(380, Math.max(204, num)));
  }
  return 248;
}

export class VatreDatabase {
  readonly db: DatabaseSync;
  readonly dbPath: string;
  readonly dataDir: string;
  readonly interruptedOnBoot: InterruptedBootRecord[] = [];

  constructor(options: VatreDatabaseOptions) {
    this.dbPath = options.dbPath;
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
        font_scale TEXT NOT NULL DEFAULT 'default',
        sidebar_collapsed INTEGER NOT NULL DEFAULT 0,
        sidebar_width INTEGER NOT NULL DEFAULT 248,
        sidebar_sort_mode TEXT NOT NULL DEFAULT 'project',
        new_session_draft TEXT NOT NULL DEFAULT '',
        default_permission_mode TEXT NOT NULL DEFAULT 'ask',
        default_dual_model_enabled INTEGER NOT NULL DEFAULT 0,
        default_combo_id TEXT,
        default_planner_connection_id TEXT NOT NULL DEFAULT 'conn-local-qwen4',
        default_planner_model_id TEXT NOT NULL DEFAULT 'qwen4-35b-a3b',
        default_planner_effort TEXT NOT NULL DEFAULT 'high',
        default_executor_connection_id TEXT NOT NULL DEFAULT 'conn-local-qwen4',
        default_executor_model_id TEXT NOT NULL DEFAULT 'qwen4-35b-a3b',
        default_executor_effort TEXT NOT NULL DEFAULT 'low',
        disabled_skill_paths_json TEXT NOT NULL DEFAULT '[]',
        question_bank_dirs_json TEXT NOT NULL DEFAULT '[]'
      );

      CREATE TABLE IF NOT EXISTS mcp_servers (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        transport TEXT NOT NULL DEFAULT 'stdio',
        builtin_id TEXT,
        command TEXT,
        args_json TEXT NOT NULL DEFAULT '[]',
        url TEXT,
        enabled INTEGER NOT NULL DEFAULT 1,
        tool_names_json TEXT NOT NULL DEFAULT '[]',
        last_status TEXT,
        last_message TEXT,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS model_combos (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        planner_connection_id TEXT NOT NULL,
        planner_model_id TEXT NOT NULL,
        planner_effort TEXT NOT NULL,
        executor_connection_id TEXT NOT NULL,
        executor_model_id TEXT NOT NULL,
        executor_effort TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS automations (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        prompt TEXT NOT NULL,
        frequency TEXT NOT NULL DEFAULT 'daily',
        schedule_text TEXT NOT NULL DEFAULT '每天 09:00',
        project_id TEXT,
        enabled INTEGER NOT NULL DEFAULT 1,
        last_run_at INTEGER,
        next_run_at INTEGER,
        last_status TEXT NOT NULL DEFAULT 'idle',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS automation_runs (
        id TEXT PRIMARY KEY,
        automation_id TEXT NOT NULL,
        automation_name TEXT NOT NULL,
        session_id TEXT,
        project_id TEXT,
        status TEXT NOT NULL DEFAULT 'running',
        summary TEXT NOT NULL DEFAULT '',
        unread INTEGER NOT NULL DEFAULT 1,
        started_at INTEGER NOT NULL,
        completed_at INTEGER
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
        icon_kind TEXT NOT NULL DEFAULT 'folder',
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
        dual_model_enabled INTEGER NOT NULL DEFAULT 0,
        combo_id TEXT,
        planner_connection_id TEXT,
        planner_model_id TEXT,
        planner_reasoning_effort TEXT,
        executor_connection_id TEXT,
        executor_model_id TEXT,
        executor_reasoning_effort TEXT,
        project_id TEXT,
        permission_mode TEXT NOT NULL DEFAULT 'ask',
        workspace_dir TEXT,
        sandbox_path TEXT,
        sandbox_branch TEXT,
        sandbox_base_dir TEXT,
        workflow_mode TEXT NOT NULL DEFAULT 'default',
        goal_state_json TEXT,
        pinned INTEGER NOT NULL DEFAULT 0,
        sort_order INTEGER NOT NULL DEFAULT 0,
        draft_text TEXT NOT NULL DEFAULT '',
        active_leaf_id TEXT,
        context_summary TEXT,
        compacted_until_msg_id TEXT,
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
        attachments_json TEXT NOT NULL DEFAULT '[]',
        reasoning_raw TEXT,
        thinking_segments_json TEXT NOT NULL DEFAULT '[]',
        tool_calls_json TEXT NOT NULL DEFAULT '[]',
        plan_handoffs_json TEXT,
        agent_steps_json TEXT,
        workflow_mode TEXT,
        task_steps_json TEXT,
        question_records_json TEXT NOT NULL DEFAULT '[]',
        artifact_ids_json TEXT NOT NULL DEFAULT '[]',
        blind_verifications_json TEXT NOT NULL DEFAULT '[]',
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

      CREATE TABLE IF NOT EXISTS session_artifacts (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        message_id TEXT,
        kind TEXT NOT NULL,
        title TEXT NOT NULL,
        content TEXT NOT NULL,
        meta_json TEXT NOT NULL DEFAULT '{}',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS usage_events (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        message_id TEXT NOT NULL,
        connection_id TEXT NOT NULL,
        connection_name TEXT NOT NULL,
        model_id TEXT NOT NULL,
        phase TEXT NOT NULL CHECK (phase IN ('single', 'plan', 'execute')),
        input_tokens INTEGER NOT NULL DEFAULT 0,
        output_tokens INTEGER NOT NULL DEFAULT 0,
        reasoning_tokens INTEGER NOT NULL DEFAULT 0,
        cache_read_tokens INTEGER NOT NULL DEFAULT 0,
        prompt_ms INTEGER,
        tokens_per_second REAL,
        created_at INTEGER NOT NULL
      );
    `);

    // 幂等补齐阶段 1A / 1B / 2 / 2B / 第一板块升级新增列
    this.ensureColumn("settings", "font_scale", "TEXT NOT NULL DEFAULT 'default'");
    this.ensureColumn("settings", "sidebar_width", "INTEGER NOT NULL DEFAULT 248");
    this.ensureColumn("settings", "sidebar_sort_mode", "TEXT NOT NULL DEFAULT 'project'");
    this.ensureColumn("settings", "new_session_draft", "TEXT NOT NULL DEFAULT ''");
    this.ensureColumn("settings", "default_permission_mode", "TEXT NOT NULL DEFAULT 'ask'");
    this.ensureColumn("settings", "default_dual_model_enabled", "INTEGER NOT NULL DEFAULT 0");
    this.ensureColumn("settings", "default_combo_id", "TEXT");
    this.ensureColumn("settings", "default_planner_connection_id", "TEXT NOT NULL DEFAULT 'conn-local-qwen4'");
    this.ensureColumn("settings", "default_planner_model_id", "TEXT NOT NULL DEFAULT 'qwen4-35b-a3b'");
    this.ensureColumn("settings", "default_planner_effort", "TEXT NOT NULL DEFAULT 'high'");
    this.ensureColumn("settings", "default_executor_connection_id", "TEXT NOT NULL DEFAULT 'conn-local-qwen4'");
    this.ensureColumn("settings", "default_executor_model_id", "TEXT NOT NULL DEFAULT 'qwen4-35b-a3b'");
    this.ensureColumn("settings", "default_executor_effort", "TEXT NOT NULL DEFAULT 'low'");
    this.ensureColumn("settings", "disabled_skill_paths_json", "TEXT NOT NULL DEFAULT '[]'");
    this.ensureColumn("settings", "question_bank_dirs_json", "TEXT NOT NULL DEFAULT '[]'");
    this.ensureColumn("settings", "update_repo", "TEXT NOT NULL DEFAULT 'Viniper-Chu/vatre'");

    this.ensureColumn("projects", "custom_instructions", "TEXT NOT NULL DEFAULT ''");
    this.ensureColumn("projects", "icon_kind", "TEXT NOT NULL DEFAULT 'folder'");

    this.ensureColumn("sessions", "project_id", "TEXT");
    this.ensureColumn("sessions", "dual_model_enabled", "INTEGER NOT NULL DEFAULT 0");
    this.ensureColumn("sessions", "combo_id", "TEXT");
    this.ensureColumn("sessions", "planner_connection_id", "TEXT");
    this.ensureColumn("sessions", "planner_model_id", "TEXT");
    this.ensureColumn("sessions", "planner_reasoning_effort", "TEXT");
    this.ensureColumn("sessions", "executor_connection_id", "TEXT");
    this.ensureColumn("sessions", "executor_model_id", "TEXT");
    this.ensureColumn("sessions", "executor_reasoning_effort", "TEXT");
    this.ensureColumn("sessions", "permission_mode", "TEXT NOT NULL DEFAULT 'ask'");
    this.ensureColumn("sessions", "workspace_dir", "TEXT");
    this.ensureColumn("sessions", "sandbox_path", "TEXT");
    this.ensureColumn("sessions", "sandbox_branch", "TEXT");
    this.ensureColumn("sessions", "sandbox_base_dir", "TEXT");
    this.ensureColumn("sessions", "pinned", "INTEGER NOT NULL DEFAULT 0");
    this.ensureColumn("sessions", "workflow_mode", "TEXT NOT NULL DEFAULT 'default'");
    this.ensureColumn("sessions", "goal_state_json", "TEXT");
    this.ensureColumn("sessions", "sort_order", "INTEGER NOT NULL DEFAULT 0");
    this.ensureColumn("sessions", "draft_text", "TEXT NOT NULL DEFAULT ''");
    this.ensureColumn("sessions", "active_leaf_id", "TEXT");
    this.ensureColumn("sessions", "context_summary", "TEXT");
    this.ensureColumn("sessions", "compacted_until_msg_id", "TEXT");

    this.ensureColumn("messages", "parent_id", "TEXT");
    this.ensureColumn("messages", "quoted_text", "TEXT");
    this.ensureColumn("messages", "referenced_files_json", "TEXT NOT NULL DEFAULT '[]'");
    this.ensureColumn("messages", "attachments_json", "TEXT NOT NULL DEFAULT '[]'");
    this.ensureColumn("messages", "tool_calls_json", "TEXT NOT NULL DEFAULT '[]'");
    this.ensureColumn("messages", "plan_handoffs_json", "TEXT");
    this.ensureColumn("messages", "agent_steps_json", "TEXT");
    this.ensureColumn("messages", "workflow_mode", "TEXT");
    this.ensureColumn("messages", "task_steps_json", "TEXT");
    this.ensureColumn("messages", "question_records_json", "TEXT NOT NULL DEFAULT '[]'");
    this.ensureColumn("messages", "artifact_ids_json", "TEXT NOT NULL DEFAULT '[]'");
    this.ensureColumn("messages", "blind_verifications_json", "TEXT NOT NULL DEFAULT '[]'");
    this.ensureColumn("messages", "subagent_runs_json", "TEXT NOT NULL DEFAULT '[]'");
    this.ensureColumn("messages", "steered", "INTEGER NOT NULL DEFAULT 0");

    this.ensureColumn("automations", "last_run_at", "INTEGER");
    this.ensureColumn("automations", "next_run_at", "INTEGER");
    this.ensureColumn("automations", "last_status", "TEXT NOT NULL DEFAULT 'idle'");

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
      CREATE INDEX IF NOT EXISTS idx_artifacts_session
        ON session_artifacts(session_id, updated_at DESC);
      CREATE INDEX IF NOT EXISTS idx_usage_events_created
        ON usage_events(created_at ASC);
      CREATE INDEX IF NOT EXISTS idx_automation_runs_started
        ON automation_runs(started_at DESC);
    `);

    this.reconcileInterruptedStreaming();
    this.backfillLegacyMessageParents();
    this.backfillLegacyUsageEvents();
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
    this.backfillLegacyMessageParentsEnd();
  }

  private backfillLegacyMessageParentsEnd(): void {
    // 兼容占位，实际回填已内嵌至 backfillLegacyMessageParents
  }

  private backfillLegacyUsageEvents(): void {
    const cntRow = this.db.prepare("SELECT COUNT(*) AS cnt FROM usage_events").get() as { cnt: number };
    if (Number(cntRow?.cnt ?? 0) > 0) return;

    const rows = this.db
      .prepare(`
        SELECT m.id, m.session_id, m.connection_id, m.model_id, m.usage_json, m.created_at,
               s.connection_id AS s_conn, s.model_id AS s_model
        FROM messages m
        LEFT JOIN sessions s ON s.id = m.session_id
        WHERE m.role = 'assistant' AND m.usage_json IS NOT NULL
        ORDER BY m.created_at ASC
      `)
      .all() as Array<Record<string, unknown>>;
    if (rows.length === 0) return;

    const connRows = this.db.prepare("SELECT id, name FROM connections").all() as Array<{ id: string; name: string }>;
    const connNameMap = new Map(connRows.map((c) => [c.id, c.name]));

    const stmt = this.db.prepare(`
      INSERT INTO usage_events (
        id, session_id, message_id, connection_id, connection_name, model_id, phase,
        input_tokens, output_tokens, reasoning_tokens, cache_read_tokens, prompt_ms, tokens_per_second, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, 'single', ?, ?, ?, ?, ?, ?, ?)
    `);

    this.db.exec("BEGIN");
    try {
      for (const r of rows) {
        const usage = safeJsonParse<TurnUsage | null>(r.usage_json, null);
        if (!usage) continue;
        const connId = String(r.connection_id ?? r.s_conn ?? "unknown");
        const modelId = String(r.model_id ?? r.s_model ?? "unknown");
        const connName = connNameMap.get(connId) ?? connId;
        stmt.run(
          `ue_legacy_${String(r.id)}`,
          String(r.session_id),
          String(r.id),
          connId,
          connName,
          modelId,
          Math.max(0, Math.trunc(usage.inputTokens ?? 0)),
          Math.max(0, Math.trunc(usage.outputTokens ?? 0)),
          Math.max(0, Math.trunc(usage.reasoningTokens ?? 0)),
          Math.max(0, Math.trunc(usage.cacheReadTokens ?? 0)),
          usage.promptMs ?? null,
          usage.tokensPerSecond ?? null,
          Number(r.created_at ?? Date.now()),
        );
      }
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  private ensureDefaults(): void {
    const existingSettings = this.db.prepare("SELECT id FROM settings WHERE id = 1").get();
    if (!existingSettings) {
      this.db
        .prepare(
          `INSERT INTO settings (
            id, theme_mode, sidebar_collapsed, sidebar_sort_mode, new_session_draft, default_permission_mode,
            default_dual_model_enabled, default_planner_connection_id, default_planner_model_id, default_planner_effort,
            default_executor_connection_id, default_executor_model_id, default_executor_effort
          ) VALUES (1, 'system', 0, 'project', '', 'ask', 0, 'conn-local-qwen4', 'qwen4-35b-a3b', 'high', 'conn-local-qwen4', 'qwen4-35b-a3b', 'low')`,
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

    const comboCountRow = this.db.prepare("SELECT COUNT(*) AS cnt FROM model_combos").get() as { cnt: number };
    if (comboCountRow.cnt === 0) {
      const now = Date.now();
      this.db
        .prepare(`
          INSERT INTO model_combos (
            id, name, planner_connection_id, planner_model_id, planner_effort,
            executor_connection_id, executor_model_id, executor_effort, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `)
        .run(
          "combo-default-qwen4",
          "深思规划与高速执行",
          "conn-local-qwen4",
          "qwen4-35b-a3b",
          "high",
          "conn-local-qwen4",
          "qwen4-35b-a3b",
          "low",
          now,
          now,
        );
    }

    const nowMcp = Date.now();
    const mathSolverRow = this.db
      .prepare("SELECT id, tool_names_json FROM mcp_servers WHERE id = 'builtin-math-solver'")
      .get() as { id?: string; tool_names_json?: string } | undefined;
    const solverTools = ["math_sympy_solve", "math_generate_plot"];
    if (!mathSolverRow) {
      this.db
        .prepare(`
          INSERT INTO mcp_servers (
            id, name, description, transport, builtin_id, command, args_json, url, enabled,
            tool_names_json, last_status, last_message, updated_at
          ) VALUES (?, ?, ?, 'builtin', 'vatre-math-solver', NULL, '[]', NULL, 1, ?, 'ready', ?, ?)
        `)
        .run(
          "builtin-math-solver",
          "vatre-math-solver (SymPy 1.14)",
          "内置 Python 3.14 + SymPy 符号计算与精确矢量配图引擎：导数/极值/积分/几何投影精确计算与 SVG/TikZ 绘图。",
          JSON.stringify(solverTools),
          "内置本地求解与配图引擎就绪",
          nowMcp,
        );
    } else if (!String(mathSolverRow.tool_names_json ?? "").includes("math_generate_plot")) {
      this.db
        .prepare("UPDATE mcp_servers SET tool_names_json = ?, description = ?, updated_at = ? WHERE id = 'builtin-math-solver'")
        .run(
          JSON.stringify(solverTools),
          "内置 Python 3.14 + SymPy 符号计算与精确矢量配图引擎：导数/极值/积分/几何投影精确计算与 SVG/TikZ 绘图。",
          nowMcp,
        );
    }

    const hasQuestionBank = this.db
      .prepare("SELECT id FROM mcp_servers WHERE id = 'builtin-question-bank'")
      .get();
    if (!hasQuestionBank) {
      this.db
        .prepare(`
          INSERT INTO mcp_servers (
            id, name, description, transport, builtin_id, command, args_json, url, enabled,
            tool_names_json, last_status, last_message, updated_at
          ) VALUES (?, ?, ?, 'builtin', 'vatre-question-bank', NULL, '[]', NULL, 1, ?, 'ready', ?, ?)
        `)
        .run(
          "builtin-question-bank",
          "vatre-question-bank (本地题库查重)",
          "CPU 检索本地 SQLite / TeX / Markdown 数学题库并计算相似度、标出原题定位与配图标记。",
          JSON.stringify(["search_question_bank"]),
          "内置本地检索工具就绪",
          nowMcp,
        );
    }

    const hasMathDoc = this.db
      .prepare("SELECT id FROM mcp_servers WHERE id = 'builtin-math-doc'")
      .get();
    if (!hasMathDoc) {
      this.db
        .prepare(`
          INSERT INTO mcp_servers (
            id, name, description, transport, builtin_id, command, args_json, url, enabled,
            tool_names_json, last_status, last_message, updated_at
          ) VALUES (?, ?, ?, 'builtin', 'vatre-math-doc', NULL, '[]', NULL, 1, ?, 'ready', ?, ?)
        `)
        .run(
          "builtin-math-doc",
          "vatre-math-doc (师生双版讲义与办公文档)",
          "Obsidian 排版规范自检与 XeLaTeX 师生双版 PDF（真实学生页码反填）、保留格式 DOCX 局部编辑及通用 Word/Excel/PDF 工具。",
          JSON.stringify(["math_doc_manage", "office_document_tool"]),
          "内置排版与文档引擎就绪",
          nowMcp,
        );
    }

    const hasShuyanqiao = this.db
      .prepare("SELECT id FROM mcp_servers WHERE id = 'builtin-shuyanqiao'")
      .get();
    if (!hasShuyanqiao) {
      this.db
        .prepare(`
          INSERT INTO mcp_servers (
            id, name, description, transport, builtin_id, command, args_json, url, enabled,
            tool_names_json, last_status, last_message, updated_at
          ) VALUES (?, ?, ?, 'builtin', 'vatre-shuyanqiao', NULL, '[]', ?, 1, ?, 'ready', ?, ?)
        `)
        .run(
          "builtin-shuyanqiao",
          "vatre-shuyanqiao (数研桥 18765 对照修复)",
          "直连本机 18765 OCR 与排版规整服务（绕过系统代理），支持原页裁图对照、公式修复与文件/SQLite 写回。",
          "http://127.0.0.1:18765",
          JSON.stringify(["shuyanqiao_ocr_repair"]),
          "数研桥直连与离线修复桥接就绪",
          nowMcp,
        );
    }

    const cuaBin = resolveLocalCuaDriverBinary();
    const hasCua = this.db
      .prepare("SELECT id FROM mcp_servers WHERE id = 'local-cua-driver'")
      .get();
    if (cuaBin && !hasCua) {
      const cuaToolNames = [
        "list_apps",
        "list_windows",
        "get_window_state",
        "verify_state",
        "launch_app",
        "kill_app",
        "agent_display",
        "bring_to_front",
        "set_window_frame",
        "invoke_menu",
        "click",
        "double_click",
        "right_click",
        "drag",
        "type_text",
        "press_key",
        "hotkey",
        "set_value",
        "scroll",
        "clipboard_read",
        "clipboard_write",
        "get_screen_size",
        "get_desktop_state",
        "get_accessibility_tree",
        "parse_visual_regions",
      ];
      this.db
        .prepare(`
          INSERT INTO mcp_servers (
            id, name, description, transport, builtin_id, command, args_json, url, enabled,
            tool_names_json, last_status, last_message, updated_at
          ) VALUES (?, ?, ?, 'stdio', NULL, ?, ?, NULL, 1, ?, 'ready', ?, ?)
        `)
        .run(
          "local-cua-driver",
          "cua-driver (桌面 GUI 操控)",
          "驱动 macOS 原生桌面应用：读取窗口与无障碍元素树快照、鼠标点击拖拽、键盘快捷键输入与菜单调用（常驻会话）。",
          cuaBin,
          JSON.stringify(["mcp"]),
          JSON.stringify(cuaToolNames),
          "已自动探测并就绪本机 cua-driver 桌面操控 MCP",
          nowMcp,
        );
    }
  }

  getSettings(): AppSettings {
    const row = this.db
      .prepare(
        `SELECT theme_mode, font_scale, sidebar_collapsed, sidebar_width, sidebar_sort_mode, new_session_draft, default_permission_mode,
                default_dual_model_enabled, default_combo_id, default_planner_connection_id, default_planner_model_id, default_planner_effort,
                default_executor_connection_id, default_executor_model_id, default_executor_effort, question_bank_dirs_json, update_repo
         FROM settings WHERE id = 1`,
      )
      .get() as Record<string, unknown>;
    return {
      themeMode: (row?.theme_mode as ThemeMode) || "system",
      fontScale: normalizeFontScale(row?.font_scale),
      sidebarCollapsed: Boolean(row?.sidebar_collapsed),
      sidebarWidth: normalizeSidebarWidth(row?.sidebar_width),
      sidebarSortMode: normalizeSortMode(row?.sidebar_sort_mode),
      newSessionDraft: row?.new_session_draft == null ? "" : String(row.new_session_draft),
      defaultPermissionMode: normalizePermissionMode(row?.default_permission_mode),
      defaultDualModelEnabled: Boolean(row?.default_dual_model_enabled),
      defaultComboId: row?.default_combo_id == null ? null : String(row.default_combo_id),
      defaultPlannerConnectionId: String(row?.default_planner_connection_id || "conn-local-qwen4"),
      defaultPlannerModelId: String(row?.default_planner_model_id || "qwen4-35b-a3b"),
      defaultPlannerEffort: normalizeEffort(row?.default_planner_effort, "high"),
      defaultExecutorConnectionId: String(row?.default_executor_connection_id || "conn-local-qwen4"),
      defaultExecutorModelId: String(row?.default_executor_model_id || "qwen4-35b-a3b"),
      defaultExecutorEffort: normalizeEffort(row?.default_executor_effort, "low"),
      questionBankDirs: safeJsonParse<string[]>(row?.question_bank_dirs_json, []).filter(
        (x) => typeof x === "string" && x.trim().length > 0,
      ),
      updateRepo: row?.update_repo == null ? "Viniper-Chu/vatre" : String(row.update_repo).trim() || "Viniper-Chu/vatre",
    };
  }

  updateSettings(patch: Partial<AppSettings>): AppSettings {
    const current = this.getSettings();
    const next: AppSettings = {
      themeMode: patch.themeMode ?? current.themeMode,
      fontScale: patch.fontScale ? normalizeFontScale(patch.fontScale) : current.fontScale,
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
      updateRepo: patch.updateRepo !== undefined ? patch.updateRepo.trim() || "Viniper-Chu/vatre" : current.updateRepo,
    };
    this.db
      .prepare(
        `UPDATE settings SET
           theme_mode = ?, font_scale = ?, sidebar_collapsed = ?, sidebar_width = ?, sidebar_sort_mode = ?, new_session_draft = ?, default_permission_mode = ?,
           default_dual_model_enabled = ?, default_combo_id = ?, default_planner_connection_id = ?, default_planner_model_id = ?, default_planner_effort = ?,
           default_executor_connection_id = ?, default_executor_model_id = ?, default_executor_effort = ?, question_bank_dirs_json = ?, update_repo = ?
         WHERE id = 1`,
      )
      .run(
        next.themeMode,
        next.fontScale,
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
    const rows = this.db
      .prepare("SELECT * FROM model_combos ORDER BY created_at ASC")
      .all() as Array<Record<string, unknown>>;
    return rows.map(rowToModelCombo);
  }

  getModelCombo(id: string): ModelCombo | undefined {
    const row = this.db.prepare("SELECT * FROM model_combos WHERE id = ?").get(id) as
      | Record<string, unknown>
      | undefined;
    return row ? rowToModelCombo(row) : undefined;
  }

  upsertModelCombo(params: {
    id: string;
    name: string;
    plannerConnectionId: string;
    plannerModelId: string;
    plannerEffort: ReasoningEffort;
    executorConnectionId: string;
    executorModelId: string;
    executorEffort: ReasoningEffort;
    setAsDefault?: boolean;
  }): ModelCombo {
    const now = Date.now();
    const existing = this.getModelCombo(params.id);
    if (existing) {
      this.db
        .prepare(`
          UPDATE model_combos SET
            name = ?, planner_connection_id = ?, planner_model_id = ?, planner_effort = ?,
            executor_connection_id = ?, executor_model_id = ?, executor_effort = ?, updated_at = ?
          WHERE id = ?
        `)
        .run(
          params.name,
          params.plannerConnectionId,
          params.plannerModelId,
          params.plannerEffort,
          params.executorConnectionId,
          params.executorModelId,
          params.executorEffort,
          now,
          params.id,
        );
      this.db
        .prepare(`
          UPDATE sessions SET
            dual_model_enabled = 1,
            planner_connection_id = ?, planner_model_id = ?, planner_reasoning_effort = ?,
            executor_connection_id = ?, executor_model_id = ?, executor_reasoning_effort = ?
          WHERE combo_id = ?
        `)
        .run(
          params.plannerConnectionId,
          params.plannerModelId,
          params.plannerEffort,
          params.executorConnectionId,
          params.executorModelId,
          params.executorEffort,
          params.id,
        );
    } else {
      this.db
        .prepare(`
          INSERT INTO model_combos (
            id, name, planner_connection_id, planner_model_id, planner_effort,
            executor_connection_id, executor_model_id, executor_effort, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `)
        .run(
          params.id,
          params.name,
          params.plannerConnectionId,
          params.plannerModelId,
          params.plannerEffort,
          params.executorConnectionId,
          params.executorModelId,
          params.executorEffort,
          now,
          now,
        );
    }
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
    return this.getModelCombo(params.id)!;
  }

  deleteModelCombo(id: string): void {
    this.db.exec("BEGIN");
    try {
      this.db.prepare("UPDATE sessions SET combo_id = NULL, dual_model_enabled = 0 WHERE combo_id = ?").run(id);
      this.db.prepare("UPDATE settings SET default_combo_id = NULL WHERE default_combo_id = ?").run(id);
      this.db.prepare("DELETE FROM model_combos WHERE id = ?").run(id);
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  // ---- 定时自动化任务与收件箱记录 ----

  listAutomations(): AutomationItem[] {
    const rows = this.db
      .prepare("SELECT * FROM automations ORDER BY created_at DESC")
      .all() as Array<Record<string, unknown>>;
    return rows.map(rowToAutomation);
  }

  getAutomation(id: string): AutomationItem | undefined {
    const row = this.db.prepare("SELECT * FROM automations WHERE id = ?").get(id) as
      | Record<string, unknown>
      | undefined;
    return row ? rowToAutomation(row) : undefined;
  }

  upsertAutomation(params: {
    id: string;
    name: string;
    prompt: string;
    frequency: AutomationFrequency;
    scheduleText: string;
    projectId: string | null;
    enabled: boolean;
    nextRunAt?: number | null;
  }): AutomationItem {
    const now = Date.now();
    const existing = this.getAutomation(params.id);
    const nextRunAt =
      params.nextRunAt !== undefined
        ? params.nextRunAt
        : params.enabled
          ? computeNextAutomationRun(params.frequency, params.scheduleText, now)
          : null;
    if (existing) {
      this.db
        .prepare(`
          UPDATE automations
          SET name = ?, prompt = ?, frequency = ?, schedule_text = ?, project_id = ?, enabled = ?, next_run_at = ?, updated_at = ?
          WHERE id = ?
        `)
        .run(
          params.name,
          params.prompt,
          params.frequency,
          params.scheduleText,
          params.projectId,
          params.enabled ? 1 : 0,
          nextRunAt,
          now,
          params.id,
        );
    } else {
      this.db
        .prepare(`
          INSERT INTO automations (id, name, prompt, frequency, schedule_text, project_id, enabled, last_run_at, next_run_at, last_status, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, 'idle', ?, ?)
        `)
        .run(
          params.id,
          params.name,
          params.prompt,
          params.frequency,
          params.scheduleText,
          params.projectId,
          params.enabled ? 1 : 0,
          nextRunAt,
          now,
          now,
        );
    }
    return this.getAutomation(params.id)!;
  }

  updateAutomationRuntime(
    id: string,
    patch: {
      lastRunAt?: number | null;
      nextRunAt?: number | null;
      lastStatus?: "idle" | "running" | "completed" | "error";
    },
  ): AutomationItem | undefined {
    const existing = this.getAutomation(id);
    if (!existing) return undefined;
    const now = Date.now();
    this.db
      .prepare("UPDATE automations SET last_run_at = ?, next_run_at = ?, last_status = ?, updated_at = ? WHERE id = ?")
      .run(
        patch.lastRunAt !== undefined ? patch.lastRunAt : (existing.lastRunAt ?? null),
        patch.nextRunAt !== undefined ? patch.nextRunAt : (existing.nextRunAt ?? null),
        patch.lastStatus ?? existing.lastStatus ?? "idle",
        now,
        id,
      );
    return this.getAutomation(id);
  }

  deleteAutomation(id: string): void {
    this.db.prepare("DELETE FROM automation_runs WHERE automation_id = ?").run(id);
    this.db.prepare("DELETE FROM automations WHERE id = ?").run(id);
  }

  listAutomationRuns(limit = 60): AutomationRunItem[] {
    const rows = this.db
      .prepare("SELECT * FROM automation_runs ORDER BY started_at DESC LIMIT ?")
      .all(Math.max(1, Math.min(200, limit))) as Array<Record<string, unknown>>;
    return rows.map(rowToAutomationRun);
  }

  insertAutomationRun(run: AutomationRunItem): AutomationRunItem {
    this.db
      .prepare(`
        INSERT INTO automation_runs (
          id, automation_id, automation_name, session_id, project_id, status, summary, unread, started_at, completed_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        run.id,
        run.automationId,
        run.automationName,
        run.sessionId,
        run.projectId,
        run.status,
        run.summary,
        run.unread ? 1 : 0,
        run.startedAt,
        run.completedAt ?? null,
      );
    return run;
  }

  updateAutomationRun(
    runId: string,
    patch: {
      sessionId?: string | null;
      status?: "running" | "completed" | "error";
      summary?: string;
      unread?: boolean;
      completedAt?: number | null;
    },
  ): AutomationRunItem | undefined {
    const existingRow = this.db.prepare("SELECT * FROM automation_runs WHERE id = ?").get(runId) as
      | Record<string, unknown>
      | undefined;
    if (!existingRow) return undefined;
    const existing = rowToAutomationRun(existingRow);
    this.db
      .prepare(
        "UPDATE automation_runs SET session_id = ?, status = ?, summary = ?, unread = ?, completed_at = ? WHERE id = ?",
      )
      .run(
        patch.sessionId !== undefined ? patch.sessionId : existing.sessionId,
        patch.status ?? existing.status,
        patch.summary !== undefined ? patch.summary : existing.summary,
        (patch.unread !== undefined ? patch.unread : existing.unread) ? 1 : 0,
        patch.completedAt !== undefined ? patch.completedAt : (existing.completedAt ?? null),
        runId,
      );
    const updatedRow = this.db.prepare("SELECT * FROM automation_runs WHERE id = ?").get(runId) as Record<
      string,
      unknown
    >;
    return rowToAutomationRun(updatedRow);
  }

  markAutomationRunsRead(opts: { runId?: string; all?: boolean }): AutomationRunItem[] {
    if (opts.all) {
      this.db.prepare("UPDATE automation_runs SET unread = 0 WHERE unread = 1").run();
    } else if (opts.runId) {
      this.db.prepare("UPDATE automation_runs SET unread = 0 WHERE id = ?").run(opts.runId);
    }
    return this.listAutomationRuns();
  }

  deleteAutomationRun(runId: string): boolean {
    const res = this.db.prepare("DELETE FROM automation_runs WHERE id = ?").run(runId);
    return res.changes > 0;
  }

  // ---- 技能启停与 MCP 服务管理 ----

  listDisabledSkillPaths(): string[] {
    const row = this.db
      .prepare("SELECT disabled_skill_paths_json FROM settings WHERE id = 1")
      .get() as { disabled_skill_paths_json?: string } | undefined;
    return safeJsonParse<string[]>(row?.disabled_skill_paths_json, []);
  }

  setSkillEnabled(skillPath: string, enabled: boolean): string[] {
    const cur = new Set(this.listDisabledSkillPaths());
    if (enabled) cur.delete(skillPath);
    else cur.add(skillPath);
    const next = [...cur];
    this.db
      .prepare("UPDATE settings SET disabled_skill_paths_json = ? WHERE id = 1")
      .run(JSON.stringify(next));
    return next;
  }

  listMcpServers(): McpServerConfig[] {
    const rows = this.db
      .prepare("SELECT * FROM mcp_servers ORDER BY CASE WHEN transport = 'builtin' THEN 0 ELSE 1 END, updated_at DESC")
      .all() as Array<Record<string, unknown>>;
    return rows.map(rowToMcpServer);
  }

  getMcpServer(id: string): McpServerConfig | undefined {
    const row = this.db.prepare("SELECT * FROM mcp_servers WHERE id = ?").get(id) as
      | Record<string, unknown>
      | undefined;
    return row ? rowToMcpServer(row) : undefined;
  }

  upsertMcpServer(input: {
    id: string;
    name: string;
    description?: string;
    transport: McpTransport;
    builtinId?: McpServerConfig["builtinId"];
    command?: string;
    args?: string[];
    url?: string;
    enabled: boolean;
    toolNames?: string[];
    lastStatus?: "ready" | "error";
    lastMessage?: string;
  }): McpServerConfig {
    const now = Date.now();
    const existing = this.getMcpServer(input.id);
    if (existing) {
      this.db
        .prepare(`
          UPDATE mcp_servers SET
            name = ?, description = ?, transport = ?, command = ?, args_json = ?, url = ?,
            enabled = ?, tool_names_json = ?, last_status = ?, last_message = ?, updated_at = ?
          WHERE id = ?
        `)
        .run(
          existing.transport === "builtin" ? existing.name : input.name,
          input.description ?? existing.description,
          existing.transport,
          existing.transport === "builtin" ? null : (input.command ?? existing.command ?? null),
          JSON.stringify(input.args ?? existing.args ?? []),
          input.url ?? existing.url ?? null,
          input.enabled ? 1 : 0,
          JSON.stringify(input.toolNames ?? existing.toolNames),
          input.lastStatus ?? existing.lastStatus ?? null,
          input.lastMessage ?? existing.lastMessage ?? null,
          now,
          input.id,
        );
    } else {
      this.db
        .prepare(`
          INSERT INTO mcp_servers (
            id, name, description, transport, builtin_id, command, args_json, url,
            enabled, tool_names_json, last_status, last_message, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `)
        .run(
          input.id,
          input.name,
          input.description ?? "",
          input.transport,
          input.builtinId ?? null,
          input.command ?? null,
          JSON.stringify(input.args ?? []),
          input.url ?? null,
          input.enabled ? 1 : 0,
          JSON.stringify(input.toolNames ?? []),
          input.lastStatus ?? null,
          input.lastMessage ?? null,
          now,
        );
    }
    return this.getMcpServer(input.id)!;
  }

  deleteMcpServer(id: string): boolean {
    const existing = this.getMcpServer(id);
    if (!existing || existing.transport === "builtin") return false;
    const res = this.db.prepare("DELETE FROM mcp_servers WHERE id = ?").run(id);
    return res.changes > 0;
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

    return {
      queuedCountBySession,
      interruptedBySession,
      artifactCountBySession,
      projectFolders: this.getProjectFolderMap(),
    };
  }

  listSessions(runningSessionIds: ReadonlySet<string>): SessionSummary[] {
    const rows = this.db
      .prepare("SELECT * FROM sessions ORDER BY pinned DESC, sort_order ASC, updated_at DESC, created_at DESC")
      .all() as Array<Record<string, unknown>>;
    const { queuedCountBySession, interruptedBySession, artifactCountBySession, projectFolders } =
      this.getSessionMetaMaps();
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
    const pid = row.project_id == null ? null : String(row.project_id);
    const projectFolder = pid ? (this.getProject(pid)?.folderPath ?? null) : null;
    return rowToSessionSummary(
      row,
      runningSessionIds,
      Number(qRow?.cnt ?? 0),
      Boolean(iRow?.hit),
      Number(aRow?.cnt ?? 0),
      projectFolder,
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
    const clean = query.trim();
    const maxHits = Math.min(60, Math.max(1, limit));
    if (!clean) {
      const recent = this.db
        .prepare("SELECT id, title, project_id, updated_at FROM sessions ORDER BY pinned DESC, updated_at DESC LIMIT ?")
        .all(maxHits) as Array<{ id: string; title: string; project_id: string | null; updated_at: number }>;
      return recent.map((r) => ({
        sessionId: r.id,
        sessionTitle: r.title,
        projectId: r.project_id,
        matchedIn: "title" as const,
        snippet: r.title,
        updatedAt: r.updated_at,
      }));
    }

    const like = `%${clean.replace(/[%_\\]/gu, "\\$&")}%`;
    const titleRows = this.db
      .prepare(
        "SELECT id, title, project_id, updated_at FROM sessions WHERE title LIKE ? ESCAPE '\\' ORDER BY updated_at DESC LIMIT ?",
      )
      .all(like, maxHits) as Array<{ id: string; title: string; project_id: string | null; updated_at: number }>;

    const hits: SessionSearchHit[] = [];
    const seen = new Set<string>();
    for (const r of titleRows) {
      seen.add(r.id);
      hits.push({
        sessionId: r.id,
        sessionTitle: r.title,
        projectId: r.project_id,
        matchedIn: "title",
        snippet: r.title,
        updatedAt: r.updated_at,
      });
    }

    if (hits.length < maxHits) {
      const msgRows = this.db
        .prepare(
          `SELECT m.session_id AS session_id, m.content AS content, s.title AS title, s.project_id AS project_id, m.updated_at AS updated_at
           FROM messages m
           JOIN sessions s ON s.id = m.session_id
           WHERE m.content LIKE ? ESCAPE '\\'
           ORDER BY m.updated_at DESC
           LIMIT ?`,
        )
        .all(like, maxHits * 3) as Array<{
        session_id: string;
        content: string;
        title: string;
        project_id: string | null;
        updated_at: number;
      }>;
      const lowerQ = clean.toLowerCase();
      for (const mr of msgRows) {
        if (seen.has(mr.session_id)) continue;
        seen.add(mr.session_id);
        const flat = String(mr.content || "").replace(/\s+/gu, " ").trim();
        const pos = flat.toLowerCase().indexOf(lowerQ);
        const start = pos > 24 ? pos - 24 : 0;
        const snippet = `${start > 0 ? "…" : ""}${flat.slice(start, start + 96)}${start + 96 < flat.length ? "…" : ""}`;
        hits.push({
          sessionId: mr.session_id,
          sessionTitle: mr.title,
          projectId: mr.project_id,
          matchedIn: "message",
          snippet: snippet || mr.title,
          updatedAt: mr.updated_at,
        });
        if (hits.length >= maxHits) break;
      }
    }
    return hits.slice(0, maxHits);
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
          id, session_id, parent_id, role, content, quoted_text, referenced_files_json, attachments_json,
          reasoning_raw, thinking_segments_json, tool_calls_json, plan_handoffs_json, agent_steps_json,
          workflow_mode, task_steps_json, question_records_json, artifact_ids_json, blind_verifications_json,
          subagent_runs_json,
          usage_json, connection_id, model_id, reasoning_effort, status, steered, error_text,
          created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        msg.id,
        msg.sessionId,
        msg.parentId ?? null,
        msg.role,
        msg.content,
        msg.quotedText ?? null,
        JSON.stringify(msg.referencedFiles ?? []),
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
          tool_calls_json = ?, plan_handoffs_json = ?, agent_steps_json = ?,
          workflow_mode = ?, task_steps_json = ?, question_records_json = ?, artifact_ids_json = ?,
          blind_verifications_json = ?, subagent_runs_json = ?,
          usage_json = ?, status = ?, steered = ?, error_text = ?, updated_at = ?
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
        msg.usage ? JSON.stringify(msg.usage) : null,
        msg.status,
        msg.steered ? 1 : 0,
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

  // ---- 模型用量账本（Codex 式多维聚合） ----

  recordUsageEvent(event: {
    id: string;
    sessionId: string;
    messageId: string;
    connectionId: string;
    connectionName: string;
    modelId: string;
    phase: AgentPhase;
    inputTokens: number;
    outputTokens: number;
    reasoningTokens: number;
    cacheReadTokens: number;
    promptMs: number | null;
    tokensPerSecond: number | null;
    createdAt?: number;
  }): void {
    this.db
      .prepare(`
        INSERT INTO usage_events (
          id, session_id, message_id, connection_id, connection_name, model_id, phase,
          input_tokens, output_tokens, reasoning_tokens, cache_read_tokens,
          prompt_ms, tokens_per_second, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        event.id,
        event.sessionId,
        event.messageId,
        event.connectionId,
        event.connectionName,
        event.modelId,
        event.phase,
        Math.max(0, Math.trunc(event.inputTokens)),
        Math.max(0, Math.trunc(event.outputTokens)),
        Math.max(0, Math.trunc(event.reasoningTokens)),
        Math.max(0, Math.trunc(event.cacheReadTokens)),
        event.promptMs ?? null,
        event.tokensPerSecond ?? null,
        event.createdAt ?? Date.now(),
      );
  }

  queryUsageAnalytics(range: UsageRangeKey, nowMs = Date.now()): UsageAnalyticsSummary {
    const startCutoff = computeRangeCutoffMs(range, nowMs);
    const rows = (
      startCutoff === null
        ? this.db.prepare("SELECT * FROM usage_events ORDER BY created_at ASC").all()
        : this.db
            .prepare("SELECT * FROM usage_events WHERE created_at >= ? ORDER BY created_at ASC")
            .all(startCutoff)
    ) as Array<Record<string, unknown>>;

    const connections = this.listConnections();
    const connById = new Map(connections.map((c) => [c.id, c]));

    const bucketMap = new Map<string, UsageDailyBucket>();
    const orderedBuckets = initUsageBuckets(range, nowMs);
    for (const b of orderedBuckets) {
      bucketMap.set(b.dateKey, b);
    }

    const sessionSet = new Set<string>();
    const modelAccMap = new Map<
      string,
      UsageModelRow & { tpsSum: number; tpsCount: number }
    >();
    const phaseAccMap = new Map<AgentPhase, UsagePhaseBreakdown>([
      ["single", { phase: "single", requests: 0, inputTokens: 0, outputTokens: 0, reasoningTokens: 0, totalTokens: 0 }],
      ["plan", { phase: "plan", requests: 0, inputTokens: 0, outputTokens: 0, reasoningTokens: 0, totalTokens: 0 }],
      ["execute", { phase: "execute", requests: 0, inputTokens: 0, outputTokens: 0, reasoningTokens: 0, totalTokens: 0 }],
    ]);

    let totalInput = 0;
    let totalOutput = 0;
    let totalReasoning = 0;
    let totalCacheRead = 0;
    let globalTpsSum = 0;
    let globalTpsCount = 0;

    for (const r of rows) {
      const createdAt = Number(r.created_at ?? nowMs);
      const sessionId = String(r.session_id);
      const connectionId = String(r.connection_id);
      const fallbackConnName = String(r.connection_name ?? connectionId);
      const modelId = String(r.model_id);
      const phaseRaw = String(r.phase);
      const phase: AgentPhase = phaseRaw === "plan" || phaseRaw === "execute" ? phaseRaw : "single";
      const inputTokens = Math.max(0, Number(r.input_tokens ?? 0));
      const outputTokens = Math.max(0, Number(r.output_tokens ?? 0));
      const reasoningTokens = Math.max(0, Number(r.reasoning_tokens ?? 0));
      const cacheReadTokens = Math.min(inputTokens, Math.max(0, Number(r.cache_read_tokens ?? 0)));
      const tps = r.tokens_per_second == null ? null : Number(r.tokens_per_second);

      sessionSet.add(sessionId);
      totalInput += inputTokens;
      totalOutput += outputTokens;
      totalReasoning += reasoningTokens;
      totalCacheRead += cacheReadTokens;
      if (tps !== null && Number.isFinite(tps) && tps > 0) {
        globalTpsSum += tps;
        globalTpsCount += 1;
      }

      const bKey = formatBucketKey(range, createdAt);
      let bucket = bucketMap.get(bKey);
      if (!bucket && range === "all") {
        bucket = {
          dateKey: bKey,
          label: bKey.slice(5),
          uncachedInputTokens: 0,
          cacheReadTokens: 0,
          outputTokens: 0,
          reasoningTokens: 0,
          requests: 0,
        };
        bucketMap.set(bKey, bucket);
        orderedBuckets.push(bucket);
      }
      if (bucket) {
        bucket.uncachedInputTokens += Math.max(0, inputTokens - cacheReadTokens);
        bucket.cacheReadTokens += cacheReadTokens;
        bucket.outputTokens += outputTokens;
        bucket.reasoningTokens += reasoningTokens;
        bucket.requests += 1;
      }

      const conn = connById.get(connectionId);
      const modelMeta = conn?.models.find((m) => m.id === modelId);
      const modelKey = `${connectionId}::${modelId}`;
      let modelRow = modelAccMap.get(modelKey);
      if (!modelRow) {
        modelRow = {
          key: modelKey,
          connectionId,
          connectionName: conn?.name ?? fallbackConnName,
          modelId,
          modelLabel: modelMeta?.label ?? modelId,
          requests: 0,
          planRequests: 0,
          executeRequests: 0,
          singleRequests: 0,
          inputTokens: 0,
          outputTokens: 0,
          reasoningTokens: 0,
          cacheReadTokens: 0,
          totalTokens: 0,
          cacheHitRate: null,
          avgTokensPerSecond: null,
          tpsSum: 0,
          tpsCount: 0,
        };
        modelAccMap.set(modelKey, modelRow);
      }
      modelRow.requests += 1;
      if (phase === "plan") modelRow.planRequests += 1;
      else if (phase === "execute") modelRow.executeRequests += 1;
      else modelRow.singleRequests += 1;
      modelRow.inputTokens += inputTokens;
      modelRow.outputTokens += outputTokens;
      modelRow.reasoningTokens += reasoningTokens;
      modelRow.cacheReadTokens += cacheReadTokens;
      modelRow.totalTokens += inputTokens + outputTokens;
      if (tps !== null && Number.isFinite(tps) && tps > 0) {
        modelRow.tpsSum += tps;
        modelRow.tpsCount += 1;
      }

      const pRow = phaseAccMap.get(phase)!;
      pRow.requests += 1;
      pRow.inputTokens += inputTokens;
      pRow.outputTokens += outputTokens;
      pRow.reasoningTokens += reasoningTokens;
      pRow.totalTokens += inputTokens + outputTokens;
    }

    const byModel: UsageModelRow[] = [...modelAccMap.values()]
      .map((item) => ({
        key: item.key,
        connectionId: item.connectionId,
        connectionName: item.connectionName,
        modelId: item.modelId,
        modelLabel: item.modelLabel,
        requests: item.requests,
        planRequests: item.planRequests,
        executeRequests: item.executeRequests,
        singleRequests: item.singleRequests,
        inputTokens: item.inputTokens,
        outputTokens: item.outputTokens,
        reasoningTokens: item.reasoningTokens,
        cacheReadTokens: item.cacheReadTokens,
        totalTokens: item.totalTokens,
        cacheHitRate:
          item.inputTokens > 0
            ? Math.min(1, Math.max(0, item.cacheReadTokens / item.inputTokens))
            : null,
        avgTokensPerSecond:
          item.tpsCount > 0 ? Math.round((item.tpsSum / item.tpsCount) * 10) / 10 : null,
      }))
      .sort((a, b) => b.totalTokens - a.totalTokens || b.requests - a.requests);

    const finalBuckets =
      range === "all" && orderedBuckets.length > 30
        ? orderedBuckets.slice(-30)
        : orderedBuckets;

    return {
      range,
      totals: {
        requests: rows.length,
        sessionsCount: sessionSet.size,
        inputTokens: totalInput,
        outputTokens: totalOutput,
        reasoningTokens: totalReasoning,
        cacheReadTokens: totalCacheRead,
        totalTokens: totalInput + totalOutput,
        cacheHitRate:
          totalInput > 0 ? Math.min(1, Math.max(0, totalCacheRead / totalInput)) : null,
        avgTokensPerSecond:
          globalTpsCount > 0 ? Math.round((globalTpsSum / globalTpsCount) * 10) / 10 : null,
      },
      buckets: finalBuckets,
      byModel,
      byPhase: [...phaseAccMap.values()],
    };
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

function normalizeFontScale(raw: unknown): ChatFontScale {
  if (raw === "compact" || raw === "comfortable" || raw === "default") return raw;
  return "default";
}

function normalizeWorkflowMode(raw: unknown): WorkflowMode {
  if (raw === "plan" || raw === "goal" || raw === "grill" || raw === "default") return raw;
  return "default";
}

function normalizeArtifactKind(raw: unknown): ArtifactKind {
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

function normalizeProjectIconKind(raw: unknown): ProjectIconKind {
  if (raw === "math" || raw === "code" || raw === "book" || raw === "folder") return raw;
  return "folder";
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

function normalizeEffort(raw: unknown, fallback: ReasoningEffort): ReasoningEffort {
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

function formatBucketKey(range: UsageRangeKey, ms: number): string {
  if (range === "1d") {
    const d = new Date(ms);
    const evenHour = d.getHours() - (d.getHours() % 2);
    return `${localDayKey(ms)}T${pad2(evenHour)}`;
  }
  return localDayKey(ms);
}

function computeRangeCutoffMs(range: UsageRangeKey, nowMs: number): number | null {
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

function initUsageBuckets(range: UsageRangeKey, nowMs: number): UsageDailyBucket[] {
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

function rowToModelCombo(row: Record<string, unknown>): ModelCombo {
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

function rowToAutomation(row: Record<string, unknown>): AutomationItem {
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

function rowToAutomationRun(row: Record<string, unknown>): AutomationRunItem {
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

function rowToProject(row: Record<string, unknown>): ProjectSummary {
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

function rowToSessionSummary(
  row: Record<string, unknown>,
  runningSessionIds: ReadonlySet<string>,
  queuedCount: number,
  hasInterrupted: boolean,
  artifactCount: number,
  projectFolderPath: string | null,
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
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

function rowToArtifact(row: Record<string, unknown>): WorkbenchArtifact {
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

function rowToMessage(row: Record<string, unknown>): ChatMessage {
  const stepsParsed = row.agent_steps_json
    ? safeJsonParse<AgentStepRecord[] | undefined>(row.agent_steps_json, undefined)
    : undefined;
  const handoffsParsed = row.plan_handoffs_json
    ? safeJsonParse<PlanHandoffRecord[] | undefined>(row.plan_handoffs_json, undefined)
    : undefined;
  const questionRecords = safeJsonParse<CompletedQuestionRecord[]>(row.question_records_json, []);
  const taskSteps = row.task_steps_json
    ? safeJsonParse<TaskStepItem[] | undefined>(row.task_steps_json, undefined)
    : undefined;
  const artifactIds = safeJsonParse<string[]>(row.artifact_ids_json, []);
  const attachments = safeJsonParse<ChatAttachment[]>(row.attachments_json, []);
  const blindVerifications = safeJsonParse<BlindVerificationRecord[]>(row.blind_verifications_json, []);
  const subagentRuns = safeJsonParse<SubagentRunRecord[]>(row.subagent_runs_json, []);
  return {
    id: String(row.id),
    sessionId: String(row.session_id),
    parentId: row.parent_id == null ? null : String(row.parent_id),
    role: row.role === "user" ? "user" : "assistant",
    content: String(row.content),
    quotedText: row.quoted_text == null ? undefined : String(row.quoted_text),
    referencedFiles: safeJsonParse<string[]>(row.referenced_files_json, []),
    ...(attachments.length > 0 ? { attachments } : {}),
    reasoningRaw: row.reasoning_raw == null ? undefined : String(row.reasoning_raw),
    thinkingSegments: safeJsonParse<ThinkingSegment[]>(row.thinking_segments_json, []),
    toolCalls: safeJsonParse<ToolCallRecord[]>(row.tool_calls_json, []),
    planHandoffs: handoffsParsed,
    agentSteps: stepsParsed,
    ...(row.workflow_mode ? { workflowMode: normalizeWorkflowMode(row.workflow_mode) } : {}),
    ...(taskSteps && taskSteps.length > 0 ? { taskSteps } : {}),
    ...(questionRecords.length > 0 ? { questionRecords } : {}),
    ...(artifactIds.length > 0 ? { artifactIds } : {}),
    ...(blindVerifications.length > 0 ? { blindVerifications } : {}),
    ...(subagentRuns.length > 0 ? { subagentRuns } : {}),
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

function rowToMcpServer(row: Record<string, unknown>): McpServerConfig {
  const tRaw = String(row.transport ?? "stdio");
  const transport: McpTransport =
    tRaw === "builtin" || tRaw === "http" ? tRaw : "stdio";
  const bRaw = row.builtin_id == null ? undefined : String(row.builtin_id);
  const builtinId: McpServerConfig["builtinId"] =
    bRaw === "vatre-math-solver" ||
    bRaw === "vatre-question-bank" ||
    bRaw === "vatre-math-doc" ||
    bRaw === "vatre-shuyanqiao"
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
