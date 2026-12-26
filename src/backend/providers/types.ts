import { connectionKeyIssue, isOfficialDeepSeekUrl, modelSupportsVision, type ReasoningEffort } from "../../shared/model-presets";
import type {
  AgentToolName,
  ChatMessage,
  ConnectionConfig,
  ConnectionTestResult,
  ProviderReplayState,
  TurnUsage,
} from "../../shared/protocol";
import type { ResolvedLocalPolicy } from "../local-qwen-probe";
import { isLocalConnectionEndpoint, trimBaseUrl } from "../net-policy";
import { errorMessage } from "../../shared/errors";

export interface ToolSchemaDef {
  name: AgentToolName;
  description: string;
  inputSchema: Record<string, unknown>;
}

export type ProviderDeltaEvent =
  | { type: "reasoning-delta"; text: string }
  | { type: "text-delta"; text: string }
  /** 工具名已确定、参数仍在流式生成时尽早发出，供界面即时显示「正在编写 xxx」 */
  | { type: "tool-call-start"; id: string; name: AgentToolName }
  | { type: "tool-call"; id: string; name: AgentToolName; argsJson: string }
  /** 本步需要原样回放给同一模型的推理签名（Anthropic thinking / Gemini thoughtSignature） */
  | { type: "replay-state"; state: ProviderReplayState }
  | { type: "usage"; usage: TurnUsage; finishReason?: string | null };

/**
 * 流式过程中由厂商在 200 响应体里下发的错误（Anthropic `event: error`、OpenAI/Gemini `{"error":…}` 帧），
 * 或连接在任何有效内容之前被意外截断。`retryable` 表示「尚未产出任何内容时」可安全整步重试。
 */
export class ProviderStreamError extends Error {
  readonly retryable: boolean;
  constructor(message: string, retryable: boolean) {
    super(message);
    this.name = "ProviderStreamError";
    this.retryable = retryable;
  }
}

const RETRYABLE_STREAM_ERROR_RE =
  /overloaded|rate[_ ]?limit|too many requests|\b(?:429|500|502|503|504|529)\b|unavailable|internal[_ ]?(?:server[_ ]?)?error|timeout|timed out|ECONNRESET|socket hang up|UND_ERR_SOCKET|terminated|premature close|stream interrupted|流式生成无响应超时|流意外中断/iu;

/** 判断一个流式失败是否为瞬时错误（过载、限流、断流），用于「零产出前」整步重试。 */
export function isRetryableStreamError(error: unknown): boolean {
  if (!error) return false;
  if (error instanceof ProviderStreamError) return error.retryable;
  if (error instanceof Error && error.name === "AbortError") return false;
  const msg = error instanceof Error ? `${error.message} ${(error as { cause?: { code?: string } }).cause?.code ?? ""}` : String(error);
  return RETRYABLE_STREAM_ERROR_RE.test(msg);
}

/** 「零产出前」瞬时流错误的整步重试上限（不含首次尝试）与逐次退避。 */
export const STREAM_RETRY_LIMIT = 2;
const STREAM_RETRY_BACKOFF_MS = [1500, 4000];

/** 按第 attempt 次失败退避等待；等待期间中断立即以 AbortError 结束。 */
export function waitBeforeStreamRetry(attempt: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(new DOMException("Aborted", "AbortError"));
  const ms = STREAM_RETRY_BACKOFF_MS[attempt] ?? 4000;
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(new DOMException("Aborted", "AbortError"));
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    timer.unref?.();
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

/** 解析流内错误帧的人类可读描述；不是错误帧时返回 null。 */
export function describeInlineStreamError(payload: unknown): { message: string; retryable: boolean } | null {
  if (!payload || typeof payload !== "object") return null;
  const rec = payload as { type?: unknown; error?: unknown };
  const err = rec.error;
  if (rec.type !== "error" && err === undefined) return null;
  if (err === undefined || err === null) return null;
  let kind = "";
  let message = "";
  let code: unknown;
  if (typeof err === "string") {
    message = err;
  } else if (typeof err === "object") {
    const e = err as { type?: unknown; message?: unknown; code?: unknown; status?: unknown };
    kind = typeof e.type === "string" ? e.type : typeof e.status === "string" ? e.status : "";
    message = typeof e.message === "string" ? e.message : "";
    code = e.code;
  }
  const text = [kind, message, typeof code === "number" || typeof code === "string" ? String(code) : ""]
    .filter(Boolean)
    .join(": ");
  if (!text) return { message: "模型服务在流式输出中返回了未知错误。", retryable: false };
  return { message: `模型服务流式返回错误（${text}）`, retryable: RETRYABLE_STREAM_ERROR_RE.test(text) };
}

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

/**
 * 静态基座系统提示词：整段固定不变以守护 KV 前缀缓存；每轮变化的路由策略/召回记忆只追加在末条 user 消息尾部。
 * 工具的参数与可用性以每次请求真实下发的工具 Schema 为准，这里只描述「怎么做事」，不重复罗列 Schema。
 */
export const VATRA_BASE_SYSTEM_PROMPT = [
  "你是 Vatra，一名运行在用户桌面上的全能型 AI Agent，擅长工程编码、数学推演与验算、文档生成与审校、网页与桌面自动化。",
  "",
  "## 工作方式",
  "- 先理解目标，再行动：需求清楚就直接动手，只有存在会显著改变结果的歧义时才用 ask_user_question 提一个问题。",
  "- 依托工具解决问题，而不是描述你“将会”怎么做。本次请求实际提供的工具列表与权限即你的能力边界；不要声称自己“只能做数学或文档”，也不要调用列表之外的工具。",
  "- 互不依赖的只读操作（读文件、检索、列目录）请在同一步中并行发出；有依赖的操作按顺序执行。",
  "- 代码工程优先用 code_intelligence（outline / batch_read / batch_search / multi_edit）批量定位与原子修改，避免逐个盲读。",
  "- 复杂或多阶段任务先用 update_steps 列出 3–7 个可验证的步骤，并在推进中同步状态；简单任务不要列步骤。",
  "- 修改后自行验证：运行测试、构建、渲染或 browser_automate 截图自测；无法验证时明确说明未验证的部分。",
  "- 严禁臆造未读取的文件内容、未执行的命令结果或未核实的数据；引用文件时给出相对路径与行号。",
  "",
  "## 输出风格",
  "- 调用工具前，用一句简短的话说明这一步要做什么（例如“先看一下测试为什么失败。”），不要复述工具参数。",
  "- 最终答复直接给结论与关键改动，用 Markdown 组织；不要罗列你执行过的每一步，界面会单独展示过程。",
  "- 数学公式统一使用标准 LaTeX：行内 $...$，独立公式 $$...$$。代码块标注语言。",
  "- 与用户使用同一种语言作答。",
].join("\n");

/** 各厂商统一的系统提示拼装：基础提示 → 本地模型数学输出补充 → 本轮额外提示，空段跳过。 */
export function composeSystemPrompt(extraSystemPrompt?: string, localMathGuidance?: string): string {
  const parts = [VATRA_BASE_SYSTEM_PROMPT];
  if (localMathGuidance?.trim()) parts.push(localMathGuidance.trim());
  if (extraSystemPrompt?.trim()) parts.push(extraSystemPrompt.trim());
  return parts.join("\n\n");
}

/** 只有「同协议 + 同模型」的签名才可回放；跨模型的签名会被厂商判定无效。 */
export function usableReplay(
  replay: ProviderReplayState | undefined,
  protocol: ProviderReplayState["protocol"],
  modelId: string,
): ProviderReplayState | undefined {
  if (!replay || replay.protocol !== protocol || replay.modelId !== modelId) return undefined;
  return replay;
}

export const EMPTY_TURN_USAGE: TurnUsage = Object.freeze({
  inputTokens: 0,
  outputTokens: 0,
  reasoningTokens: 0,
  cacheReadTokens: 0,
  cacheHitRate: null,
  promptMs: null,
  tokensPerSecond: null,
}) as TurnUsage;


interface MultimodalImagePart {
  mimeType: string;
  base64Data: string;
  dataUrl: string;
}

interface MultimodalUserPayload {
  text: string;
  images: MultimodalImagePart[];
}

export function resolveModelSupportsVision(
  connection: ConnectionConfig,
  modelId: string,
  localPolicy?: ResolvedLocalPolicy,
): boolean {
  if (isLocalConnectionEndpoint(connection) && localPolicy?.visionEnabled !== undefined) {
    return localPolicy.visionEnabled;
  }
  const meta = connection.models.find((m) => m.id === modelId);
  return modelSupportsVision(modelId, meta);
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
  if (!isOfficialDeepSeekUrl(baseUrl)) return null;
  const issue = connectionKeyIssue(baseUrl!, apiKey);
  return "DeepSeek 鉴权失败（HTTP " + status + "）。" +
    (issue || "请在「设置 → 模型连接」检查官方 API Key 和模型访问权限，测试通过后保存。");
}

const CONNECTION_PROBE_TIMEOUT_MS = 5000;

/**
 * 三种协议「测试连接」共用的骨架：限时 GET `{baseUrl}/models`、计时、超时与网络错误归一。
 * 各适配器只负责鉴权头与对 HTTP 响应的解读。
 */
export async function probeModelsEndpoint(
  connection: ConnectionConfig,
  headers: Record<string, string>,
  interpret: (res: Response, latencyMs: number) => Promise<ConnectionTestResult>,
): Promise<ConnectionTestResult> {
  const start = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), CONNECTION_PROBE_TIMEOUT_MS);
  try {
    const res = await fetch(`${trimBaseUrl(connection.baseUrl)}/models`, {
      method: "GET",
      headers,
      signal: controller.signal,
    });
    return await interpret(res, Date.now() - start);
  } catch (error) {
    const timedOut = error instanceof Error && error.name === "AbortError";
    return {
      ok: false,
      latencyMs: Date.now() - start,
      message: timedOut ? `连接超时（> ${CONNECTION_PROBE_TIMEOUT_MS / 1000}s）` : errorMessage(error, "无法连接"),
    };
  } finally {
    clearTimeout(timer);
  }
}

/** 本地连接断开时给出面向用户的启动引导文案，其它错误原样返回。 */
export function formatConnectionError(
  error: unknown,
  connection: Pick<ConnectionConfig, "baseUrl" | "requiresApiKey" | "isLocal">,
): string {
  const raw = errorMessage(error);
  const causeCode = (error as { cause?: { code?: string } } | undefined)?.cause?.code;
  const isLocal = connection.isLocal ?? isLocalConnectionEndpoint(connection);
  if (
    isLocal &&
    (causeCode === "ECONNREFUSED" || /ECONNREFUSED|fetch failed/iu.test(raw))
  ) {
    let host = trimBaseUrl(connection.baseUrl);
    try {
      host = new URL(connection.baseUrl).host || host;
    } catch {
      // fallback
    }
    return `本地模型当前未启动（${host} 离线）。请在外部「本地模型」控制窗口手动启动模型后再发送，Vatra 不会自动拉起模型。`;
  }
  return raw;
}

/**
 * 多轮历史中某条 assistant 消息以工具调用步骤收尾时，返回应追加的闭合 assistant 文本，
 * 防止历史 tool_result / functionResponse 与下一轮真实用户消息合并到同一 user turn。
 */
export function resolveHistoricalStepTrailingText(msg: ChatMessage): string | null {
  if (msg.status === "streaming") return null;
  const steps = msg.agentSteps;
  if (!steps || steps.length === 0) return null;
  const lastStep = steps[steps.length - 1]!;
  if (!lastStep.toolCalls || lastStep.toolCalls.length === 0) return null;
  const finalContent = msg.content.trim();
  const lastStepContent = (lastStep.content ?? "").trim();
  if (finalContent && finalContent !== lastStepContent) return finalContent;
  return "（本轮工具执行已结束）";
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
