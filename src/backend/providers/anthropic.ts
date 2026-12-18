import { safeJsonParseObj } from "../../shared/path-utils";
import type {
  AgentToolName,
  ChatMessage,
  ConnectionConfig,
  ConnectionTestResult,
  ProviderReplayBlock,
  TurnUsage,
} from "../../shared/protocol";
import { fetchWithTransientRetry } from "./fetch-retry";
import { readSseFrames } from "./sse-reader";
import {
  describeInlineStreamError,
  EMPTY_TURN_USAGE,
  extractMultimodalPayload,
  formatDeepSeekAuthDiagnostic,
  ProviderStreamError,
  readHttpErrorText,
  resolveModelSupportsVision,
  trimBaseUrl,
  usableReplay,
  VATRA_BASE_SYSTEM_PROMPT,
  type ProtocolAdapter,
  type ProviderDeltaEvent,
  type ProviderStreamOptions,
} from "./types";
import { errorMessage } from "../../shared/errors";

type CacheControlMarker = { type: "ephemeral" };

type AnthropicContentBlock =
  | { type: "text"; text: string; cache_control?: CacheControlMarker }
  | { type: "image"; source: { type: "base64"; media_type: string; data: string }; cache_control?: CacheControlMarker }
  | { type: "tool_use"; id: string; name: string; input: Record<string, unknown>; cache_control?: CacheControlMarker }
  | { type: "tool_result"; tool_use_id: string; content: string; is_error?: boolean; cache_control?: CacheControlMarker }
  | ProviderReplayBlock;

type AnthropicMessage = { role: "user" | "assistant"; content: AnthropicContentBlock[] };

interface AnthropicUsage {
  input_tokens?: number;
  output_tokens?: number;
  cache_read_input_tokens?: number;
  cache_creation_input_tokens?: number;
}

interface AnthropicEvent {
  type?: string;
  index?: number;
  content_block?: {
    type?: string;
    id?: string;
    name?: string;
    input?: Record<string, unknown>;
    thinking?: string;
    signature?: string;
    data?: string;
  };
  message?: { usage?: AnthropicUsage };
  delta?: {
    type?: string;
    text?: string;
    thinking?: string;
    signature?: string;
    partial_json?: string;
    stop_reason?: string | null;
  };
  usage?: AnthropicUsage;
  error?: { type?: string; message?: string };
}

const isThinkingBlock = (b: AnthropicContentBlock): b is ProviderReplayBlock =>
  b.type === "thinking" || b.type === "redacted_thinking";

export function toAnthropicMessages(
  history: ChatMessage[],
  includeTools: boolean,
  supportsVision: boolean,
  modelId = "",
): AnthropicMessage[] {
  const out: AnthropicMessage[] = [];

  const pushBlocks = (role: "user" | "assistant", blocks: AnthropicContentBlock[]) => {
    if (blocks.length === 0) return;
    const last = out[out.length - 1];
    if (last && last.role === role) {
      // 思考块必须位于 assistant 消息开头，合并时把它们提到最前
      const thinking = blocks.filter(isThinkingBlock);
      const rest = blocks.filter((b) => !isThinkingBlock(b));
      last.content.unshift(...thinking);
      last.content.push(...rest);
    } else {
      out.push({ role, content: [...blocks] });
    }
  };

  for (const msg of history) {
    if (msg.role === "user") {
      const payload = extractMultimodalPayload(msg, supportsVision);
      const userBlocks: AnthropicContentBlock[] = [];
      for (const img of payload.images) {
        userBlocks.push({
          type: "image",
          source: { type: "base64", media_type: img.mimeType, data: img.base64Data },
        });
      }
      if (payload.text.trim()) {
        userBlocks.push({ type: "text", text: payload.text.trim() });
      }
      if (userBlocks.length > 0) pushBlocks("user", userBlocks);
      continue;
    }

    if (includeTools && msg.agentSteps && msg.agentSteps.length > 0) {
      for (const step of msg.agentSteps) {
        const assistantBlocks: AnthropicContentBlock[] = [];
        const replay = usableReplay(step.replay, "anthropic", modelId);
        if (replay?.thinkingBlocks?.length && step.toolCalls.length > 0) {
          assistantBlocks.push(...replay.thinkingBlocks);
        }
        if (step.content?.trim()) {
          assistantBlocks.push({ type: "text", text: step.content });
        }
        for (const tc of step.toolCalls) {
          assistantBlocks.push({
            type: "tool_use",
            id: tc.id,
            name: tc.name,
            input: safeJsonParseObj(tc.argsJson),
          });
        }
        if (!assistantBlocks.some((b) => !isThinkingBlock(b))) continue;
        pushBlocks("assistant", assistantBlocks);

        const toolResultBlocks: AnthropicContentBlock[] = step.toolCalls.map((tc) => ({
          type: "tool_result",
          tool_use_id: tc.id,
          content: tc.output?.length ? tc.output : "（无输出）",
          ...(tc.isError ? { is_error: true } : {}),
        }));
        pushBlocks("user", toolResultBlocks);
      }
      continue;
    }

    const text = msg.content.trim();
    if (text) {
      pushBlocks("assistant", [{ type: "text", text }]);
    }
  }

  return out;
}

/**
 * 滚动缓存断点：system + tools 各 1 个，再给最后两条消息各 1 个（上限 4 个）。
 * Agent 工具循环中每一步只新增尾部内容，前缀可整段命中缓存。
 */
function applyRollingCacheBreakpoints(messages: AnthropicMessage[]): AnthropicMessage[] {
  const marked = messages.map((m) => ({ ...m, content: [...m.content] }));
  let placed = 0;
  for (let i = marked.length - 1; i >= 0 && placed < 2; i--) {
    const blocks = marked[i]!.content;
    for (let j = blocks.length - 1; j >= 0; j--) {
      const b = blocks[j]!;
      if (isThinkingBlock(b)) continue;
      blocks[j] = { ...b, cache_control: { type: "ephemeral" } };
      placed += 1;
      break;
    }
  }
  return marked;
}

const THINKING_BUDGET: Record<string, number> = {
  minimal: 1024,
  low: 2048,
  medium: 8000,
  high: 16000,
  xhigh: 24000,
  max: 32000,
};

type ThinkingMode = "adaptive" | "budget" | "off";

function buildRequestBody(
  options: ProviderStreamOptions,
  thinkingMode: ThinkingMode,
  maxTokensOverride?: number,
): Record<string, unknown> {
  const { connection, modelId, reasoningEffort, messages, tools, toolChoice, extraSystemPrompt } = options;
  const systemText = extraSystemPrompt?.trim()
    ? `${VATRA_BASE_SYSTEM_PROMPT}\n\n${extraSystemPrompt.trim()}`
    : VATRA_BASE_SYSTEM_PROMPT;
  const hasTools = Boolean(tools && tools.length > 0);
  const supportsVision = resolveModelSupportsVision(connection, modelId);
  const meta = connection.models.find((m) => m.id === modelId);
  const thinkingOn = reasoningEffort !== "off" && thinkingMode !== "off";
  const baseMax = maxTokensOverride ?? meta?.maxOutputTokens ?? (thinkingOn ? 32000 : 16384);

  const body: Record<string, unknown> = {
    model: modelId,
    max_tokens: baseMax,
    stream: true,
    system: [{ type: "text", text: systemText, cache_control: { type: "ephemeral" } }],
    messages: applyRollingCacheBreakpoints(toAnthropicMessages(messages, hasTools, supportsVision, modelId)),
    ...(hasTools
      ? {
          tools: tools!.map((t, idx) => ({
            name: t.name,
            description: t.description,
            input_schema: t.inputSchema,
            ...(idx === tools!.length - 1 ? { cache_control: { type: "ephemeral" } } : {}),
          })),
          ...(toolChoice === "none" ? { tool_choice: { type: "none" } } : {}),
        }
      : {}),
  };

  const isDeepSeekAnthropic = connection.baseUrl.includes("api.deepseek.com");
  if (isDeepSeekAnthropic) {
    if (!thinkingOn) {
      body.thinking = { type: "disabled" };
    } else {
      const mapped =
        reasoningEffort === "minimal"
          ? "low"
          : reasoningEffort === "medium" || reasoningEffort === "xhigh"
            ? "high"
            : reasoningEffort;
      body.thinking = { type: "enabled" };
      body.output_config = { effort: mapped };
    }
    return body;
  }

  if (!thinkingOn) return body;
  if (thinkingMode === "adaptive") {
    const mapped = reasoningEffort === "minimal" ? "low" : reasoningEffort === "xhigh" ? "max" : reasoningEffort;
    body.thinking = { type: "adaptive" };
    body.output_config = { effort: mapped };
  } else {
    const budget = THINKING_BUDGET[reasoningEffort] ?? 8000;
    body.thinking = { type: "enabled", budget_tokens: budget };
    body.max_tokens = Math.max(baseMax, budget + 4096);
  }
  return body;
}

/** 400 回退链：adaptive → 固定预算 → 关闭思考；仅针对与思考/输出上限相关的参数错误。 */
const PARAM_FALLBACK_RE = /thinking|adaptive|output_config|effort|budget_tokens|max_tokens|signature/iu;

export const anthropicAdapter: ProtocolAdapter = {
  async *stream(options: ProviderStreamOptions): AsyncIterable<ProviderDeltaEvent> {
    const { connection, apiKey, modelId, reasoningEffort, signal } = options;
    if (!apiKey) {
      throw new Error("请先在设置中填写 Anthropic (Claude) API Key。");
    }

    const isDeepSeekAnthropic = connection.baseUrl.includes("api.deepseek.com");
    const attempts: Array<{ mode: ThinkingMode; maxTokens?: number }> =
      reasoningEffort === "off" || isDeepSeekAnthropic
        ? [{ mode: "off" }, { mode: "off", maxTokens: 8192 }]
        : [{ mode: "adaptive" }, { mode: "budget" }, { mode: "off" }, { mode: "off", maxTokens: 8192 }];

    let res: Response | undefined;
    let lastErrText = "";
    for (const attempt of attempts) {
      const body = buildRequestBody(options, attempt.mode, attempt.maxTokens);
      res = await fetchWithTransientRetry(
        `${trimBaseUrl(connection.baseUrl)}/messages`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-api-key": apiKey,
            "anthropic-version": "2023-06-01",
          },
          body: JSON.stringify(body),
        },
        { signal, isLocal: false },
      );
      if (res.ok) break;
      if (res.status !== 400) {
        const dsDiag = formatDeepSeekAuthDiagnostic(res.status, apiKey, connection.baseUrl, connection.presetId);
        throw new Error(dsDiag ?? (await readHttpErrorText(res)));
      }
      lastErrText = await readHttpErrorText(res);
      if (!PARAM_FALLBACK_RE.test(lastErrText)) throw new Error(lastErrText);
    }
    if (!res || !res.ok) {
      throw new Error(lastErrText || "Anthropic 请求失败。");
    }
    if (!res.body) {
      throw new Error("Anthropic 端点未返回流式响应体。");
    }

    let inputTokens = 0;
    let outputTokens = 0;
    let cacheReadTokens = 0;
    let cacheCreationTokens = 0;
    let lastFinishReason: string | null = null;
    let sawMessageStop = false;
    let producedAny = false;
    const toolAcc = new Map<number, { id: string; name: string; partialJson: string; initialInput?: Record<string, unknown> }>();
    const thinkingAcc = new Map<number, ProviderReplayBlock>();

    const absorbUsage = (u?: AnthropicUsage) => {
      if (!u) return;
      inputTokens = u.input_tokens ?? inputTokens;
      cacheReadTokens = u.cache_read_input_tokens ?? cacheReadTokens;
      cacheCreationTokens = u.cache_creation_input_tokens ?? cacheCreationTokens;
      outputTokens = u.output_tokens ?? outputTokens;
    };

    for await (const frame of readSseFrames(res.body, signal)) {
      const data = frame.data.trim();
      if (!data) continue;
      let payload: AnthropicEvent;
      try {
        payload = JSON.parse(data) as AnthropicEvent;
      } catch {
        continue;
      }
      const evType = payload.type ?? frame.event;
      if (evType === "error" || frame.event === "error") {
        const described = describeInlineStreamError(payload) ?? { message: "Anthropic 流式返回错误。", retryable: true };
        throw new ProviderStreamError(described.message, described.retryable && !producedAny);
      }
      if (evType === "message_start") {
        absorbUsage(payload.message?.usage);
      } else if (evType === "message_delta") {
        if (payload.delta?.stop_reason) {
          lastFinishReason = payload.delta.stop_reason === "max_tokens" ? "length" : payload.delta.stop_reason;
        }
        absorbUsage(payload.usage);
      } else if (evType === "message_stop") {
        sawMessageStop = true;
      } else if (evType === "content_block_start" && payload.content_block) {
        const idx = payload.index ?? toolAcc.size + thinkingAcc.size;
        const cb = payload.content_block;
        if (cb.type === "tool_use") {
          const id = cb.id || `toolu_${idx}`;
          toolAcc.set(idx, { id, name: cb.name || "", partialJson: "", initialInput: cb.input });
          if (cb.name) {
            producedAny = true;
            yield { type: "tool-call-start", id, name: cb.name as AgentToolName };
          }
        } else if (cb.type === "thinking") {
          thinkingAcc.set(idx, { type: "thinking", thinking: cb.thinking ?? "", signature: cb.signature ?? "" });
        } else if (cb.type === "redacted_thinking" && cb.data) {
          thinkingAcc.set(idx, { type: "redacted_thinking", data: cb.data });
        }
      } else if (evType === "content_block_delta" && payload.delta) {
        const idx = payload.index ?? 0;
        const d = payload.delta;
        if (d.type === "thinking_delta" && d.thinking) {
          producedAny = true;
          const blk = thinkingAcc.get(idx);
          if (blk?.type === "thinking") blk.thinking += d.thinking;
          else thinkingAcc.set(idx, { type: "thinking", thinking: d.thinking, signature: "" });
          yield { type: "reasoning-delta", text: d.thinking };
        } else if (d.type === "signature_delta" && d.signature) {
          const blk = thinkingAcc.get(idx);
          if (blk?.type === "thinking") blk.signature += d.signature;
        } else if (d.type === "text_delta" && d.text) {
          producedAny = true;
          yield { type: "text-delta", text: d.text };
        } else if (d.type === "input_json_delta" && d.partial_json) {
          const cur = toolAcc.get(idx);
          if (cur) cur.partialJson += d.partial_json;
        }
      }
    }

    if (!sawMessageStop && !producedAny && !lastFinishReason) {
      throw new ProviderStreamError("Anthropic 流意外中断（未收到任何内容）。", true);
    }

    const thinkingBlocks = [...thinkingAcc.entries()]
      .sort(([a], [b]) => a - b)
      .map(([, b]) => b)
      .filter((b) => (b.type === "thinking" ? Boolean(b.signature) : Boolean(b.data)));
    if (thinkingBlocks.length > 0) {
      yield { type: "replay-state", state: { protocol: "anthropic", modelId, thinkingBlocks } };
    }

    for (const [, call] of [...toolAcc.entries()].sort(([a], [b]) => a - b)) {
      if (!call.name) continue;
      const argsJson = call.partialJson.trim() || (call.initialInput ? JSON.stringify(call.initialInput) : "{}");
      yield { type: "tool-call", id: call.id, name: call.name as AgentToolName, argsJson };
    }

    const totalInput = inputTokens + cacheReadTokens + cacheCreationTokens;
    if (totalInput > 0 || outputTokens > 0) {
      const turnUsage: TurnUsage = {
        inputTokens: totalInput,
        outputTokens,
        reasoningTokens: 0,
        cacheReadTokens,
        cacheHitRate: totalInput > 0 ? cacheReadTokens / totalInput : null,
        promptMs: null,
        tokensPerSecond: null,
      };
      yield { type: "usage", usage: turnUsage, finishReason: lastFinishReason };
    } else if (lastFinishReason) {
      yield { type: "usage", usage: { ...EMPTY_TURN_USAGE }, finishReason: lastFinishReason };
    }
  },

  async testConnection(connection: ConnectionConfig, apiKey?: string): Promise<ConnectionTestResult> {
    if (!apiKey) {
      return { ok: false, latencyMs: 0, message: "尚未填写 API Key。" };
    }
    const start = Date.now();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5000);
    try {
      const res = await fetch(`${trimBaseUrl(connection.baseUrl)}/models`, {
        method: "GET",
        headers: {
          "x-api-key": apiKey,
          "anthropic-version": "2023-06-01",
        },
        signal: controller.signal,
      });
      const latencyMs = Date.now() - start;
      if (res.ok) {
        return { ok: true, latencyMs, message: "Anthropic 连接测试通过" };
      }
      if (res.status === 401 || res.status === 403) {
        const dsDiag = formatDeepSeekAuthDiagnostic(res.status, apiKey, connection.baseUrl, connection.presetId);
        return { ok: false, latencyMs, message: dsDiag ?? "API Key 无效或无访问权限。" };
      }
      return { ok: false, latencyMs, message: await readHttpErrorText(res) };
    } catch (error) {
      const latencyMs = Date.now() - start;
      return { ok: false, latencyMs, message: errorMessage(error, "无法连接") };
    } finally {
      clearTimeout(timer);
    }
  },
};
