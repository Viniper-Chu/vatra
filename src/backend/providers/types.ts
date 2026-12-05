import type { ReasoningEffort } from "../../shared/model-presets";
import type {
  ChatMessage,
  ConnectionConfig,
  ConnectionTestResult,
  TurnUsage,
  WorkspaceToolName,
} from "../../shared/protocol";
import type { ResolvedLocalPolicy } from "../local-qwen-probe";

export interface ToolSchemaDef {
  name: WorkspaceToolName;
  description: string;
  inputSchema: Record<string, unknown>;
}

export type ProviderDeltaEvent =
  | { type: "reasoning-delta"; text: string }
  | { type: "text-delta"; text: string }
  | { type: "tool-call"; id: string; name: WorkspaceToolName; argsJson: string }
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

export function formatUserMessageTextForProvider(msg: ChatMessage): string {
  if (msg.quotedText?.trim()) {
    const quotedLines = msg.quotedText
      .trim()
      .split(/\r?\n/u)
      .map((line) => `> ${line}`)
      .join("\n");
    return `[针对以下局部内容的追问]\n${quotedLines}\n\n${msg.content}`;
  }
  return msg.content;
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
