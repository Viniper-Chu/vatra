import type { AgentToolName, ToolCallRecord } from "./protocol";
import { repairAndParseToolArgs } from "./path-utils";

/**
 * 工具展示分类的唯一权威来源（前端过程流、进度卡、改动审阅与 shared/turn-stream-split 共用）。
 * 成员以 `AgentToolName` 约束，工具改名或拼错即编译失败；新增同类工具只改这里。
 * 只按「工具类别」归组；某一具体工具的专属渲染仍直接比较其名称。
 */
const toolSet = (names: readonly AgentToolName[]): ReadonlySet<string> => new Set<string>(names);

/** 直接改写工作区文件的工具（产生 diff / 文件变更）；仅内部经 isFileEditCall / isFileEditAction 暴露。 */
const FILE_MUTATE_TOOLS = toolSet(["write_file", "edit_file"]);

/** 本地检索类工具（工作区全文与本机题库）。不含联网搜索。 */
export const SEARCH_TOOLS = toolSet(["search_text", "search_question_bank"]);

/** 只读探索类工具：读、列、检索。 */
const EXPLORATION_TOOLS = toolSet(["read_file", "list_files", "search_text", "search_question_bank"]);

/** 联网检索与网页读取工具（结果按搜索 / 网页正文渲染）。 */
export const WEB_TOOLS = toolSet(["web_search", "web_fetch"]);

/** 联网活动：检索、读取网页与浏览器操作（过程流归组、图标、计数）。 */
export const WEB_ACTIVITY_TOOLS = toolSet(["web_search", "web_fetch", "browser_automate"]);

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

type ClassifiableCall = Pick<ToolCallRecord, "name" | "argsJson" | "diffStat" | "diffPatch">;

/**
 * 这次调用是否改写了文件——过程流、进度卡、摘要与实时动词的唯一判定。
 * code_intelligence 按语义判定（`multi_edit` 动作或已产生 diff），与后端 `isMutatingToolCall` 一致；
 * 不看 riskLevel：敏感目标会把写入提升为 "sensitive"，按风险级别判定会漏判。
 */
export function isFileEditCall(tc: ClassifiableCall): boolean {
  if (tc.name === "code_intelligence" && (tc.diffStat || tc.diffPatch)) return true;
  return isFileEditAction(tc.name, repairAndParseToolArgs(tc.argsJson).value);
}

/**
 * 按工具名与已解析参数判定是否改写文件——后端策略（并发、循环守卫、审批、读写目标）与前端展示共用的唯一规则。
 * code_intelligence 只有 `multi_edit` 动作改写文件。
 */
export function isFileEditAction(name: string, args: Record<string, unknown>): boolean {
  if (FILE_MUTATE_TOOLS.has(name)) return true;
  return name === "code_intelligence" && toolAction(name, args) === "multi_edit";
}

/** 各工具未传 action 时执行的默认动作（与执行器一致）。 */
const DEFAULT_TOOL_ACTION: Partial<Record<AgentToolName, string>> = {
  code_intelligence: "outline",
  browser_automate: "snapshot",
  memory_manage: "list",
  shuyanqiao_ocr_repair: "health",
  office_document_tool: "inspect",
  math_doc_manage: "lint_typography",
};

/**
 * 工具 action 参数的唯一解析：缺省取该工具默认动作，转字符串并去首尾空白。
 * 执行器分发与所有策略判定（审批、只读、并发、读写目标）必须用同一解析，
 * 否则 `" multi_edit"`、`["multi_edit"]` 之类写法会让判定与实际执行分叉。
 */
export function toolAction(name: string, args: Record<string, unknown>): string {
  return String(args.action ?? DEFAULT_TOOL_ACTION[name as AgentToolName] ?? "").trim();
}

/** 只读探索：读、列、检索，以及不改文件的 code_intelligence（大纲、批量读取 / 检索）。 */
export function isExplorationCall(tc: ClassifiableCall): boolean {
  return EXPLORATION_TOOLS.has(tc.name) || (tc.name === "code_intelligence" && !isFileEditCall(tc));
}

/**
 * 扩展工具路径类参数的唯一解析（filePath / outputPath / outputDir / paths[] / slices[].path / edits[].path 等）：
 * 与执行器相同地转字符串并去首尾空白；缺省为空串。策略判定（读写目标、敏感路径）与执行器必须用同一解析，
 * 否则 `["~/.ssh/id_rsa"]` 之类非字符串写法会让判定看不到目标、执行器却照常读写。
 */
export function toolPathArg(value: unknown): string {
  return value === undefined || value === null ? "" : String(value).trim();
}
