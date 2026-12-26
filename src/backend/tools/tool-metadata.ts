import type { ExecutableToolName, ToolCallRecord } from "../../shared/protocol";
import { isReadOnlyExternalMcpTool } from "../mcp-client";
import { describeSessionMcpToolCall, isSessionMcpToolName } from "../session-mcp-defs";
import { baseFileName } from "../../shared/path-utils";
import { isMutatingToolCall } from "./tool-policy";
import { isFileEditAction, toolAction, toolPathArg } from "../../shared/tool-taxonomy";

/** 生成或修改本地文档的扩展工具（写入时须过审批闸门）。 */
export const DOCUMENT_WRITE_TOOLS: ReadonlySet<string> = new Set([
  "math_doc_manage",
  "math_generate_plot",
  "office_document_tool",
  "shuyanqiao_ocr_repair",
]);

const strArg = (v: unknown): string[] => {
  const path = toolPathArg(v);
  return path ? [path] : [];
};
/** 数组参数中的路径：元素为对象取其 key 字段，否则元素本身即路径（与执行器一致）。 */
const pathsOf = (items: unknown, key: string): string[] =>
  Array.isArray(items)
    ? items.flatMap((it) =>
        it && typeof it === "object" && !Array.isArray(it) ? strArg((it as Record<string, unknown>)[key]) : strArg(it),
      )
    : [];

/** create_pdf 的 keepTex 在 PDF 旁另写同名 .tex（无 .pdf 后缀时追加 .tex，避免覆写刚生成的 PDF）。 */
export function deriveKeptTexPath(outputPath: string): string {
  return /\.pdf$/iu.test(outputPath) ? outputPath.replace(/\.pdf$/iu, ".tex") : `${outputPath}.tex`;
}

function keptTexPath(args: Record<string, unknown>): string | undefined {
  if (!args.keepTex) return undefined;
  const out = toolPathArg(args.outputPath) || "document.pdf";
  return deriveKeptTexPath(out);
}

function defaultWriteTarget(name: string, action: string): string | undefined {
  if (name === "office_document_tool") {
    if (action === "create_pdf") return "document.pdf";
    if (action === "create_docx") return "document.docx";
    if (action === "create_xlsx") return "workbook.xlsx";
    if (action === "create_pptx") return "presentation.pptx";
  } else if (name === "math_generate_plot") {
    return "plots";
  } else if (name === "math_doc_manage" && action === "compile_dual_handout") {
    return "handouts";
  } else if (name === "browser_automate" && action === "screenshot") {
    return ".vatra-browser";
  }
  return undefined;
}

/**
 * 扩展工具本次调用会读取 / 写入的本地路径（相对路径按工作区解析），
 * 供执行器以 read_file / write_file 同一规则判定敏感目标。按已判定的风险级别区分读写。
 */
export function toolFileTargets(
  name: string,
  args: Record<string, unknown>,
  riskLevel: ToolCallRecord["riskLevel"],
): { reads: string[]; writes: string[] } {
  const action = toolAction(name, args);
  if (DOCUMENT_WRITE_TOOLS.has(name)) {
    if (riskLevel === "write") {
      const wb = args.targetWriteback;
      const writebackPath = wb && typeof wb === "object" ? (wb as Record<string, unknown>).path : undefined;
      const explicitWrites = [args.filePath, args.outputPath, args.outputDir, writebackPath].flatMap(strArg);
      const fallback = explicitWrites.length === 0 ? defaultWriteTarget(name, action) : undefined;
      return {
        reads: strArg(args.cropImagePath),
        writes: [...explicitWrites, ...(fallback ? [fallback] : []), ...(keptTexPath(args) ? [keptTexPath(args)!] : [])],
      };
    }
    return { reads: [args.filePath, args.cropImagePath].flatMap(strArg), writes: [] };
  }
  if (name === "code_intelligence") {
    return isFileEditAction(name, args)
      ? { reads: [], writes: pathsOf(args.edits, "path") }
      : {
          reads: [...pathsOf(args.paths, "path"), ...pathsOf(args.slices, "path"), ...pathsOf(args.queries, "path")],
          writes: [],
        };
  }
  if (name === "browser_automate" && action === "screenshot") {
    const out = strArg(args.outputPath);
    return { reads: [], writes: out.length > 0 ? out : [defaultWriteTarget(name, action)!] };
  }
  return { reads: [], writes: [] };
}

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
  const actionTag = toolAction(name, args);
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
                                  : name === "code_intelligence"
                                    ? actionTag === "multi_edit"
                                      ? `批量原子编辑 ${Array.isArray(args.edits) ? args.edits.length : 0} 个文件`
                                      : actionTag === "batch_read"
                                        ? `批量读取 ${Array.isArray(args.slices) ? args.slices.length : 0} 段代码`
                                        : actionTag === "batch_search"
                                          ? `并发检索 ${Array.isArray(args.queries) ? args.queries.length : 0} 组关键词`
                                          : `解析代码大纲（${Array.isArray(args.paths) ? args.paths.length : 0} 个文件）`
                                    : name === "browser_automate"
                                      ? `浏览器操控（${actionTag || "snapshot"}）`
                                      : `调用 MCP 工具 ${String(args.toolName ?? "")}`;

  const deliverablePath =
    DOCUMENT_WRITE_TOOLS.has(name) && name !== "math_generate_plot"
      ? String(args.filePath ?? args.outputPath ?? "").trim()
      : name === "math_generate_plot"
        ? String(args.outputPath ?? args.slug ?? "").trim()
        : name === "browser_automate" && actionTag === "screenshot"
          ? String(args.outputPath ?? "").trim()
          : "";

  const codeTargetSummary = (() => {
    if (name !== "code_intelligence") return "";
    if (actionTag === "batch_search" && Array.isArray(args.queries)) {
      return args.queries
        .slice(0, 3)
        .map((q) => (q && typeof q === "object" ? String((q as Record<string, unknown>).pattern ?? "").trim() : ""))
        .filter(Boolean)
        .join("、");
    }
    if (actionTag === "outline" && Array.isArray(args.paths)) {
      return args.paths.slice(0, 2).map((p) => baseFileName(String(p))).filter(Boolean).join("、");
    }
    if (actionTag === "batch_read" && Array.isArray(args.slices)) {
      return args.slices
        .slice(0, 2)
        .map((s) => (s && typeof s === "object" ? baseFileName(String((s as Record<string, unknown>).path ?? "")) : ""))
        .filter(Boolean)
        .join("、");
    }
    if (actionTag === "multi_edit" && Array.isArray(args.edits)) {
      return args.edits
        .slice(0, 2)
        .map((e) => (e && typeof e === "object" ? baseFileName(String((e as Record<string, unknown>).path ?? "")) : ""))
        .filter(Boolean)
        .join("、");
    }
    return "";
  })();

  const target =
    name === "math_sympy_solve"
      ? String(args.expression ?? "").slice(0, 60)
      : name === "math_generate_plot" || name === "math_doc_manage"
        ? String(args.title ?? args.slug ?? args.filePath ?? "").slice(0, 60)
        : name === "office_document_tool" || name === "shuyanqiao_ocr_repair"
          ? String(args.filePath ?? args.outputPath ?? "").slice(0, 60)
          : name === "delegate_subagents" || name === "evaluate_and_optimize"
            ? ""
            : name === "run_prompt_chain"
              ? String(args.goal ?? "").slice(0, 60)
              : name === "job_start"
                ? String(args.command ?? "").slice(0, 80)
                : name === "job_list" || name === "job_output" || name === "job_kill"
                  ? String(args.jobId ?? "").slice(0, 60)
                  : name === "search_question_bank" || name === "web_search"
                    ? String(args.query ?? "").slice(0, 60)
                    : name === "web_fetch"
                      ? String(args.url ?? "").slice(0, 80)
                      : name === "code_intelligence"
                        ? codeTargetSummary.slice(0, 60)
                        : name === "browser_automate"
                          ? String(args.url ?? args.selector ?? (args.ref !== undefined ? `#${args.ref}` : "")).slice(0, 80)
                          : `${String(args.serverId ?? "")}:${String(args.toolName ?? "")}`;

  const browserRisk: ToolCallRecord["riskLevel"] = !isMutatingToolCall(name, args)
    ? "read"
    : actionTag === "evaluate"
      ? "command"
      : "write";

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
        : name === "browser_automate"
          ? browserRisk
          : isMutatingToolCall(name, args)
            ? "write"
            : "read",
    status: "running",
    startedAt: Date.now(),
  };
}
