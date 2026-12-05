import type { ChatMessage, ConnectionConfig, ConnectionTestResult, TurnUsage } from "../../shared/protocol";
import { readSseFrames } from "./sse-reader";
import {
  readHttpErrorText,
  trimBaseUrl,
  VATRE_BASE_SYSTEM_PROMPT,
  type ProtocolAdapter,
  type ProviderDeltaEvent,
  type ProviderStreamOptions,
} from "./types";

interface AnthropicEvent {
  type?: string;
  message?: {
    usage?: {
      input_tokens?: number;
      output_tokens?: number;
      cache_read_input_tokens?: number;
    };
  };
  delta?: {
    type?: string;
    text?: string;
    thinking?: string;
  };
  usage?: {
    input_tokens?: number;
    output_tokens?: number;
    cache_read_input_tokens?: number;
  };
}

function toAnthropicMessages(history: ChatMessage[]): Array<{ role: "user" | "assistant"; content: string }> {
  const out: Array<{ role: "user" | "assistant"; content: string }> = [];
  for (const msg of history) {
    const text = msg.content.trim();
    if (!text) continue;
    const role = msg.role;
    const last = out[out.length - 1];
    if (last && last.role === role) {
      last.content += `\n\n${text}`;
    } else {
      out.push({ role, content: text });
    }
  }
  return out;
}

export const anthropicAdapter: ProtocolAdapter = {
  async *stream(options: ProviderStreamOptions): AsyncIterable<ProviderDeltaEvent> {
    const { connection, apiKey, modelId, reasoningEffort, messages, signal } = options;
    if (!apiKey) {
      throw new Error("请先在设置中填写 Anthropic (Claude) API Key。");
    }

    const body: Record<string, unknown> = {
      model: modelId,
      max_tokens: 8192,
      stream: true,
      system: [{ type: "text", text: VATRE_BASE_SYSTEM_PROMPT }],
      messages: toAnthropicMessages(messages),
    };

    if (reasoningEffort !== "off") {
      const mapped = reasoningEffort === "minimal" ? "low" : reasoningEffort === "xhigh" ? "max" : reasoningEffort;
      body.thinking = { type: "adaptive" };
      body.output_config = { effort: mapped };
    }

    const res = await fetch(`${trimBaseUrl(connection.baseUrl)}/messages`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-api-key": apiKey,
        "anthropic-version": "2023-06-01",
      },
      body: JSON.stringify(body),
      signal,
    });

    if (!res.ok) {
      throw new Error(await readHttpErrorText(res));
    }
    if (!res.body) {
      throw new Error("Anthropic 端点未返回流式响应体。");
    }

    let inputTokens = 0;
    let outputTokens = 0;
    let cacheReadTokens = 0;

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
      if (evType === "message_start" && payload.message?.usage) {
        inputTokens = payload.message.usage.input_tokens ?? inputTokens;
        cacheReadTokens = payload.message.usage.cache_read_input_tokens ?? cacheReadTokens;
        outputTokens = payload.message.usage.output_tokens ?? outputTokens;
      } else if (evType === "message_delta" && payload.usage) {
        inputTokens = payload.usage.input_tokens ?? inputTokens;
        cacheReadTokens = payload.usage.cache_read_input_tokens ?? cacheReadTokens;
        outputTokens = payload.usage.output_tokens ?? outputTokens;
      } else if (evType === "content_block_delta" && payload.delta) {
        if (payload.delta.type === "thinking_delta" && payload.delta.thinking) {
          yield { type: "reasoning-delta", text: payload.delta.thinking };
        } else if (payload.delta.type === "text_delta" && payload.delta.text) {
          yield { type: "text-delta", text: payload.delta.text };
        }
      }
    }

    const totalInput = inputTokens + cacheReadTokens;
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
      yield { type: "usage", usage: turnUsage };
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
        return { ok: false, latencyMs, message: "API Key 无效或无访问权限。" };
      }
      return { ok: false, latencyMs, message: await readHttpErrorText(res) };
    } catch (error) {
      const latencyMs = Date.now() - start;
      return { ok: false, latencyMs, message: error instanceof Error ? error.message : "无法连接" };
    } finally {
      clearTimeout(timer);
    }
  },
};
