import type { DatabaseSync } from "node:sqlite";
import {
  isDisallowedDeepSeekAgentModel,
  isOfficialDeepSeekUrl,
  type ModelDescriptor,
  VENDOR_PRESETS,
} from "../../shared/model-presets";
import { safeJsonParse, safeJsonParseArray } from "../../shared/path-utils";
import { DEFAULT_APP_SETTINGS, type TurnUsage } from "../../shared/protocol";
import { resolveLocalCuaDriverBinary } from "../macos-env";
import {
  BUILTIN_VATRA_APP_BUILTIN_ID,
  BUILTIN_VATRA_APP_MCP_ID,
  SESSION_MCP_ALL_TOOL_DEFS,
} from "../session-mcp-defs";
import { inTransaction } from "./transaction";

function ensureColumn(db: DatabaseSync, table: string, column: string, definitionSql: string): void {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
  if (!cols.some((c) => c.name === column)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definitionSql};`);
  }
}

export function migrateSchema(db: DatabaseSync, interruptedOnBoot: Array<{ sessionId: string; assistantMessageId: string }>): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS settings (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      theme_mode TEXT NOT NULL DEFAULT '${DEFAULT_APP_SETTINGS.themeMode}',
      subagent_access TEXT NOT NULL DEFAULT '${DEFAULT_APP_SETTINGS.subagentAccess}',
      response_style TEXT NOT NULL DEFAULT '${DEFAULT_APP_SETTINGS.responseStyle}',
      font_scale TEXT NOT NULL DEFAULT '${DEFAULT_APP_SETTINGS.fontScale}',
      reply_font_family TEXT NOT NULL DEFAULT '${DEFAULT_APP_SETTINGS.replyFontFamily}',
      chat_width_mode TEXT NOT NULL DEFAULT '${DEFAULT_APP_SETTINGS.chatWidthMode}',
      reduce_motion TEXT NOT NULL DEFAULT '${DEFAULT_APP_SETTINGS.reduceMotion}',
      user_avatar_data_url TEXT,
      sidebar_collapsed INTEGER NOT NULL DEFAULT ${DEFAULT_APP_SETTINGS.sidebarCollapsed ? 1 : 0},
      sidebar_width INTEGER NOT NULL DEFAULT ${DEFAULT_APP_SETTINGS.sidebarWidth},
      sidebar_sort_mode TEXT NOT NULL DEFAULT '${DEFAULT_APP_SETTINGS.sidebarSortMode}',
      new_session_draft TEXT NOT NULL DEFAULT '',
      default_permission_mode TEXT NOT NULL DEFAULT '${DEFAULT_APP_SETTINGS.defaultPermissionMode}',
      default_dual_model_enabled INTEGER NOT NULL DEFAULT ${DEFAULT_APP_SETTINGS.defaultDualModelEnabled ? 1 : 0},
      default_combo_id TEXT,
      default_planner_connection_id TEXT NOT NULL DEFAULT '${DEFAULT_APP_SETTINGS.defaultPlannerConnectionId}',
      default_planner_model_id TEXT NOT NULL DEFAULT '${DEFAULT_APP_SETTINGS.defaultPlannerModelId}',
      default_planner_effort TEXT NOT NULL DEFAULT '${DEFAULT_APP_SETTINGS.defaultPlannerEffort}',
      default_executor_connection_id TEXT NOT NULL DEFAULT '${DEFAULT_APP_SETTINGS.defaultExecutorConnectionId}',
      default_executor_model_id TEXT NOT NULL DEFAULT '${DEFAULT_APP_SETTINGS.defaultExecutorModelId}',
      default_executor_effort TEXT NOT NULL DEFAULT '${DEFAULT_APP_SETTINGS.defaultExecutorEffort}',
      disabled_skill_paths_json TEXT NOT NULL DEFAULT '[]',
      question_bank_dirs_json TEXT NOT NULL DEFAULT '[]',
      update_repo TEXT NOT NULL DEFAULT '${DEFAULT_APP_SETTINGS.updateRepo}'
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

    -- 无人值守（定时自动化创建）会话的持久标记，与运行记录的删除解耦（P-14）
    CREATE TABLE IF NOT EXISTS unattended_sessions (
      session_id TEXT PRIMARY KEY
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
      referenced_context_block TEXT,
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
      subagent_runs_json TEXT NOT NULL DEFAULT '[]',
      pattern_trace_json TEXT,
      usage_json TEXT,
      connection_id TEXT,
      model_id TEXT,
      reasoning_effort TEXT,
      status TEXT NOT NULL DEFAULT 'completed',
      steered INTEGER NOT NULL DEFAULT 0,
      feedback TEXT,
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

    CREATE TABLE IF NOT EXISTS interaction_events (
      id TEXT PRIMARY KEY,
      event_type TEXT NOT NULL,
      session_id TEXT,
      message_id TEXT,
      detail_json TEXT NOT NULL DEFAULT '{}',
      created_at INTEGER NOT NULL
    );
  `);

  // 幂等补齐增量结构列
  ensureColumn(db, "settings", "theme_mode", "TEXT NOT NULL DEFAULT 'system'");
  ensureColumn(db, "settings", "sidebar_collapsed", "INTEGER NOT NULL DEFAULT 0");
  ensureColumn(db, "settings", "subagent_access", "TEXT NOT NULL DEFAULT 'inherit'");
  ensureColumn(db, "settings", "response_style", "TEXT NOT NULL DEFAULT 'default'");
  ensureColumn(db, "settings", "font_scale", "TEXT NOT NULL DEFAULT 'default'");
  ensureColumn(db, "settings", "reply_font_family", "TEXT NOT NULL DEFAULT 'sans'");
  ensureColumn(db, "settings", "chat_width_mode", "TEXT NOT NULL DEFAULT 'narrow'");
  ensureColumn(db, "settings", "reduce_motion", "TEXT NOT NULL DEFAULT 'system'");
  ensureColumn(db, "settings", "user_avatar_data_url", "TEXT");
  ensureColumn(db, "settings", "sidebar_width", "INTEGER NOT NULL DEFAULT 248");
  ensureColumn(db, "settings", "sidebar_sort_mode", "TEXT NOT NULL DEFAULT 'project'");
  ensureColumn(db, "settings", "new_session_draft", "TEXT NOT NULL DEFAULT ''");
  ensureColumn(db, "settings", "default_permission_mode", "TEXT NOT NULL DEFAULT 'ask'");
  ensureColumn(db, "settings", "default_dual_model_enabled", "INTEGER NOT NULL DEFAULT 0");
  ensureColumn(db, "settings", "default_combo_id", "TEXT");
  ensureColumn(db, "settings", "default_planner_connection_id", "TEXT NOT NULL DEFAULT 'conn-local-qwen4'");
  ensureColumn(db, "settings", "default_planner_model_id", "TEXT NOT NULL DEFAULT 'qwen4-35b-a3b'");
  ensureColumn(db, "settings", "default_planner_effort", "TEXT NOT NULL DEFAULT 'high'");
  ensureColumn(db, "settings", "default_executor_connection_id", "TEXT NOT NULL DEFAULT 'conn-local-qwen4'");
  ensureColumn(db, "settings", "default_executor_model_id", "TEXT NOT NULL DEFAULT 'qwen4-35b-a3b'");
  ensureColumn(db, "settings", "default_executor_effort", "TEXT NOT NULL DEFAULT 'low'");
  ensureColumn(db, "settings", "disabled_skill_paths_json", "TEXT NOT NULL DEFAULT '[]'");
  ensureColumn(db, "settings", "question_bank_dirs_json", "TEXT NOT NULL DEFAULT '[]'");
  ensureColumn(db, "settings", "update_repo", "TEXT NOT NULL DEFAULT 'Viniper-Chu/vatra'");

  ensureColumn(db, "mcp_servers", "description", "TEXT NOT NULL DEFAULT ''");
  ensureColumn(db, "mcp_servers", "transport", "TEXT NOT NULL DEFAULT 'stdio'");
  ensureColumn(db, "mcp_servers", "builtin_id", "TEXT");
  ensureColumn(db, "mcp_servers", "command", "TEXT");
  ensureColumn(db, "mcp_servers", "args_json", "TEXT NOT NULL DEFAULT '[]'");
  ensureColumn(db, "mcp_servers", "url", "TEXT");
  ensureColumn(db, "mcp_servers", "enabled", "INTEGER NOT NULL DEFAULT 1");
  ensureColumn(db, "mcp_servers", "tool_names_json", "TEXT NOT NULL DEFAULT '[]'");
  ensureColumn(db, "mcp_servers", "last_status", "TEXT");
  ensureColumn(db, "mcp_servers", "last_message", "TEXT");
  ensureColumn(db, "mcp_servers", "updated_at", "INTEGER NOT NULL DEFAULT 0");

  ensureColumn(db, "projects", "custom_instructions", "TEXT NOT NULL DEFAULT ''");
  ensureColumn(db, "projects", "icon_kind", "TEXT NOT NULL DEFAULT 'folder'");

  ensureColumn(db, "sessions", "project_id", "TEXT");
  ensureColumn(db, "sessions", "dual_model_enabled", "INTEGER NOT NULL DEFAULT 0");
  ensureColumn(db, "sessions", "combo_id", "TEXT");
  ensureColumn(db, "sessions", "planner_connection_id", "TEXT");
  ensureColumn(db, "sessions", "planner_model_id", "TEXT");
  ensureColumn(db, "sessions", "planner_reasoning_effort", "TEXT");
  ensureColumn(db, "sessions", "executor_connection_id", "TEXT");
  ensureColumn(db, "sessions", "executor_model_id", "TEXT");
  ensureColumn(db, "sessions", "executor_reasoning_effort", "TEXT");
  ensureColumn(db, "sessions", "permission_mode", "TEXT NOT NULL DEFAULT 'ask'");
  ensureColumn(db, "sessions", "workspace_dir", "TEXT");
  ensureColumn(db, "sessions", "sandbox_path", "TEXT");
  ensureColumn(db, "sessions", "sandbox_branch", "TEXT");
  ensureColumn(db, "sessions", "sandbox_base_dir", "TEXT");
  ensureColumn(db, "sessions", "pinned", "INTEGER NOT NULL DEFAULT 0");
  ensureColumn(db, "sessions", "workflow_mode", "TEXT NOT NULL DEFAULT 'default'");
  ensureColumn(db, "sessions", "goal_state_json", "TEXT");
  ensureColumn(db, "sessions", "sort_order", "INTEGER NOT NULL DEFAULT 0");
  ensureColumn(db, "sessions", "draft_text", "TEXT NOT NULL DEFAULT ''");
  ensureColumn(db, "sessions", "active_leaf_id", "TEXT");
  ensureColumn(db, "sessions", "context_summary", "TEXT");
  ensureColumn(db, "sessions", "compacted_until_msg_id", "TEXT");

  ensureColumn(db, "messages", "parent_id", "TEXT");
  ensureColumn(db, "messages", "quoted_text", "TEXT");
  ensureColumn(db, "messages", "referenced_files_json", "TEXT NOT NULL DEFAULT '[]'");
  ensureColumn(db, "messages", "referenced_context_block", "TEXT");
  ensureColumn(db, "messages", "attachments_json", "TEXT NOT NULL DEFAULT '[]'");
  ensureColumn(db, "messages", "tool_calls_json", "TEXT NOT NULL DEFAULT '[]'");
  ensureColumn(db, "messages", "plan_handoffs_json", "TEXT");
  ensureColumn(db, "messages", "agent_steps_json", "TEXT");
  ensureColumn(db, "messages", "workflow_mode", "TEXT");
  ensureColumn(db, "messages", "task_steps_json", "TEXT");
  ensureColumn(db, "messages", "question_records_json", "TEXT NOT NULL DEFAULT '[]'");
  ensureColumn(db, "messages", "artifact_ids_json", "TEXT NOT NULL DEFAULT '[]'");
  ensureColumn(db, "messages", "blind_verifications_json", "TEXT NOT NULL DEFAULT '[]'");
  ensureColumn(db, "messages", "subagent_runs_json", "TEXT NOT NULL DEFAULT '[]'");
  ensureColumn(db, "messages", "pattern_trace_json", "TEXT");
  ensureColumn(db, "messages", "steered", "INTEGER NOT NULL DEFAULT 0");
  ensureColumn(db, "messages", "feedback", "TEXT");

  ensureColumn(db, "automations", "last_run_at", "INTEGER");
  ensureColumn(db, "automations", "next_run_at", "INTEGER");
  ensureColumn(db, "automations", "last_status", "TEXT NOT NULL DEFAULT 'idle'");

  db.exec(`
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
    CREATE INDEX IF NOT EXISTS idx_interaction_events_created
      ON interaction_events(created_at DESC);
  `);

  reconcileInterruptedStreaming(db, interruptedOnBoot);
  backfillLegacyMessageParents(db);
  backfillLegacyUsageEvents(db);
}

function reconcileInterruptedStreaming(db: DatabaseSync, interruptedOnBoot: Array<{ sessionId: string; assistantMessageId: string }>): void {
  const rows = db
    .prepare("SELECT id, session_id FROM messages WHERE status = 'streaming' ORDER BY created_at ASC")
    .all() as Array<{ id: string; session_id: string }>;

  if (rows.length === 0) return;

  const dedupBySession = new Map<string, string>();
  for (const r of rows) {
    dedupBySession.set(r.session_id, r.id);
  }
  for (const [sessionId, assistantMessageId] of dedupBySession.entries()) {
    interruptedOnBoot.push({ sessionId, assistantMessageId });
  }

  db
    .prepare("UPDATE messages SET status = 'interrupted', updated_at = ? WHERE status = 'streaming'")
    .run(Date.now());
}

function backfillLegacyMessageParents(db: DatabaseSync): void {
  const legacySessions = db
    .prepare("SELECT id, active_leaf_id FROM sessions")
    .all() as Array<{ id: string; active_leaf_id: string | null }>;

  for (const sess of legacySessions) {
    const msgs = db
      .prepare("SELECT id, parent_id FROM messages WHERE session_id = ? ORDER BY created_at ASC, rowid ASC")
      .all(sess.id) as Array<{ id: string; parent_id: string | null }>;
    if (msgs.length === 0) continue;

    const hasAnyParent = msgs.some((m) => m.parent_id !== null);
    if (!hasAnyParent && !sess.active_leaf_id) {
      if (msgs.length > 1) {
        const updateStmt = db.prepare("UPDATE messages SET parent_id = ? WHERE id = ?");
        inTransaction(db, () => {
          for (let i = 1; i < msgs.length; i++) {
            updateStmt.run(msgs[i - 1].id, msgs[i].id);
          }
        });
      }
      const lastId = msgs[msgs.length - 1].id;
      db.prepare("UPDATE sessions SET active_leaf_id = ? WHERE id = ?").run(lastId, sess.id);
    }
  }
}

function backfillLegacyUsageEvents(db: DatabaseSync): void {
  const cntRow = db.prepare("SELECT COUNT(*) AS cnt FROM usage_events").get() as { cnt: number };
  if (Number(cntRow?.cnt ?? 0) > 0) return;

  const rows = db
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

  const connRows = db.prepare("SELECT id, name FROM connections").all() as Array<{ id: string; name: string }>;
  const connNameMap = new Map(connRows.map((c) => [c.id, c.name]));

  const stmt = db.prepare(`
    INSERT INTO usage_events (
      id, session_id, message_id, connection_id, connection_name, model_id, phase,
      input_tokens, output_tokens, reasoning_tokens, cache_read_tokens, prompt_ms, tokens_per_second, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, 'single', ?, ?, ?, ?, ?, ?, ?)
  `);

  inTransaction(db, () => {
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
  });
}

export function ensureDatabaseDefaults(db: DatabaseSync): void {
  const existingSettings = db.prepare("SELECT id FROM settings WHERE id = 1").get();
  if (!existingSettings) {
    db
      .prepare(
        `INSERT INTO settings (
          id, theme_mode, sidebar_collapsed, sidebar_sort_mode, new_session_draft, default_permission_mode,
          default_dual_model_enabled, default_planner_connection_id, default_planner_model_id, default_planner_effort,
          default_executor_connection_id, default_executor_model_id, default_executor_effort
        ) VALUES (1, 'system', 0, 'project', '', 'ask', 0, 'conn-deepseek', 'deepseek-flash', 'high', 'conn-deepseek', 'deepseek-flash', 'low')`,
      )
      .run();
  }

  const connCountRow = db.prepare("SELECT COUNT(*) AS cnt FROM connections").get() as { cnt: number };
  if (connCountRow.cnt === 0) {
    const now = Date.now();
    const insertConn = db.prepare(`
      INSERT INTO connections (
        id, name, preset_id, protocol, base_url, models_json, default_model_id,
        requires_api_key, has_api_key, is_local, enabled, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const dsPreset = VENDOR_PRESETS.deepseek;
    insertConn.run(
      "conn-deepseek",
      dsPreset.displayName,
      dsPreset.id,
      dsPreset.protocol,
      dsPreset.defaultBaseUrl,
      JSON.stringify(dsPreset.defaultModels),
      dsPreset.defaultModelId,
      1,
      0,
      0,
      1,
      now,
      now,
    );
    const localPreset = VENDOR_PRESETS["local-qwen4"];
    insertConn.run(
      "conn-local-qwen4",
      `${localPreset.displayName}（本机可选）`,
      localPreset.id,
      localPreset.protocol,
      localPreset.defaultBaseUrl,
      JSON.stringify(localPreset.defaultModels),
      localPreset.defaultModelId,
      0,
      0,
      1,
      0,
      now + 1,
      now + 1,
    );
  }

  const comboCountRow = db.prepare("SELECT COUNT(*) AS cnt FROM model_combos").get() as { cnt: number };
  if (comboCountRow.cnt === 0) {
    const now = Date.now();
    const insertCombo = db.prepare(`
      INSERT INTO model_combos (
        id, name, planner_connection_id, planner_model_id, planner_effort,
        executor_connection_id, executor_model_id, executor_effort, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    insertCombo.run(
      "combo-default-deepseek",
      "DeepSeek 深思规划 + 闪速执行",
      "conn-deepseek",
      "deepseek-flash",
      "high",
      "conn-deepseek",
      "deepseek-flash",
      "low",
      now,
      now,
    );
    insertCombo.run(
      "combo-local-qwen4",
      "本地 Qwen4 深思规划 + 高速执行",
      "conn-local-qwen4",
      "qwen4-35b-a3b",
      "high",
      "conn-local-qwen4",
      "qwen4-35b-a3b",
      "low",
      now + 1,
      now + 1,
    );
  }

  // 移除 DeepSeek 官方连接中残存的非 Agent 对话兼容模型（deepseek-chat / deepseek-reasoner）
  inTransaction(db, () => {
    const dsConns = db
      .prepare(
        "SELECT id, models_json, default_model_id, base_url, preset_id FROM connections WHERE preset_id = 'deepseek' OR LOWER(base_url) LIKE '%api.deepseek.com%'",
      )
      .all() as Array<{ id: string; models_json: string; default_model_id: string; base_url: string; preset_id: string }>;
    for (const conn of dsConns) {
      if (conn.preset_id !== "deepseek" && !isOfficialDeepSeekUrl(conn.base_url)) continue;
      const parsedModels = safeJsonParseArray<ModelDescriptor>(conn.models_json);
      const filteredModels = parsedModels.filter(
        (m) => m && typeof m.id === "string" && !isDisallowedDeepSeekAgentModel(m.id),
      );
      const nextModels =
        filteredModels.length > 0 ? filteredModels : VENDOR_PRESETS.deepseek.defaultModels;
      const nextDefaultModelId = !nextModels.some(model => model.id === conn.default_model_id)
        ? (nextModels[0]?.id ?? VENDOR_PRESETS.deepseek.defaultModelId)
        : conn.default_model_id;
      const modelsChanged =
        filteredModels.length !== parsedModels.length ||
        filteredModels.length === 0 ||
        nextDefaultModelId !== conn.default_model_id;
      if (modelsChanged) {
        db.prepare("UPDATE connections SET models_json = ?, default_model_id = ?, updated_at = ? WHERE id = ?").run(
          JSON.stringify(nextModels),
          nextDefaultModelId,
          Date.now(),
          conn.id,
        );
      }
      const refs = [
        ["sessions", ""], ["sessions", "planner_"], ["sessions", "executor_"],
        ["model_combos", "planner_"], ["model_combos", "executor_"],
        ["settings", "default_planner_"], ["settings", "default_executor_"],
      ] as const;
      for (const [table, prefix] of refs) {
        db.prepare(`UPDATE ${table} SET ${prefix}model_id = ? WHERE ${prefix}connection_id = ?
          AND LOWER(TRIM(${prefix}model_id)) IN ('deepseek-chat', 'deepseek-reasoner')`).run(nextDefaultModelId, conn.id);
      }
    }
  });

  const nowMcp = Date.now();
  const mathSolverRow = db
    .prepare("SELECT id, tool_names_json FROM mcp_servers WHERE id = 'builtin-math-solver'")
    .get() as { id?: string; tool_names_json?: string } | undefined;
  const solverTools = ["math_sympy_solve", "math_generate_plot"];
  if (!mathSolverRow) {
    db
      .prepare(`
        INSERT INTO mcp_servers (
          id, name, description, transport, builtin_id, command, args_json, url, enabled,
          tool_names_json, last_status, last_message, updated_at
        ) VALUES (?, ?, ?, 'builtin', 'vatra-math-solver', NULL, '[]', NULL, 1, ?, 'ready', ?, ?)
      `)
      .run(
        "builtin-math-solver",
        "vatra-math-solver (SymPy 1.14)",
        "内置 Python 3.14 + SymPy 符号计算与精确矢量配图引擎：导数/极值/积分/几何投影精确计算与 SVG/TikZ 绘图。",
        JSON.stringify(solverTools),
        "内置本地求解与配图引擎就绪",
        nowMcp,
      );
  } else if (!String(mathSolverRow.tool_names_json ?? "").includes("math_generate_plot")) {
    db
      .prepare("UPDATE mcp_servers SET tool_names_json = ?, description = ?, updated_at = ? WHERE id = 'builtin-math-solver'")
      .run(
        JSON.stringify(solverTools),
        "内置 Python 3.14 + SymPy 符号计算与精确矢量配图引擎：导数/极值/积分/几何投影精确计算与 SVG/TikZ 绘图。",
        nowMcp,
      );
  }

  const hasQuestionBank = db
    .prepare("SELECT id FROM mcp_servers WHERE id = 'builtin-question-bank'")
    .get();
  if (!hasQuestionBank) {
    db
      .prepare(`
        INSERT INTO mcp_servers (
          id, name, description, transport, builtin_id, command, args_json, url, enabled,
          tool_names_json, last_status, last_message, updated_at
        ) VALUES (?, ?, ?, 'builtin', 'vatra-question-bank', NULL, '[]', NULL, 1, ?, 'ready', ?, ?)
      `)
      .run(
        "builtin-question-bank",
        "vatra-question-bank (本地题库查重)",
        "CPU 检索本地 SQLite / TeX / Markdown 数学题库并计算相似度、标出原题定位与配图标记。",
        JSON.stringify(["search_question_bank"]),
        "内置本地检索工具就绪",
        nowMcp,
      );
  }

  // 办公文档工具独立于讲义引擎（P-12 决定）：引擎名、说明与工具清单不再包含办公工具，旧行就地更新。
  const MATH_DOC_NAME = "vatra-math-doc (师生双版讲义)";
  const MATH_DOC_DESCRIPTION = "Obsidian 排版规范自检与 XeLaTeX 师生双版 PDF（真实学生页码反填）、保留格式 DOCX 局部编辑。";
  const MATH_DOC_TOOLS = JSON.stringify(["math_doc_manage"]);
  const hasMathDoc = db
    .prepare("SELECT id, tool_names_json FROM mcp_servers WHERE id = 'builtin-math-doc'")
    .get();
  if (!hasMathDoc) {
    db
      .prepare(`
        INSERT INTO mcp_servers (
          id, name, description, transport, builtin_id, command, args_json, url, enabled,
          tool_names_json, last_status, last_message, updated_at
        ) VALUES (?, ?, ?, 'builtin', 'vatra-math-doc', NULL, '[]', NULL, 1, ?, 'ready', ?, ?)
      `)
      .run(
        "builtin-math-doc",
        MATH_DOC_NAME,
        MATH_DOC_DESCRIPTION,
        MATH_DOC_TOOLS,
        "内置排版与文档引擎就绪",
        nowMcp,
      );
  } else if (String((hasMathDoc as { tool_names_json?: unknown }).tool_names_json ?? "").includes("office_document_tool")) {
    db
      .prepare("UPDATE mcp_servers SET name = ?, description = ?, tool_names_json = ?, updated_at = ? WHERE id = 'builtin-math-doc'")
      .run(MATH_DOC_NAME, MATH_DOC_DESCRIPTION, MATH_DOC_TOOLS, nowMcp);
  }

  const hasShuyanqiao = db
    .prepare("SELECT id FROM mcp_servers WHERE id = 'builtin-shuyanqiao'")
    .get();
  if (!hasShuyanqiao) {
    db
      .prepare(`
        INSERT INTO mcp_servers (
          id, name, description, transport, builtin_id, command, args_json, url, enabled,
          tool_names_json, last_status, last_message, updated_at
        ) VALUES (?, ?, ?, 'builtin', 'vatra-shuyanqiao', NULL, '[]', ?, 0, ?, 'ready', ?, ?)
      `)
      .run(
        "builtin-shuyanqiao",
        "vatra-shuyanqiao (数研桥 18765 对照修复)",
        "本机可选预设（默认未激活，启动 18765 服务后可在此一键开启）：直连本机 18765 OCR 与排版规整服务（绕过系统代理），支持原页裁图对照、公式修复与文件/SQLite 写回。",
        "http://127.0.0.1:18765",
        JSON.stringify(["shuyanqiao_ocr_repair"]),
        "本机 18765 默认未激活（启动服务后可在此一键启用）",
        nowMcp,
      );
  }

  const hasVatraAppMcp = db
    .prepare("SELECT id FROM mcp_servers WHERE id = ?")
    .get(BUILTIN_VATRA_APP_MCP_ID);
  if (!hasVatraAppMcp) {
    db
      .prepare(`
        INSERT INTO mcp_servers (
          id, name, description, transport, builtin_id, command, args_json, url, enabled,
          tool_names_json, last_status, last_message, updated_at
        ) VALUES (?, ?, ?, 'builtin', ?, NULL, '[]', NULL, 1, ?, 'ready', ?, ?)
      `)
      .run(
        BUILTIN_VATRA_APP_MCP_ID,
        "vatra-app-tools (跨会话编排与模型调控)",
        "对标 Codex codex-app-tools：允许 Agent 列出并读取 Vatra 其他会话、调整当前或目标会话模型/思考程度，或新建/跨会话发送消息并接收回复。",
        BUILTIN_VATRA_APP_BUILTIN_ID,
        JSON.stringify(SESSION_MCP_ALL_TOOL_DEFS.map((t) => t.name)),
        "Vatra 内置跨会话编排与模型调控 MCP 已就绪",
        nowMcp,
      );
  }

  const cuaBin = resolveLocalCuaDriverBinary();
  const hasCua = db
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
    db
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
