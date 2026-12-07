import type { ExecutableToolName, ToolCallRecord } from "../../shared/protocol";
import { isReadOnlyExternalMcpTool } from "../mcp-client";
import { describeSessionMcpToolCall, isSessionMcpToolName } from "../session-mcp-defs";

export function buildExtendedToolMetadata(
  name: ExecutableToolName,
  args: Record<string, unknown>,
  rawArgsJson: string,
  callId: string,
): ToolCallRecord {
  if (isSessionMcpToolName(name)) {
    const meta = describeSessionMcpToolCall(name, args);
    return {
      id: callId,
      name,
      argsJson: rawArgsJson,
      title: meta.title,
      target: meta.target,
      riskLevel: meta.riskLevel,
      status: "running",
      startedAt: Date.now(),
    };
  }

  const isExternalMcp = name === "mcp_call_tool";
  const isJobMutating = name === "job_start" || name === "job_kill";
  const actionTag = String(args.action ?? "");
  const externalInspectSchema = isExternalMcp && Boolean(args.inspectSchema);
  const externalMcpRiskLevel: "read" | "command" =
    isExternalMcp && isReadOnlyExternalMcpTool(String(args.toolName ?? ""), externalInspectSchema)
      ? "read"
      : "command";

  const title =
    name === "math_sympy_solve"
      ? `SymPy 符号验算（${String(args.operation ?? "simplify")}）`
      : name === "math_generate_plot"
        ? `SymPy 矢量配图（${String(args.mode ?? "function_2d")}）`
        : name === "math_doc_manage"
          ? `数学讲义排版引擎（${actionTag || "lint_typography"}）`
          : name === "office_document_tool"
            ? `办公文档与表格工具（${actionTag || "inspect"}）`
            : name === "shuyanqiao_ocr_repair"
              ? `数研桥 18765 对照修复（${actionTag || "health"}）`
              : name === "delegate_subagents"
                ? `多子智能体协同（${Array.isArray(args.tasks) ? args.tasks.length : 0} 个角色）`
                : name === "run_prompt_chain"
                  ? `提示词链多阶段处理「${String(args.goal ?? "").slice(0, 24)}」`
                  : name === "evaluate_and_optimize"
                    ? `${args.mode === "reflection" ? "自我反思审校" : "独立评估与优化闭环"}`
                    : name === "job_start"
                      ? `启动后台进程 ${String(args.command ?? "").slice(0, 32)}`
                      : name === "job_list"
                        ? "列出托管后台进程"
                        : name === "job_output"
                          ? `查看后台进程输出 (${String(args.jobId ?? "")})`
                          : name === "job_kill"
                            ? `终止后台进程 (${String(args.jobId ?? "")})`
                            : name === "search_question_bank"
                              ? `检索本地题库「${String(args.query ?? "").slice(0, 24)}」`
                              : name === "web_search"
                                ? `联网搜索「${String(args.query ?? "").slice(0, 24)}」`
                                : name === "web_fetch"
                                  ? `抓取网页 ${String(args.url ?? "").slice(0, 42)}`
                                  : `调用 MCP 工具 ${String(args.toolName ?? "")}`;

  const deliverablePath =
    name === "math_doc_manage" ||
    name === "office_document_tool" ||
    name === "shuyanqiao_ocr_repair"
      ? String(args.filePath ?? args.outputPath ?? "").trim()
      : name === "math_generate_plot"
        ? String(args.outputPath ?? args.slug ?? "").trim()
        : "";

  const target =
    name === "math_sympy_solve"
      ? String(args.expression ?? "").slice(0, 60)
      : name === "math_generate_plot" || name === "math_doc_manage"
        ? String(args.title ?? args.slug ?? args.filePath ?? "").slice(0, 60)
        : name === "office_document_tool" || name === "shuyanqiao_ocr_repair"
          ? String(args.filePath ?? args.outputPath ?? actionTag).slice(0, 60)
          : name === "delegate_subagents"
            ? String(args.mode ?? "parallel")
            : name === "run_prompt_chain"
              ? String(args.goal ?? "prompt_chain").slice(0, 60)
              : name === "evaluate_and_optimize"
                ? String(args.mode ?? "evaluator_optimizer")
                : name === "job_start"
                  ? String(args.command ?? "").slice(0, 80)
                  : name === "job_list" || name === "job_output" || name === "job_kill"
                    ? String(args.jobId ?? "all").slice(0, 60)
                    : name === "search_question_bank" || name === "web_search"
                      ? String(args.query ?? "").slice(0, 60)
                      : name === "web_fetch"
                        ? String(args.url ?? "").slice(0, 80)
                        : `${String(args.serverId ?? "")}:${String(args.toolName ?? "")}`;

  return {
    id: callId,
    name,
    argsJson: rawArgsJson,
    title,
    target,
    ...(deliverablePath ? { filePath: deliverablePath } : {}),
    ...(name === "search_question_bank" || name === "web_search"
      ? { searchQuery: String(args.query ?? "").slice(0, 80) }
      : {}),
    riskLevel: isJobMutating
      ? "command"
      : isExternalMcp
        ? externalMcpRiskLevel
        : name === "math_generate_plot" ||
            (name === "math_doc_manage" && actionTag !== "lint_typography") ||
            (name === "office_document_tool" &&
              (actionTag === "create_pdf" ||
                actionTag === "create_docx" ||
                actionTag === "create_xlsx" ||
                actionTag === "create_pptx"))
          ? "write"
          : "read",
    status: "running",
    startedAt: Date.now(),
  };
}
