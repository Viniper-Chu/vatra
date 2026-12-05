import type { ProviderProtocol } from "../../shared/model-presets";
import { anthropicAdapter } from "./anthropic";
import { geminiAdapter } from "./gemini";
import { openAICompatibleAdapter } from "./openai-compatible";
import type { ProtocolAdapter } from "./types";

const ADAPTERS: Record<ProviderProtocol, ProtocolAdapter> = {
  "openai-chat": openAICompatibleAdapter,
  anthropic: anthropicAdapter,
  gemini: geminiAdapter,
};

export function getProtocolAdapter(protocol: ProviderProtocol): ProtocolAdapter {
  return ADAPTERS[protocol];
}

export type { ProtocolAdapter, ProviderDeltaEvent, ProviderStreamOptions } from "./types";
