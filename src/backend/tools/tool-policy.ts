import { repairAndParseToolArgs } from "../../shared/path-utils";
import { isReadOnlyExternalMcpTool } from "../mcp-client";

export const WORKSPACE_TOOL_NAMES = new Set<string>([
  "list_files",
  "search_text",
  "read_file",
  "write_file",
  "edit_file",
  "run_command",
]);

export const EXTENDED_TOOL_NAMES = new Set<string>([
  "math_sympy_solve",
  "math_generate_plot",
  "math_doc_manage",
  "office_document_tool",
  "shuyanqiao_ocr_repair",
  "delegate_subagents",
  "run_prompt_chain",
  "evaluate_and_optimize",
  "job_start",
  "job_list",
  "job_output",
  "job_kill",
  "search_question_bank",
  "mcp_call_tool",
  "code_intelligence",
  "browser_automate",
  "web_search",
  "web_fetch",
  "list_sessions",
  "read_session",
  "configure_session",
  "create_session",
  "send_session_message",
]);

/**
 * 统一判定任意工具调用是否会产生写盘、进程或外部状态变更（只读规划/访谈阶段与只读子智能体共用）。
 */
export function isMutatingToolCall(name: string, parsedArgs: Record<string, unknown>): boolean {
  if (name === "write_file" || name === "edit_file" || name === "run_command") return true;
  const action = String(parsedArgs.action ?? "");
  if (name === "memory_manage") return action === "save" || action === "delete";
  if (name === "math_generate_plot") return true;
  if (name === "math_doc_manage") return action !== "lint_typography";
  if (name === "office_document_tool") {
    return (
      action === "create_pdf" ||
      action === "create_docx" ||
      action === "create_xlsx" ||
      action === "create_pptx"
    );
  }
  if (name === "shuyanqiao_ocr_repair") return action === "ocr_and_normalize";
  if (name === "code_intelligence") return action === "multi_edit";
  if (name === "browser_automate") return action !== "snapshot" && action !== "close";
  if (name === "mcp_call_tool") {
    return !isReadOnlyExternalMcpTool(
      String(parsedArgs.toolName ?? ""),
      Boolean(parsedArgs.inspectSchema),
    );
  }
  return (
    name === "job_start" ||
    name === "job_kill" ||
    name === "configure_session" ||
    name === "create_session" ||
    name === "send_session_message"
  );
}

const PARALLEL_READ_ONLY_TOOLS = new Set<string>([
  "list_files",
  "search_text",
  "read_file",
  "web_search",
  "web_fetch",
  "search_question_bank",
  "job_list",
  "job_output",
  "list_sessions",
  "read_session",
]);

/**
 * 判定单步中的连续工具调用是否可安全并发执行（仅限只读且无共享状态竞争的工具）。
 */
export function isReadOnlyToolCallSafe(name: string, argsJson: string): boolean {
  if (PARALLEL_READ_ONLY_TOOLS.has(name)) return true;
  if (name === "code_intelligence") {
    const parsed = repairAndParseToolArgs(argsJson);
    return parsed.ok && String(parsed.value.action ?? "outline") !== "multi_edit";
  }
  return false;
}
