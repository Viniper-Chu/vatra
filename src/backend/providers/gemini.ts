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

interface GeminiChunk {
  candidates?: Array<{
    content?: {
      parts?: Array<{
        text?: string;
        thought?: boolean;
      }>;
    };
  }>;
  usageMetadata?: {
    promptTokenCount?: number;
    candidatesTokenCount?: number;
    thoughtsTokenCount?: number;
    cachedContentTokenCount?: number;
  };
}

function toGeminiContents(history: ChatMessage[]): Array<{ role: "user" | "model"; parts: Array<{ text: string }> }> {
  const out: Array<{ role: "user" | "model"; parts: Array<{ text: string }> }> = [];
  for (const msg of history) {
    const text = msg.content.trim();
    if (!text) continue;
    const role = msg.role === "assistant" ? "model" : "user";
    const last = out[out.length - 1];
    if (last && last.role === role) {
      last.parts[0].text += `\n\n${text}`;
    } else {
      out.push({ role, parts: [{ text }] });
    }
  }
  return out;
}

export const geminiAdapter: ProtocolAdapter = {
  async *stream(options: ProviderStreamOptions): AsyncIterable<ProviderDeltaEvent> {
    const { connection, apiKey, modelId, reasoningEffort, messages, signal } = options;
    if (!apiKey) {
      throw new Error("请先在设置中填写 Gemini API Key。");
    }

    const body: Record<string, unknown> = {
      systemInstruction: { parts: [{ text: VATRE_BASE_SYSTEM_PROMPT }] },
      contents: toGeminiContents(messages),
    };

    if (reasoningEffort !== "off") {
      const budgetMap: Record<string, number> = {
        minimal: 1024,
        low: 2048,
        medium: 6144,
        high: 16384,
        xhigh: 24576,
        max: 24576,
      };
      body.generationConfig = {
        thinkingConfig: {
          includeThoughts: true,
          thinkingBudget: budgetMap[reasoningEffort] ?? 8192,
        },
      };
    }

    const url = `${trimBaseUrl(connection.baseUrl)}/models/${encodeURIComponent(modelId)}:streamGenerateContent?alt=sse`;
    const res = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-goog-api-key": apiKey,
      },
      body: JSON.stringify(body),
      signal,
    });

    if (!res.ok) {
      throw new Error(await readHttpErrorText(res));
    }
    if (!res.body) {
      throw new Error("Gemini 端点未返回流式响应体。");
    }

    let lastMeta: GeminiChunk["usageMetadata"];

    for await (const frame of readSseFrames(res.body, signal)) {
      const data = frame.data.trim();
      if (!data) continue;
      let payload: GeminiChunk;
      try {
        payload = JSON.parse(data) as GeminiChunk;
      } catch {
        continue;
      }
      if (payload.usageMetadata) lastMeta = payload.usageMetadata;
      for (const candidate of payload.candidates ?? []) {
        for (const part of candidate.content?.parts ?? []) {
          if (!part.text) continue;
          if (part.thought) {
            yield { type: "reasoning-delta", text: part.text };
          } else {
            yield { type: "text-delta", text: part.text };
          }
        }
      }
    }

    if (lastMeta) {
      const inputTokens = lastMeta.promptTokenCount ?? 0;
      const cacheReadTokens = lastMeta.cachedContentTokenCount ?? 0;
      const turnUsage: TurnUsage = {
        inputTokens,
        outputTokens: lastMeta.candidatesTokenCount ?? 0,
        reasoningTokens: lastMeta.thoughtsTokenCount ?? 0,
        cacheReadTokens,
        cacheHitRate: inputTokens > 0 ? cacheReadTokens / inputTokens : null,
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
        headers: { "x-goog-api-key": apiKey },
        signal: controller.signal,
      });
      const latencyMs = Date.now() - start;
      if (res.ok) {
        return { ok: true, latencyMs, message: "Gemini 连接测试通过" };
      }
      if (res.status === 401 || res.status === 403 || res.status === 400) {
        return { ok: false, latencyMs, message: await readHttpErrorText(res) };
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
