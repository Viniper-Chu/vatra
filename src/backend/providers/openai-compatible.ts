import type { ReasoningEffort } from "../../shared/model-presets";
import type {
  AgentToolName,
  ChatMessage,
  ConnectionConfig,
  ConnectionTestResult,
  TurnUsage,
} from "../../shared/protocol";
import { resolveLocalPolicy, type ResolvedLocalPolicy } from "../local-qwen-probe";
import { isLoopbackUrl } from "../net-policy";
import { fetchWithTransientRetry } from "./fetch-retry";
import { readSseFrames } from "./sse-reader";
import {
  describeInlineStreamError,
  EMPTY_TURN_USAGE,
  extractMultimodalPayload,
  ProviderStreamError,
  formatDeepSeekAuthDiagnostic,
  readHttpErrorText,
  resolveModelSupportsVision,
  trimBaseUrl,
  VATRA_BASE_SYSTEM_PROMPT,
  type ProtocolAdapter,
  type ProviderDeltaEvent,
  type ProviderStreamOptions,
} from "./types";

interface OpenAIChunk {
  choices?: Array<{
    delta?: {
      content?: string | null;
      reasoning?: string | null;
      reasoning_content?: string | null;
      tool_calls?: Array<{
        index?: number;
        id?: string;
        type?: string;
        function?: {
          name?: string;
          arguments?: string;
        };
      }>;
    };
    finish_reason?: string | null;
  }>;
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    prompt_cache_hit_tokens?: number;
    prompt_tokens_details?: { cached_tokens?: number };
    completion_tokens_details?: { reasoning_tokens?: number };
  };
  timings?: {
    prompt_n?: number;
    cache_n?: number;
    prompt_ms?: number;
    predicted_n?: number;
    predicted_ms?: number;
    predicted_per_second?: number;
  };
}

function buildSystemPrompt(localPolicy?: ResolvedLocalPolicy, extraSystemPrompt?: string): string {
  const parts = [VATRA_BASE_SYSTEM_PROMPT];
  const mathExtra = localPolicy?.mathOutputGuidance?.trim();
  if (mathExtra) parts.push(mathExtra);
  if (extraSystemPrompt?.trim()) parts.push(extraSystemPrompt.trim());
  return parts.join("\n\n");
}

function buildOpenAIMessages(
  history: ChatMessage[],
  systemPrompt: string,
  preserveReasoning: boolean,
  isDeepSeek: boolean,
  includeTools: boolean,
  supportsVision: boolean,
  includeEmptyToolReasoning: boolean,
): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = [{ role: "system", content: systemPrompt }];
  for (const msg of history) {
    if (msg.role === "user") {
      const payload = extractMultimodalPayload(msg, supportsVision);
      if (payload.images.length > 0) {
        out.push({
          role: "user",
          content: [
            { type: "text", text: payload.text || "请结合所附图片作答。" },
            ...payload.images.map((img) => ({
              type: "image_url",
              image_url: { url: img.dataUrl },
            })),
          ],
        });
      } else {
        out.push({ role: "user", content: payload.text });
      }
      continue;
    }

    if (includeTools && msg.agentSteps && msg.agentSteps.length > 0) {
      for (const step of msg.agentSteps) {
        const stepContent = step.content ?? "";
        const stepReasoning = step.reasoning?.trim();
        const shouldAttachReasoning =
          preserveReasoning &&
          (Boolean(stepReasoning) || (includeEmptyToolReasoning && step.toolCalls.length > 0));
        out.push({
          role: "assistant",
          content: stepContent,
          ...(shouldAttachReasoning ? { reasoning_content: stepReasoning ?? "" } : {}),
          ...(step.toolCalls.length > 0
            ? {
                tool_calls: step.toolCalls.map((tc) => ({
                  id: tc.id,
                  type: "function",
                  function: {
                    name: tc.name,
                    arguments: tc.argsJson || "{}",
                  },
                })),
              }
            : {}),
        });
        for (const tc of step.toolCalls) {
          out.push({
            role: "tool",
            tool_call_id: tc.id,
            ...(isDeepSeek ? {} : { name: tc.name }),
            content: tc.output,
          });
        }
      }
      continue;
    }

    const content = msg.content ?? "";
    const reasoning = msg.reasoningRaw?.trim();
    if (!content && !reasoning) continue;
    out.push({
      role: "assistant",
      content,
      ...(preserveReasoning && reasoning ? { reasoning_content: reasoning } : {}),
    });
  }
  return out;
}

function applyReasoningParams(
  body: Record<string, unknown>,
  connection: ConnectionConfig,
  modelId: string,
  effort: ReasoningEffort,
  localPolicy?: ResolvedLocalPolicy,
): void {
  const isLocal = connection.isLocal || isLoopbackUrl(connection.baseUrl);
  if (isLocal && localPolicy) {
    const validEffort = localPolicy.supportedEfforts.includes(effort) ? effort : localPolicy.defaultEffort;
    const wireEffort = validEffort === "off" ? "none" : validEffort;
    body.reasoning_effort = wireEffort;
    if (localPolicy.effortWireInTemplate) {
      body.chat_template_kwargs = {
        ...(localPolicy.templateKwargs ?? {}),
        reasoning_effort: wireEffort,
        preserve_thinking: localPolicy.preserveReasoningHistory,
      };
    }
    if (validEffort === "off") {
      Object.assign(body, localPolicy.nonThinkingSampling ?? { temperature: 0.6, top_p: 0.8, top_k: 20 });
    } else if (localPolicy.thinkingSampling) {
      Object.assign(body, localPolicy.thinkingSampling);
    }
    return;
  }

  const isDeepSeek = connection.presetId === "deepseek" || connection.baseUrl.includes("api.deepseek.com");
  if (isDeepSeek) {
    if (effort === "off") {
      if (modelId.includes("v4") || modelId.includes("flash")) {
        body.thinking = { type: "disabled" };
      }
      return;
    }
    body.thinking = { type: "enabled" };
    if (modelId.includes("v4") || modelId.includes("flash")) {
      const mapped = effort === "minimal" ? "low" : effort === "medium" || effort === "xhigh" ? "high" : effort;
      body.reasoning_effort = mapped;
    }
    return;
  }

  const modelMeta = connection.models.find((m) => m.id === modelId);
  if (modelMeta && !modelMeta.supportedEfforts.includes(effort)) {
    return;
  }
  if (effort !== "off") {
    body.reasoning_effort = effort;
  }
}

function toTurnUsage(usage?: OpenAIChunk["usage"], timings?: OpenAIChunk["timings"]): TurnUsage | undefined {
  if (!usage && !timings) return undefined;
  const cacheN = typeof timings?.cache_n === "number" && timings.cache_n >= 0 ? Math.trunc(timings.cache_n) : undefined;
  const promptN = typeof timings?.prompt_n === "number" && timings.prompt_n >= 0 ? Math.trunc(timings.prompt_n) : undefined;
  const rawInput = typeof usage?.prompt_tokens === "number" ? usage.prompt_tokens : 0;
  const inputTokens = rawInput > 0 ? rawInput : (cacheN ?? 0) + (promptN ?? 0);
  const cacheReadTokens =
    usage?.prompt_cache_hit_tokens ??
    usage?.prompt_tokens_details?.cached_tokens ??
    cacheN ??
    0;
  const outputTokens =
    typeof usage?.completion_tokens === "number" && usage.completion_tokens > 0
      ? usage.completion_tokens
      : typeof timings?.predicted_n === "number"
        ? Math.max(0, Math.trunc(timings.predicted_n))
        : 0;
  const reasoningTokens = usage?.completion_tokens_details?.reasoning_tokens ?? 0;
  const promptMs = typeof timings?.prompt_ms === "number" && Number.isFinite(timings.prompt_ms) ? Math.round(timings.prompt_ms) : null;
  const predictedMs = typeof timings?.predicted_ms === "number" && timings.predicted_ms > 0 ? timings.predicted_ms : null;
  const rawTps =
    typeof timings?.predicted_per_second === "number" &&
    Number.isFinite(timings.predicted_per_second) &&
    timings.predicted_per_second > 0
      ? timings.predicted_per_second
      : predictedMs !== null && outputTokens > 0
        ? outputTokens / (predictedMs / 1000)
        : null;
  const tokensPerSecond = rawTps !== null ? Math.round(rawTps * 10) / 10 : null;
  const cacheHitRate = inputTokens > 0 ? Math.min(1, Math.max(0, cacheReadTokens / inputTokens)) : null;

  return {
    inputTokens,
    outputTokens,
    reasoningTokens,
    cacheReadTokens,
    cacheHitRate,
    promptMs,
    tokensPerSecond,
  };
}

export const openAICompatibleAdapter: ProtocolAdapter = {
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
      localPolicy,
      signal,
    } = options;
    const isLocal = connection.isLocal || isLoopbackUrl(connection.baseUrl);
    const isDeepSeek = connection.presetId === "deepseek" || connection.baseUrl.includes("api.deepseek.com");
    const hasTools = Boolean(tools && tools.length > 0);
    const preserveReasoning = isLocal ? (localPolicy?.preserveReasoningHistory ?? true) : isDeepSeek ? hasTools : false;
    const includeEmptyToolReasoning = isDeepSeek && hasTools && reasoningEffort !== "off";
    const systemPrompt = buildSystemPrompt(localPolicy, extraSystemPrompt);
    const selectedModel = connection.models.find((m) => m.id === modelId);
    const supportsVision = resolveModelSupportsVision(connection, modelId, localPolicy);
    const effectiveMaxTokens =
      localPolicy?.outputLimit ??
      (selectedModel?.maxOutputTokens
        ? isLocal
          ? selectedModel.maxOutputTokens
          : Math.min(selectedModel.maxOutputTokens, 32768)
        : undefined);

    const body: Record<string, unknown> = {
      model: modelId,
      messages: buildOpenAIMessages(
        messages,
        systemPrompt,
        preserveReasoning,
        isDeepSeek,
        hasTools,
        supportsVision,
        includeEmptyToolReasoning,
      ),
      stream: true,
      stream_options: { include_usage: true },
      ...(isLocal ? { cache_prompt: true } : {}),
      ...(hasTools
        ? {
            tools: tools!.map((t) => ({
              type: "function",
              function: {
                name: t.name,
                description: t.description,
                parameters: t.inputSchema,
              },
            })),
            ...(toolChoice ? { tool_choice: toolChoice } : {}),
            ...(isLocal && localPolicy ? { parallel_tool_calls: localPolicy.parallelToolCalls } : {}),
          }
        : {}),
      ...(effectiveMaxTokens ? { max_tokens: effectiveMaxTokens } : {}),
    };

    applyReasoningParams(body, connection, modelId, reasoningEffort, localPolicy);

    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (apiKey && (connection.requiresApiKey || !isLocal)) {
      headers.Authorization = `Bearer ${apiKey}`;
    } else if (isLocal) {
      headers.Authorization = `Bearer ${localPolicy?.authPlaceholder ?? "local-qwen-only"}`;
    }

    const url = `${trimBaseUrl(connection.baseUrl)}/chat/completions`;
    let res: Response;
    try {
      res = await fetchWithTransientRetry(
        url,
        {
          method: "POST",
          headers,
          body: JSON.stringify(body),
        },
        { signal, isLocal: isLocal && !isDeepSeek },
      );
    } catch (error) {
      if (isLocal && !connection.requiresApiKey) {
        const raw = error instanceof Error ? error.message : String(error);
        const causeCode = (error as { cause?: { code?: string } } | undefined)?.cause?.code;
        if (causeCode === "ECONNREFUSED" || /ECONNREFUSED|fetch failed/iu.test(raw)) {
          let host = trimBaseUrl(connection.baseUrl);
          try {
            host = new URL(connection.baseUrl).host || host;
          } catch {
            // fallback
          }
          throw new Error(
            `本地模型当前未启动（${host} 离线）。请在外部「本地模型」控制窗口手动启动模型后再发送，Vatra 不会自动拉起模型。`,
          );
        }
      }
      throw error;
    }

    if (!res.ok) {
      const errText = await readHttpErrorText(res);
      if (res.status === 400 && (!isLocal || isDeepSeek)) {
        const fallbackBody: Record<string, unknown> = { ...body };
        let retryNeeded = false;
        if (/thinking|reasoning_effort/iu.test(errText)) {
          delete fallbackBody.thinking;
          delete fallbackBody.reasoning_effort;
          retryNeeded = true;
        }
        if (retryNeeded) {
          res = await fetchWithTransientRetry(
            url,
            {
              method: "POST",
              headers,
              body: JSON.stringify(fallbackBody),
            },
            { signal, isLocal: false },
          );
        } else {
          throw new Error(errText);
        }
      } else {
        const dsDiag = formatDeepSeekAuthDiagnostic(res.status, apiKey, connection.baseUrl, connection.presetId);
        throw new Error(dsDiag ?? errText);
      }
    }

    if (!res.ok) {
      const dsDiag = formatDeepSeekAuthDiagnostic(res.status, apiKey, connection.baseUrl, connection.presetId);
      throw new Error(dsDiag ?? (await readHttpErrorText(res)));
    }
    if (!res.body) {
      throw new Error("服务端未返回流式响应体。");
    }

    let lastUsage: OpenAIChunk["usage"];
    let lastTimings: OpenAIChunk["timings"];
    let lastFinishReason: string | null = null;
    let sawDone = false;
    let producedAny = false;
    // 部分厂商（Gemini OpenAI 兼容层、部分代理）不下发 index 而是每个调用给出独立 id；
    // 旧实现统一落到 index 0 会把并行调用的参数拼接成非法 JSON。这里按 index → id 双重定位槽位。
    const toolAcc = new Map<number, { id: string; name: string; argsJson: string; announced: boolean }>();
    let lastSlot = -1;
    const resolveSlot = (tcDelta: { index?: number; id?: string }): number => {
      if (typeof tcDelta.index === "number") return tcDelta.index;
      if (tcDelta.id) {
        for (const [slot, cur] of toolAcc) if (cur.id === tcDelta.id) return slot;
        return toolAcc.size === 0 ? 0 : Math.max(...toolAcc.keys()) + 1;
      }
      return lastSlot >= 0 ? lastSlot : 0;
    };

    for await (const frame of readSseFrames(res.body, signal)) {
      const data = frame.data.trim();
      if (!data) continue;
      if (data === "[DONE]") {
        sawDone = true;
        continue;
      }
      let chunk: OpenAIChunk;
      try {
        chunk = JSON.parse(data) as OpenAIChunk;
      } catch {
        continue;
      }
      const inlineErr = describeInlineStreamError(chunk);
      if (inlineErr) {
        throw new ProviderStreamError(inlineErr.message, inlineErr.retryable && !producedAny);
      }
      if (chunk.usage) lastUsage = chunk.usage;
      if (chunk.timings) lastTimings = chunk.timings;

      for (const choice of chunk.choices ?? []) {
        if (choice.finish_reason) lastFinishReason = choice.finish_reason;
        const delta = choice.delta;
        if (!delta) continue;
        const reasoning = delta.reasoning_content ?? delta.reasoning ?? "";
        if (reasoning) {
          producedAny = true;
          yield { type: "reasoning-delta", text: reasoning };
        }
        if (delta.content) {
          producedAny = true;
          yield { type: "text-delta", text: delta.content };
        }
        for (const tcDelta of delta.tool_calls ?? []) {
          const idx = resolveSlot(tcDelta);
          lastSlot = idx;
          const cur = toolAcc.get(idx) ?? {
            id: tcDelta.id || `call_${idx}_${Date.now().toString(36)}`,
            name: "",
            argsJson: "",
            announced: false,
          };
          if (tcDelta.id) cur.id = tcDelta.id;
          if (tcDelta.function?.name) cur.name = tcDelta.function.name;
          if (tcDelta.function?.arguments) cur.argsJson += tcDelta.function.arguments;
          toolAcc.set(idx, cur);
          if (cur.name && !cur.announced) {
            cur.announced = true;
            producedAny = true;
            yield { type: "tool-call-start", id: cur.id, name: cur.name as AgentToolName };
          }
        }
      }
    }

    if (!producedAny && !sawDone && !lastFinishReason && !lastUsage) {
      throw new ProviderStreamError("模型流意外中断（连接已关闭但未收到任何内容）。", true);
    }

    for (const [, call] of [...toolAcc.entries()].sort(([a], [b]) => a - b)) {
      if (!call.name) continue;
      yield {
        type: "tool-call",
        id: call.id,
        name: call.name as AgentToolName,
        argsJson: call.argsJson || "{}",
      };
    }

    const finalUsage = toTurnUsage(lastUsage, lastTimings);
    if (finalUsage) {
      yield { type: "usage", usage: finalUsage, finishReason: lastFinishReason };
    } else if (lastFinishReason) {
      yield { type: "usage", usage: { ...EMPTY_TURN_USAGE }, finishReason: lastFinishReason };
    }
  },

  async testConnection(connection: ConnectionConfig, apiKey?: string): Promise<ConnectionTestResult> {
    const start = Date.now();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5000);
    const headers: Record<string, string> = {};
    const isLocal = !connection.requiresApiKey && (connection.isLocal || isLoopbackUrl(connection.baseUrl));
    if (apiKey && !isLocal) {
      headers.Authorization = `Bearer ${apiKey}`;
    } else if (isLocal) {
      const policy = resolveLocalPolicy(connection);
      headers.Authorization = `Bearer ${policy?.authPlaceholder ?? "local-qwen-only"}`;
    }

    try {
      const modelsUrl = `${trimBaseUrl(connection.baseUrl)}/models`;
      const res = await fetch(modelsUrl, { method: "GET", headers, signal: controller.signal });
      const latencyMs = Date.now() - start;
      if (res.ok) {
        let detectedModel: string | undefined;
        try {
          const parsed = (await res.json()) as { data?: Array<{ id?: string }> };
          detectedModel = parsed.data?.[0]?.id;
        } catch {
          // 忽略非标准 JSON
        }
        return {
          ok: true,
          latencyMs,
          detectedModel,
          message: detectedModel ? `连接正常（检测到模型 ${detectedModel}）` : "连接正常",
        };
      }
      if (res.status === 401 || res.status === 403) {
        const dsDiag = formatDeepSeekAuthDiagnostic(res.status, apiKey, connection.baseUrl, connection.presetId);
        return { ok: false, latencyMs, message: dsDiag ?? "鉴权失败，请检查 API Key 是否正确。" };
      }
      return { ok: false, latencyMs, message: await readHttpErrorText(res) };
    } catch (error) {
      const latencyMs = Date.now() - start;
      const msg = error instanceof Error && error.name === "AbortError" ? "连接超时（> 5s）" : (error instanceof Error ? error.message : "无法连接");
      return { ok: false, latencyMs, message: msg };
    } finally {
      clearTimeout(timer);
    }
  },
};
