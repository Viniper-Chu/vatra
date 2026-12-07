import { modelSupportsVision, type ReasoningEffort } from "../../shared/model-presets";
import type {
  AgentToolName,
  ChatMessage,
  ConnectionConfig,
  ConnectionTestResult,
  TurnUsage,
} from "../../shared/protocol";
import type { ResolvedLocalPolicy } from "../local-qwen-probe";
import { isLoopbackUrl } from "../net-policy";

export interface ToolSchemaDef {
  name: AgentToolName;
  description: string;
  inputSchema: Record<string, unknown>;
}

export type ProviderDeltaEvent =
  | { type: "reasoning-delta"; text: string }
  | { type: "text-delta"; text: string }
  | { type: "tool-call"; id: string; name: AgentToolName; argsJson: string }
  | { type: "usage"; usage: TurnUsage; finishReason?: string | null };

export interface ProviderStreamOptions {
  connection: ConnectionConfig;
  apiKey?: string;
  modelId: string;
  reasoningEffort: ReasoningEffort;
  messages: ChatMessage[];
  tools?: ToolSchemaDef[];
  toolChoice?: "auto" | "none";
  extraSystemPrompt?: string;
  localPolicy?: ResolvedLocalPolicy;
  signal: AbortSignal;
}

export interface ProtocolAdapter {
  stream(options: ProviderStreamOptions): AsyncIterable<ProviderDeltaEvent>;
  testConnection(connection: ConnectionConfig, apiKey?: string): Promise<ConnectionTestResult>;
}

export const VATRA_BASE_SYSTEM_PROMPT =
  "你是 Vatra，一名全能型桌面 AI Agent 与工程/数学/文档工作助手（对标 Claude Code、Codex 与 DeepSeek Harness）。你始终拥有完整的工作区与本机工具能力：文件检索读写与修改（list_files / search_text / read_file / write_file / edit_file）、高效批量代码工程与原子多文件修改（code_intelligence 支持 outline 大纲行号、batch_read 批量切片、batch_search 并发检索、multi_edit 原子多文件替换，优先于逐个盲读）、终端命令与沙盒执行（run_command，支持 sandbox: true 限制写盘至工作区及可执行截图/脚本/构建测试）、后台托管长时进程（job_start / job_list / job_output / job_kill）、内置无头 Chrome DevTools 浏览器操控（browser_automate 原生支持 navigate / snapshot / click / fill / press / select / scroll / evaluate / screenshot 与控制台报错捕获，前端页面验收优先直接自测）、通用文档生成与审校（office_document_tool，原生支持 create_pdf / create_docx / create_xlsx / create_pptx / inspect / render_pdf_pages）、联网检索与网页读取（web_search / web_fetch）、跨会话持久记忆（memory_manage 支持 list/search/read/save/delete 与去重更新）、跨会话编排与模型调控（list_sessions / read_session / configure_session / create_session / send_session_message，可给其他会话发消息或切换自身/目标会话的模型与思考程度）、SymPy 符号验算与矢量配图（math_sympy_solve / math_generate_plot）、本机题库查重、多角色子智能体协同（delegate_subagents，含 planner/researcher/math_verifier/coder/reviewer 与共享上下文交叉审查）、多阶段提示词链（run_prompt_chain）、自我反思与独立评估优化闭环（evaluate_and_optimize）以及外部 MCP 工具调用（mcp_call_tool，含 cua-driver 桌面 GUI 操控，可先传 inspectSchema: true 查参数）。复杂或高严谨任务请按需调用分步规划（支持 dependsOn/adjustmentReason）、提示词链、评估优化或人工审核；面对任何日常桌面、网页构建与验收、PDF/PPTX/Word/Excel 编写、编码、检索、GUI 操作或数学排版需求，请直接依托工具和权限网关尝试解决，绝不可误称自己“只能做数学或文档”。数学公式统一使用标准 LaTeX（行内 $...$，独立 $$...$$），禁止臆造未读文件内容或未实测的结果。";

export function trimBaseUrl(url: string): string {
  return url.trim().replace(/\/+$/u, "");
}

export interface MultimodalImagePart {
  mimeType: string;
  base64Data: string;
  dataUrl: string;
}

export interface MultimodalUserPayload {
  text: string;
  images: MultimodalImagePart[];
}

export function resolveModelSupportsVision(
  connection: ConnectionConfig,
  modelId: string,
  localPolicy?: ResolvedLocalPolicy,
): boolean {
  if ((connection.isLocal || isLoopbackUrl(connection.baseUrl)) && localPolicy?.visionEnabled !== undefined) {
    return localPolicy.visionEnabled;
  }
  const meta = connection.models.find((m) => m.id === modelId);
  return modelSupportsVision(modelId, meta);
}

export function formatUserMessageTextForProvider(msg: ChatMessage): string {
  return extractMultimodalPayload(msg, false).text;
}

export function extractMultimodalPayload(
  msg: ChatMessage,
  supportsVision: boolean,
): MultimodalUserPayload {
  const blocks: string[] = [];
  if (msg.quotedText?.trim()) {
    const quotedLines = msg.quotedText
      .trim()
      .split(/\r?\n/u)
      .map((line) => `> ${line}`)
      .join("\n");
    blocks.push(`[针对以下局部内容的追问]\n${quotedLines}`);
  }
  if (msg.content.trim()) {
    blocks.push(msg.content);
  }
  const refBlock = msg.referencedContextBlock?.trim();
  if (refBlock && !msg.content.includes(refBlock)) {
    blocks.push(refBlock);
  }

  const images: MultimodalImagePart[] = [];
  for (const att of msg.attachments ?? []) {
    if (att.extractedText?.trim()) {
      const metaTags = [
        att.pageCount ? `${att.pageCount} 页` : "",
        att.formulaCount ? `含 ${att.formulaCount} 处公式` : "",
      ]
        .filter(Boolean)
        .join(", ");
      blocks.push(
        `[附件文档：${att.name}${metaTags ? `（${metaTags}）` : ""}]\n${att.extractedText.trim()}`,
      );
    }

    if (att.previewDataUrl) {
      const match = /^data:(image\/[A-Za-z0-9.+-]+);base64,(.+)$/su.exec(att.previewDataUrl);
      if (match && supportsVision) {
        images.push({
          mimeType: match[1],
          base64Data: match[2],
          dataUrl: att.previewDataUrl,
        });
      } else if (!supportsVision && att.kind === "image") {
        blocks.push(`[提示：用户附带图片「${att.name}」，但当前模型未开启原生视觉接口]`);
      }
    }
  }

  return {
    text: blocks.join("\n\n").trim() || msg.content,
    images,
  };
}

export function formatDeepSeekAuthDiagnostic(
  status: number,
  apiKey?: string,
  baseUrl?: string,
  presetId?: string,
): string | null {
  if (status !== 401 && status !== 403) return null;
  const isOfficialDs = presetId === "deepseek" || (baseUrl ?? "").includes("api.deepseek.com");
  const trimmed = (apiKey ?? "").trim();
  if (
    isOfficialDs &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu.test(trimmed)
  ) {
    return "DeepSeek 官方接口鉴权失败（HTTP 401）：官方 API Key 通常以 sk- 开头，当前密钥为 UUID 格式（常见于控制台 Key ID 或火山方舟等第三方托管平台）。若使用 DeepSeek 官方平台请填入 sk- 密钥；若使用火山方舟等平台请同步修改接口地址与模型 ID。";
  }
  return null;
}

export async function readHttpErrorText(res: Response): Promise<string> {
  const raw = await res.text().catch(() => "");
  if (!raw) return `HTTP ${res.status} ${res.statusText}`;
  try {
    const parsed = JSON.parse(raw) as { error?: { message?: string } | string; message?: string };
    if (typeof parsed.error === "string") return parsed.error;
    if (parsed.error && typeof parsed.error.message === "string") return parsed.error.message;
    if (typeof parsed.message === "string") return parsed.message;
  } catch {
    // 非 JSON 错误体直接截断展示
  }
  return raw.slice(0, 260);
}
