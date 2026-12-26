import type { DatabaseSync } from "node:sqlite";
import type { ReasoningEffort } from "../../shared/model-presets";
import { safeJsonParseArray } from "../../shared/path-utils";
import type {
  AutomationFrequency,
  AutomationItem,
  AutomationRunItem,
  McpServerConfig,
  McpTransport,
  ModelCombo,
} from "../../shared/protocol";
import {
  computeNextAutomationRun,
  rowToAutomation,
  rowToAutomationRun,
  rowToMcpServer,
  rowToModelCombo,
} from "./row-mappers";
import { inTransaction } from "./transaction";

export function listModelCombosSql(db: DatabaseSync): ModelCombo[] {
  const rows = db
    .prepare("SELECT * FROM model_combos ORDER BY created_at ASC")
    .all() as Array<Record<string, unknown>>;
  return rows.map(rowToModelCombo);
}

export function getModelComboSql(db: DatabaseSync, id: string): ModelCombo | undefined {
  const row = db.prepare("SELECT * FROM model_combos WHERE id = ?").get(id) as
    | Record<string, unknown>
    | undefined;
  return row ? rowToModelCombo(row) : undefined;
}

export function upsertModelComboSql(db: DatabaseSync, params: {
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
  return inTransaction(db, () => {
    const existing = getModelComboSql(db, params.id);
    if (existing) {
      db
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
      db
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
      db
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
    return getModelComboSql(db, params.id)!;
  });
}

export function deleteModelComboSql(db: DatabaseSync, id: string): void {
  inTransaction(db, () => {
    db.prepare("UPDATE sessions SET combo_id = NULL, dual_model_enabled = 0 WHERE combo_id = ?").run(id);
    db.prepare("UPDATE settings SET default_combo_id = NULL WHERE default_combo_id = ?").run(id);
    db.prepare("DELETE FROM model_combos WHERE id = ?").run(id);
  });
}

// ---- 定时自动化任务与收件箱记录 ----

export function listAutomationsSql(db: DatabaseSync): AutomationItem[] {
  const rows = db
    .prepare("SELECT * FROM automations ORDER BY created_at DESC")
    .all() as Array<Record<string, unknown>>;
  return rows.map(rowToAutomation);
}

export function getAutomationSql(db: DatabaseSync, id: string): AutomationItem | undefined {
  const row = db.prepare("SELECT * FROM automations WHERE id = ?").get(id) as
    | Record<string, unknown>
    | undefined;
  return row ? rowToAutomation(row) : undefined;
}

export function upsertAutomationSql(db: DatabaseSync, params: {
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
  const existing = getAutomationSql(db, params.id);
  const nextRunAt =
    params.nextRunAt !== undefined
      ? params.nextRunAt
      : params.enabled
        ? computeNextAutomationRun(params.frequency, params.scheduleText, now)
        : null;
  if (existing) {
    db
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
    db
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
  return getAutomationSql(db, params.id)!;
}

export function updateAutomationRuntimeSql(db: DatabaseSync, 
  id: string,
  patch: {
    lastRunAt?: number | null;
    nextRunAt?: number | null;
    lastStatus?: "idle" | "running" | "completed" | "error";
  },
): AutomationItem | undefined {
  const existing = getAutomationSql(db, id);
  if (!existing) return undefined;
  const now = Date.now();
  db
    .prepare("UPDATE automations SET last_run_at = ?, next_run_at = ?, last_status = ?, updated_at = ? WHERE id = ?")
    .run(
      patch.lastRunAt !== undefined ? patch.lastRunAt : (existing.lastRunAt ?? null),
      patch.nextRunAt !== undefined ? patch.nextRunAt : (existing.nextRunAt ?? null),
      patch.lastStatus ?? existing.lastStatus ?? "idle",
      now,
      id,
    );
  return getAutomationSql(db, id);
}

export function deleteAutomationSql(db: DatabaseSync, id: string): void {
  inTransaction(db, () => {
    db.prepare("DELETE FROM automation_runs WHERE automation_id = ?").run(id);
    db.prepare("DELETE FROM automations WHERE id = ?").run(id);
  });
}

export function listAutomationRunsSql(db: DatabaseSync, limit = 60): AutomationRunItem[] {
  const rows = db
    .prepare("SELECT * FROM automation_runs ORDER BY started_at DESC LIMIT ?")
    .all(Math.max(1, Math.min(200, limit))) as Array<Record<string, unknown>>;
  return rows.map(rowToAutomationRun);
}

/** 标记会话为无人值守（定时自动化创建）；运行记录或自动化被删除后标记仍保留。 */
export function markUnattendedSessionSql(db: DatabaseSync, sessionId: string): void {
  db.prepare("INSERT OR IGNORE INTO unattended_sessions (session_id) VALUES (?)").run(sessionId);
}

/** 会话是否由定时自动化创建（无人值守）；兼容标记表出现前的历史运行记录。 */
export function isAutomationSessionSql(db: DatabaseSync, sessionId: string): boolean {
  return Boolean(
    db.prepare("SELECT 1 FROM unattended_sessions WHERE session_id = ?").get(sessionId) ??
      db.prepare("SELECT 1 FROM automation_runs WHERE session_id = ? LIMIT 1").get(sessionId),
  );
}

export function insertAutomationRunSql(db: DatabaseSync, run: AutomationRunItem): AutomationRunItem {
  db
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

export function updateAutomationRunSql(db: DatabaseSync, 
  runId: string,
  patch: {
    sessionId?: string | null;
    status?: "running" | "completed" | "error";
    summary?: string;
    unread?: boolean;
    completedAt?: number | null;
  },
): AutomationRunItem | undefined {
  const existingRow = db.prepare("SELECT * FROM automation_runs WHERE id = ?").get(runId) as
    | Record<string, unknown>
    | undefined;
  if (!existingRow) return undefined;
  const existing = rowToAutomationRun(existingRow);
  db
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
  const updatedRow = db.prepare("SELECT * FROM automation_runs WHERE id = ?").get(runId) as Record<
    string,
    unknown
  >;
  return rowToAutomationRun(updatedRow);
}

export function markAutomationRunsReadSql(db: DatabaseSync, opts: { runId?: string; all?: boolean }): AutomationRunItem[] {
  if (opts.all) {
    db.prepare("UPDATE automation_runs SET unread = 0 WHERE unread = 1").run();
  } else if (opts.runId) {
    db.prepare("UPDATE automation_runs SET unread = 0 WHERE id = ?").run(opts.runId);
  }
  return listAutomationRunsSql(db, );
}

export function deleteAutomationRunSql(db: DatabaseSync, runId: string): boolean {
  const res = db.prepare("DELETE FROM automation_runs WHERE id = ?").run(runId);
  return res.changes > 0;
}

// ---- 技能启停与 MCP 服务管理 ----

export function listDisabledSkillPathsSql(db: DatabaseSync): string[] {
  const row = db
    .prepare("SELECT disabled_skill_paths_json FROM settings WHERE id = 1")
    .get() as { disabled_skill_paths_json?: string } | undefined;
  return safeJsonParseArray<string>(row?.disabled_skill_paths_json);
}

export function setSkillEnabledSql(db: DatabaseSync, skillPath: string, enabled: boolean): string[] {
  const cur = new Set(listDisabledSkillPathsSql(db));
  if (enabled) cur.delete(skillPath);
  else cur.add(skillPath);
  const next = [...cur];
  db
    .prepare("UPDATE settings SET disabled_skill_paths_json = ? WHERE id = 1")
    .run(JSON.stringify(next));
  return next;
}

export function listMcpServersSql(db: DatabaseSync): McpServerConfig[] {
  const rows = db
    .prepare("SELECT * FROM mcp_servers ORDER BY CASE WHEN transport = 'builtin' THEN 0 ELSE 1 END, updated_at DESC")
    .all() as Array<Record<string, unknown>>;
  return rows.map(rowToMcpServer);
}

export function getMcpServerSql(db: DatabaseSync, id: string): McpServerConfig | undefined {
  const row = db.prepare("SELECT * FROM mcp_servers WHERE id = ?").get(id) as
    | Record<string, unknown>
    | undefined;
  return row ? rowToMcpServer(row) : undefined;
}

export function upsertMcpServerSql(db: DatabaseSync, input: {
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
  const existing = getMcpServerSql(db, input.id);
  if (existing) {
    db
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
    db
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
  return getMcpServerSql(db, input.id)!;
}

export function deleteMcpServerSql(db: DatabaseSync, id: string): boolean {
  const existing = getMcpServerSql(db, id);
  if (!existing || existing.transport === "builtin") return false;
  const res = db.prepare("DELETE FROM mcp_servers WHERE id = ?").run(id);
  return res.changes > 0;
}

