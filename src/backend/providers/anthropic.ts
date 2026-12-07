import { safeJsonParseObj } from "../../shared/path-utils";
import type {
  AgentToolName,
  ChatMessage,
  ConnectionConfig,
  ConnectionTestResult,
  TurnUsage,
} from "../../shared/protocol";
import { fetchWithTransientRetry } from "./fetch-retry";
import { readSseFrames } from "./sse-reader";
import {
  extractMultimodalPayload,
  formatDeepSeekAuthDiagnostic,
  readHttpErrorText,
  resolveModelSupportsVision,
  trimBaseUrl,
  VATRA_BASE_SYSTEM_PROMPT,
  type ProtocolAdapter,
  type ProviderDeltaEvent,
  type ProviderStreamOptions,
} from "./types";

type CacheControlMarker = { type: "ephemeral" };

type AnthropicContentBlock =
  | { type: "text"; text: string; cache_control?: CacheControlMarker }
  | { type: "image"; source: { type: "base64"; media_type: string; data: string }; cache_control?: CacheControlMarker }
  | { type: "tool_use"; id: string; name: string; input: Record<string, unknown>; cache_control?: CacheControlMarker }
  | { type: "tool_result"; tool_use_id: string; content: string; is_error?: boolean; cache_control?: CacheControlMarker };

interface AnthropicEvent {
  type?: string;
  index?: number;
  content_block?: {
    type?: string;
    id?: string;
    name?: string;
    input?: Record<string, unknown>;
  };
  message?: {
    usage?: {
      input_tokens?: number;
      output_tokens?: number;
      cache_read_input_tokens?: number;
      cache_creation_input_tokens?: number;
    };
  };
  delta?: {
    type?: string;
    text?: string;
    thinking?: string;
    partial_json?: string;
    stop_reason?: string | null;
  };
  usage?: {
    input_tokens?: number;
    output_tokens?: number;
    cache_read_input_tokens?: number;
    cache_creation_input_tokens?: number;
  };
}

function toAnthropicMessages(
  history: ChatMessage[],
  includeTools: boolean,
  supportsVision: boolean,
): Array<{ role: "user" | "assistant"; content: string | AnthropicContentBlock[] }> {
  const out: Array<{ role: "user" | "assistant"; content: AnthropicContentBlock[] }> = [];

  const pushBlocks = (role: "user" | "assistant", blocks: AnthropicContentBlock[]) => {
    if (blocks.length === 0) return;
    const last = out[out.length - 1];
    if (last && last.role === role) {
      last.content.push(...blocks);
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
          source: {
            type: "base64",
            media_type: img.mimeType,
            data: img.base64Data,
          },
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
        pushBlocks("assistant", assistantBlocks);

        const toolResultBlocks: AnthropicContentBlock[] = step.toolCalls.map((tc) => ({
          type: "tool_result",
          tool_use_id: tc.id,
          content: tc.output,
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

export const anthropicAdapter: ProtocolAdapter = {
  async *stream(options: ProviderStreamOptions): AsyncIterable<ProviderDeltaEvent> {
    const {
      connection,
      apiKey,
      modelId,
      reasoningEffort,
      messages,
      tools,
      toolChoice,
      extraSystemPrompt,
      signal,
    } = options;
    if (!apiKey) {
      throw new Error("请先在设置中填写 Anthropic (Claude) API Key。");
    }

    const systemText = extraSystemPrompt?.trim()
      ? `${VATRA_BASE_SYSTEM_PROMPT}\n\n${extraSystemPrompt.trim()}`
      : VATRA_BASE_SYSTEM_PROMPT;
    const hasTools = Boolean(tools && tools.length > 0);
    const supportsVision = resolveModelSupportsVision(connection, modelId);

    const anthMessages = toAnthropicMessages(messages, hasTools, supportsVision);
    if (anthMessages.length >= 2) {
      const prevIdx = anthMessages.length - 2;
      const prevMsg = anthMessages[prevIdx];
      if (prevMsg && Array.isArray(prevMsg.content) && prevMsg.content.length > 0) {
        const nextBlocks = [...prevMsg.content];
        const lastBlockIdx = nextBlocks.length - 1;
        nextBlocks[lastBlockIdx] = {
          ...nextBlocks[lastBlockIdx],
          cache_control: { type: "ephemeral" },
        };
        anthMessages[prevIdx] = {
          ...prevMsg,
          content: nextBlocks,
        };
      }
    }

    const body: Record<string, unknown> = {
      model: modelId,
      max_tokens: 16384,
      stream: true,
      system: [{ type: "text", text: systemText, cache_control: { type: "ephemeral" } }],
      messages: anthMessages,
      ...(hasTools && tools!.length > 0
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
      if (reasoningEffort === "off") {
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
    } else if (reasoningEffort !== "off") {
      const mapped = reasoningEffort === "minimal" ? "low" : reasoningEffort === "xhigh" ? "max" : reasoningEffort;
      body.thinking = { type: "adaptive" };
      body.output_config = { effort: mapped };
    }

    const res = await fetchWithTransientRetry(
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

    if (!res.ok) {
      const dsDiag = formatDeepSeekAuthDiagnostic(res.status, apiKey, connection.baseUrl, connection.presetId);
      throw new Error(dsDiag ?? (await readHttpErrorText(res)));
    }
    if (!res.body) {
      throw new Error("Anthropic 端点未返回流式响应体。");
    }

    let inputTokens = 0;
    let outputTokens = 0;
    let cacheReadTokens = 0;
    let cacheCreationTokens = 0;
    let lastFinishReason: string | null = null;
    const toolAcc = new Map<number, { id: string; name: string; partialJson: string; initialInput?: Record<string, unknown> }>();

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
        cacheCreationTokens = payload.message.usage.cache_creation_input_tokens ?? cacheCreationTokens;
        outputTokens = payload.message.usage.output_tokens ?? outputTokens;
      } else if (evType === "message_delta") {
        if (payload.delta?.stop_reason) {
          lastFinishReason =
            payload.delta.stop_reason === "max_tokens" ? "length" : payload.delta.stop_reason;
        }
        if (payload.usage) {
          inputTokens = payload.usage.input_tokens ?? inputTokens;
          cacheReadTokens = payload.usage.cache_read_input_tokens ?? cacheReadTokens;
          cacheCreationTokens = payload.usage.cache_creation_input_tokens ?? cacheCreationTokens;
          outputTokens = payload.usage.output_tokens ?? outputTokens;
        }
      } else if (evType === "content_block_start" && payload.content_block?.type === "tool_use") {
        const idx = payload.index ?? toolAcc.size;
        toolAcc.set(idx, {
          id: payload.content_block.id || `toolu_${idx}`,
          name: payload.content_block.name || "",
          partialJson: "",
          initialInput: payload.content_block.input,
        });
      } else if (evType === "content_block_delta" && payload.delta) {
        if (payload.delta.type === "thinking_delta" && payload.delta.thinking) {
          yield { type: "reasoning-delta", text: payload.delta.thinking };
        } else if (payload.delta.type === "text_delta" && payload.delta.text) {
          yield { type: "text-delta", text: payload.delta.text };
        } else if (payload.delta.type === "input_json_delta" && payload.delta.partial_json) {
          const idx = payload.index ?? 0;
          const cur = toolAcc.get(idx);
          if (cur) {
            cur.partialJson += payload.delta.partial_json;
          }
        }
      }
    }

    for (const [, call] of [...toolAcc.entries()].sort(([a], [b]) => a - b)) {
      if (!call.name) continue;
      const argsJson =
        call.partialJson.trim() ||
        (call.initialInput ? JSON.stringify(call.initialInput) : "{}");
      yield {
        type: "tool-call",
        id: call.id,
        name: call.name as AgentToolName,
        argsJson,
      };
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
      yield {
        type: "usage",
        usage: {
          inputTokens: 0,
          outputTokens: 0,
          reasoningTokens: 0,
          cacheReadTokens: 0,
          cacheHitRate: null,
          promptMs: null,
          tokensPerSecond: null,
        },
        finishReason: lastFinishReason,
      };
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
      return { ok: false, latencyMs, message: error instanceof Error ? error.message : "无法连接" };
    } finally {
      clearTimeout(timer);
    }
  },
};
