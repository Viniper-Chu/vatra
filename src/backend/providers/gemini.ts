import { randomUUID } from "node:crypto";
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
  describeInlineStreamError,
  extractMultimodalPayload,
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

type GeminiPart = (
  | { text: string }
  | { inlineData: { mimeType: string; data: string } }
  | { functionCall: { name: string; args: Record<string, unknown> } }
  | { functionResponse: { name: string; response: { content: string; isError?: boolean } } }
) & { thoughtSignature?: string };

interface GeminiChunk {
  candidates?: Array<{
    finishReason?: string | null;
    content?: {
      parts?: Array<{
        text?: string;
        thought?: boolean;
        thoughtSignature?: string;
        functionCall?: {
          name?: string;
          args?: Record<string, unknown>;
        };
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

function toGeminiContents(
  history: ChatMessage[],
  includeTools: boolean,
  supportsVision: boolean,
  modelId = "",
): Array<{ role: "user" | "model"; parts: GeminiPart[] }> {
  const out: Array<{ role: "user" | "model"; parts: GeminiPart[] }> = [];

  const pushParts = (role: "user" | "model", parts: GeminiPart[]) => {
    if (parts.length === 0) return;
    const last = out[out.length - 1];
    if (last && last.role === role) {
      last.parts.push(...parts);
    } else {
      out.push({ role, parts: [...parts] });
    }
  };

  for (const msg of history) {
    if (msg.role === "user") {
      const payload = extractMultimodalPayload(msg, supportsVision);
      const userParts: GeminiPart[] = [];
      for (const img of payload.images) {
        userParts.push({
          inlineData: {
            mimeType: img.mimeType,
            data: img.base64Data,
          },
        });
      }
      if (payload.text.trim()) {
        userParts.push({ text: payload.text.trim() });
      }
      if (userParts.length > 0) pushParts("user", userParts);
      continue;
    }

    if (includeTools && msg.agentSteps && msg.agentSteps.length > 0) {
      for (const step of msg.agentSteps) {
        const modelParts: GeminiPart[] = [];
        const sigs = usableReplay(step.replay, "gemini", modelId)?.signatures ?? {};
        if (step.content?.trim()) {
          modelParts.push({ text: step.content, ...(sigs[""] ? { thoughtSignature: sigs[""] } : {}) });
        }
        for (const tc of step.toolCalls) {
          modelParts.push({
            functionCall: {
              name: tc.name,
              args: safeJsonParseObj(tc.argsJson),
            },
            ...(sigs[tc.id] ? { thoughtSignature: sigs[tc.id] } : {}),
          });
        }
        pushParts("model", modelParts);

        const responseParts: GeminiPart[] = step.toolCalls.map((tc) => ({
          functionResponse: {
            name: tc.name,
            response: {
              content: tc.output,
              ...(tc.isError ? { isError: true } : {}),
            },
          },
        }));
        pushParts("user", responseParts);
      }
      continue;
    }

    const text = msg.content.trim();
    if (text) {
      pushParts("model", [{ text }]);
    }
  }

  return out;
}

export const geminiAdapter: ProtocolAdapter = {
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
      throw new Error("请先在设置中填写 Gemini API Key。");
    }

    const systemText = extraSystemPrompt?.trim()
      ? `${VATRA_BASE_SYSTEM_PROMPT}\n\n${extraSystemPrompt.trim()}`
      : VATRA_BASE_SYSTEM_PROMPT;
    const hasTools = Boolean(tools && tools.length > 0);
    const supportsVision = resolveModelSupportsVision(connection, modelId);

    const body: Record<string, unknown> = {
      systemInstruction: { parts: [{ text: systemText }] },
      contents: toGeminiContents(messages, hasTools, supportsVision, modelId),
      ...(hasTools
        ? {
            tools: [
              {
                functionDeclarations: tools!.map((t) => ({
                  name: t.name,
                  description: t.description,
                  parameters: t.inputSchema,
                })),
              },
            ],
            ...(toolChoice === "none" ? { toolConfig: { functionCallingConfig: { mode: "NONE" } } } : {}),
          }
        : {}),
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
    const res = await fetchWithTransientRetry(
      url,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-goog-api-key": apiKey,
        },
        body: JSON.stringify(body),
      },
      { signal, isLocal: false },
    );

    if (!res.ok) {
      throw new Error(await readHttpErrorText(res));
    }
    if (!res.body) {
      throw new Error("Gemini 端点未返回流式响应体。");
    }

    let lastMeta: GeminiChunk["usageMetadata"];
    let lastFinishReason: string | null = null;
    let producedAny = false;
    const callSalt = randomUUID().slice(0, 8);
    const emittedCalls: Array<{ id: string; name: AgentToolName; argsJson: string }> = [];
    const signatures: Record<string, string> = {};

    for await (const frame of readSseFrames(res.body, signal)) {
      const data = frame.data.trim();
      if (!data) continue;
      let payload: GeminiChunk;
      try {
        payload = JSON.parse(data) as GeminiChunk;
      } catch {
        continue;
      }
      const inlineErr = describeInlineStreamError(payload);
      if (inlineErr) {
        throw new ProviderStreamError(inlineErr.message, inlineErr.retryable && !producedAny);
      }
      if (payload.usageMetadata) lastMeta = payload.usageMetadata;
      for (const candidate of payload.candidates ?? []) {
        if (candidate.finishReason) {
          lastFinishReason =
            candidate.finishReason === "MAX_TOKENS" ? "length" : candidate.finishReason;
        }
        for (const part of candidate.content?.parts ?? []) {
          if (part.functionCall?.name) {
            const id = `gem_${callSalt}_${emittedCalls.length}`;
            if (part.thoughtSignature) signatures[id] = part.thoughtSignature;
            emittedCalls.push({
              id,
              name: part.functionCall.name as AgentToolName,
              argsJson: JSON.stringify(part.functionCall.args ?? {}),
            });
            producedAny = true;
            yield { type: "tool-call-start", id, name: part.functionCall.name as AgentToolName };
            continue;
          }
          if (part.thoughtSignature && !part.thought && signatures[""] === undefined) {
            signatures[""] = part.thoughtSignature;
          }
          if (!part.text) continue;
          producedAny = true;
          if (part.thought) {
            yield { type: "reasoning-delta", text: part.text };
          } else {
            yield { type: "text-delta", text: part.text };
          }
        }
      }
    }

    if (!producedAny && !lastFinishReason && !lastMeta) {
      throw new ProviderStreamError("Gemini 流意外中断（未收到任何内容）。", true);
    }

    if (Object.keys(signatures).length > 0) {
      yield { type: "replay-state", state: { protocol: "gemini", modelId, signatures } };
    }

    for (const call of emittedCalls) {
      yield {
        type: "tool-call",
        id: call.id,
        name: call.name,
        argsJson: call.argsJson,
      };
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
      return { ok: false, latencyMs, message: errorMessage(error, "无法连接") };
    } finally {
      clearTimeout(timer);
    }
  },
};
