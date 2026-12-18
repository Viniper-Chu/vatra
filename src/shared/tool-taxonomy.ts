import type { AgentToolName } from "./protocol";

/**
 * 工具展示分类的唯一权威来源（前端过程流、进度卡、改动审阅与 shared/turn-stream-split 共用）。
 * 成员以 `AgentToolName` 约束，工具改名或拼错即编译失败；新增同类工具只改这里。
 * 只按「工具类别」归组；某一具体工具的专属渲染仍直接比较其名称。
 */
const toolSet = (names: readonly AgentToolName[]): ReadonlySet<string> => new Set<string>(names);

/** 直接改写工作区文件的工具（产生 diff / 文件变更）。 */
export const FILE_MUTATE_TOOLS = toolSet(["write_file", "edit_file"]);

/** 本地检索类工具（工作区全文与本机题库）。不含联网搜索。 */
export const SEARCH_TOOLS = toolSet(["search_text", "search_question_bank"]);

/** 只读探索类工具：读、列、检索。 */
export const EXPLORATION_TOOLS = toolSet(["read_file", "list_files", "search_text", "search_question_bank"]);

/** 联网检索与网页读取工具。 */
export const WEB_TOOLS = toolSet(["web_search", "web_fetch"]);

/** 前台命令与后台进程托管工具。 */
export const SHELL_TOOLS = toolSet(["run_command", "job_start", "job_list", "job_output", "job_kill"]);

/** 跨会话协作（会话 MCP）工具。 */
export const SESSION_TOOLS = toolSet([
  "list_sessions",
  "read_session",
  "configure_session",
  "create_session",
  "send_session_message",
]);

/** 仅用于编排、不在过程流中作为独立动作展示的协调工具。 */
export const HIDDEN_ORCHESTRATION_TOOLS = toolSet([
  "update_steps",
  "update_goal_state",
  "exit_plan_mode",
  "enter_plan_mode",
  "ask_user_question",
]);

/** 批处理/复合动作的原始 action 名（不是可展示的目标文本）。 */
export const RAW_ACTION_TARGETS: ReadonlySet<string> = new Set([
  "batch_search",
  "batch_read",
  "outline",
  "multi_edit",
  "parallel",
  "sequential",
  "all",
]);
