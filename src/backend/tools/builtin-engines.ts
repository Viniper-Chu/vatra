import type { BuiltinMcpId, McpServerConfig } from "../../shared/protocol";
import { isSessionMcpToolName } from "../session-mcp-defs";

/**
 * 内置引擎与其工具的唯一归属表：模型可见工具（runtime-context）与执行器拒绝（extended-tool-executor）共用，
 * 关闭某引擎后其工具既不再提供、也无法经原生工具调用执行。未列出的工具不受引擎开关约束；办公文档工具 office_document_tool 有意不归属任何引擎（P-12 决定：恒可用）。
 */
const ENGINE_OF_TOOL: Readonly<Record<string, BuiltinMcpId>> = {
  math_sympy_solve: "vatra-math-solver",
  math_generate_plot: "vatra-math-solver",
  math_doc_manage: "vatra-math-doc",
  shuyanqiao_ocr_repair: "vatra-shuyanqiao",
  search_question_bank: "vatra-question-bank",
};

function engineOfTool(name: string): BuiltinMcpId | undefined {
  return isSessionMcpToolName(name) ? "vatra-app-tools" : ENGINE_OF_TOOL[name];
}

export function isBuiltinEngineEnabled(servers: readonly McpServerConfig[], engine: BuiltinMcpId): boolean {
  return servers.some((s) => s.builtinId === engine && s.enabled);
}

/** 工具所属内置引擎已关闭时返回 false；不属于任何内置引擎的工具恒为 true。 */
export function isToolEngineEnabled(servers: readonly McpServerConfig[], toolName: string): boolean {
  const engine = engineOfTool(toolName);
  return engine === undefined || isBuiltinEngineEnabled(servers, engine);
}
