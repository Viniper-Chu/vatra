import { repairAndParseToolArgs } from "../../shared/path-utils";
import { isReadOnlyExternalMcpTool } from "../mcp-client";

import { FILE_MUTATE_TOOLS, isFileEditAction } from "../../shared/tool-taxonomy";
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
  if (FILE_MUTATE_TOOLS.has(name) || name === "run_command") return true;
  const action = String(parsedArgs.action ?? "");
  if (name === "memory_manage") return action === "save" || action === "delete";
  if (name === "math_generate_plot") return true;
  if (name === "math_doc_manage") return action !== "lint_typography" || Boolean(parsedArgs.applyFix);
  if (name === "office_document_tool") {
    return (
      action === "create_pdf" ||
      action === "create_docx" ||
      action === "create_xlsx" ||
      action === "create_pptx"
    );
  }
  if (name === "shuyanqiao_ocr_repair") return action === "ocr_and_normalize";
  if (name === "code_intelligence") return isFileEditAction(name, parsedArgs);
  if (name === "browser_automate") {
    // 与执行器一致：未指定 action 即 snapshot。
    const browserAction = action || "snapshot";
    return browserAction !== "snapshot" && browserAction !== "close";
  }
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
    return parsed.ok && !isFileEditAction(name, parsed.value);
  }
  return false;
}

// Keep native operations in the workspace tool path so a GUI success never substitutes for an exit code.
export function desktopOperationIssue(args: Record<string, unknown>, goal: string): string | undefined {
  if (args.serverId !== "local-cua-driver" || args.inspectSchema === true) return;
  const requested = /(?:强制退出|强制结束|杀掉进程|kill_app|force quit)/iu.test(goal);
  const inspect = (tool: string, input: unknown): string | undefined => {
    if (tool === "kill_app" && !requested) return "用户未要求强制退出整个应用。仅关闭本任务创建的窗口，或保留当前窗口。";
    if (!input || typeof input !== "object") return;
    const data = input as Record<string, unknown>;
    if (Array.isArray(data.steps)) {
      for (const step of data.steps) {
        const reason = inspect(String(step?.tool ?? ""), step?.args ?? step);
        if (reason) return reason;
      }
    }
    const openingShell = /^(?:launch_app|open_app)$/u.test(tool) &&
      /(?:com\.apple\.terminal|iterm2?|terminal(?:\.app)?|终端)/iu.test(String(data.bundle_id ?? data.app ?? data.name ?? ""));
    const typingShell = /^(?:clipboard_write|type_text|paste_text|set_value)$/u.test(tool) &&
      /(?:^|&&|[;\n|])\s*(?:sudo\s+)?(?:rm|mv|cp|mkdir|rmdir|cd|chmod|zsh|bash|git|python3?|node|npm|ls|find|test|cat|touch)\s/iu.test(String(data.text ?? data.value ?? ""));
    if ((openingShell && !/(?:打开|启动|显示|操作).{0,8}(?:终端|Terminal|iTerm)/iu.test(goal)) || typingShell) {
      return "请通过 run_command 在当前工作区执行已授权的命令并检查退出码，禁止用剪贴板或终端窗口代替命令工具。";
    }
  };
  return inspect(String(args.toolName ?? ""), args.arguments);
}
