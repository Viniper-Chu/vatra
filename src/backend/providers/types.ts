import { modelSupportsVision, type ReasoningEffort } from "../../shared/model-presets";
import type {
  AgentToolName,
  ChatMessage,
  ConnectionConfig,
  ConnectionTestResult,
  TurnUsage,
} from "../../shared/protocol";
import type { ResolvedLocalPolicy } from "../local-qwen-probe";

export interface ToolSchemaDef {
  name: AgentToolName;
  description: string;
  inputSchema: Record<string, unknown>;
}

export type ProviderDeltaEvent =
  | { type: "reasoning-delta"; text: string }
  | { type: "text-delta"; text: string }
  | { type: "tool-call"; id: string; name: AgentToolName; argsJson: string }
  | { type: "usage"; usage: TurnUsage };

export interface ProviderStreamOptions {
  connection: ConnectionConfig;
  apiKey?: string;
  modelId: string;
  reasoningEffort: ReasoningEffort;
  messages: ChatMessage[];
  tools?: ToolSchemaDef[];
  extraSystemPrompt?: string;
  localPolicy?: ResolvedLocalPolicy;
  signal: AbortSignal;
}

export interface ProtocolAdapter {
  stream(options: ProviderStreamOptions): AsyncIterable<ProviderDeltaEvent>;
  testConnection(connection: ConnectionConfig, apiKey?: string): Promise<ConnectionTestResult>;
}

export const VATRE_BASE_SYSTEM_PROMPT =
  "你是 Vatre，一名严谨的高中数学、文档排版与软件工程桌面智能助手。数学公式请统一使用标准 LaTeX 语法（行内公式使用 $...$，独立成行公式使用 $$...$$），推导步骤保持清晰完整。";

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

export function resolveModelSupportsVision(connection: ConnectionConfig, modelId: string): boolean {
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
