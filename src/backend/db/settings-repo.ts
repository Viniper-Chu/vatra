import type { DatabaseSync } from "node:sqlite";
import { safeJsonParseArray } from "../../shared/path-utils";
import {
  DEFAULT_APP_SETTINGS,
  normalizeChatWidthMode,
  normalizeMotionPreference,
  normalizeReplyFontFamily,
  normalizeResponseStyle,
  normalizeUserAvatarDataUrl,
  type AppSettings,
  type ThemeMode,
} from "../../shared/protocol";
import {
  normalizeEffort,
  normalizeFontScale,
  normalizePermissionMode,
  normalizeSidebarWidth,
  normalizeSortMode,
} from "./row-mappers";

export function readSettingsFromDb(db: DatabaseSync): AppSettings {
  const row = db
    .prepare(
      `SELECT theme_mode, subagent_access, response_style, font_scale, reply_font_family, chat_width_mode, reduce_motion, user_avatar_data_url,
              sidebar_collapsed, sidebar_width, sidebar_sort_mode, new_session_draft, default_permission_mode,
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
    userAvatarDataUrl: normalizeUserAvatarDataUrl(row?.user_avatar_data_url),
    sidebarCollapsed: Boolean(row?.sidebar_collapsed),
    sidebarWidth: normalizeSidebarWidth(row?.sidebar_width),
    sidebarSortMode: normalizeSortMode(row?.sidebar_sort_mode),
    newSessionDraft: row?.new_session_draft == null ? "" : String(row.new_session_draft),
    defaultPermissionMode: normalizePermissionMode(row?.default_permission_mode),
    defaultDualModelEnabled: Boolean(row?.default_dual_model_enabled),
    defaultComboId: row?.default_combo_id == null ? null : String(row.default_combo_id),
    defaultPlannerConnectionId: String(row?.default_planner_connection_id || DEFAULT_APP_SETTINGS.defaultPlannerConnectionId),
    defaultPlannerModelId: String(row?.default_planner_model_id || DEFAULT_APP_SETTINGS.defaultPlannerModelId),
    defaultPlannerEffort: normalizeEffort(row?.default_planner_effort, DEFAULT_APP_SETTINGS.defaultPlannerEffort),
    defaultExecutorConnectionId: String(row?.default_executor_connection_id || DEFAULT_APP_SETTINGS.defaultExecutorConnectionId),
    defaultExecutorModelId: String(row?.default_executor_model_id || DEFAULT_APP_SETTINGS.defaultExecutorModelId),
    defaultExecutorEffort: normalizeEffort(row?.default_executor_effort, DEFAULT_APP_SETTINGS.defaultExecutorEffort),
    questionBankDirs: safeJsonParseArray<string>(row?.question_bank_dirs_json).filter(
      (x) => typeof x === "string" && x.trim().length > 0,
    ),
    updateRepo: (row?.update_repo == null ? "" : String(row.update_repo).trim()) || DEFAULT_APP_SETTINGS.updateRepo,
  };
}

export function updateSettingsInDb(db: DatabaseSync, patch: Partial<AppSettings>): AppSettings {
  const current = readSettingsFromDb(db);
  const next: AppSettings = {
    themeMode: patch.themeMode ?? current.themeMode,
    subagentAccess: patch.subagentAccess === "read_only" || patch.subagentAccess === "inherit"
      ? patch.subagentAccess
      : current.subagentAccess,
    responseStyle: normalizeResponseStyle(patch.responseStyle ?? current.responseStyle),
    fontScale: patch.fontScale ? normalizeFontScale(patch.fontScale) : current.fontScale,
    replyFontFamily: normalizeReplyFontFamily(patch.replyFontFamily ?? current.replyFontFamily),
    chatWidthMode: normalizeChatWidthMode(patch.chatWidthMode ?? current.chatWidthMode),
    reduceMotion: normalizeMotionPreference(patch.reduceMotion ?? current.reduceMotion),
    userAvatarDataUrl:
      patch.userAvatarDataUrl !== undefined
        ? normalizeUserAvatarDataUrl(patch.userAvatarDataUrl)
        : current.userAvatarDataUrl,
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
    updateRepo: patch.updateRepo !== undefined ? patch.updateRepo.trim() || DEFAULT_APP_SETTINGS.updateRepo : current.updateRepo,
  };

  db.prepare(
    `UPDATE settings SET
       theme_mode = ?, subagent_access = ?, response_style = ?, font_scale = ?, reply_font_family = ?, chat_width_mode = ?, reduce_motion = ?, user_avatar_data_url = ?,
       sidebar_collapsed = ?, sidebar_width = ?, sidebar_sort_mode = ?, new_session_draft = ?, default_permission_mode = ?,
       default_dual_model_enabled = ?, default_combo_id = ?, default_planner_connection_id = ?, default_planner_model_id = ?, default_planner_effort = ?,
       default_executor_connection_id = ?, default_executor_model_id = ?, default_executor_effort = ?, question_bank_dirs_json = ?, update_repo = ?
     WHERE id = 1`,
  ).run(
    next.themeMode,
    next.subagentAccess,
    next.responseStyle,
    next.fontScale,
    next.replyFontFamily,
    next.chatWidthMode,
    next.reduceMotion,
    next.userAvatarDataUrl,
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
    db.prepare(`UPDATE sessions SET ${syncClauses.join(", ")}`).run(...syncValues);
  }

  return next;
}
