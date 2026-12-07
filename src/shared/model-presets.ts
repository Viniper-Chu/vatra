export const REASONING_EFFORTS = [
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
] as const;

export type ReasoningEffort = (typeof REASONING_EFFORTS)[number];

export const REASONING_EFFORT_LABELS: Record<ReasoningEffort, string> = {
  off: "关",
  minimal: "极低",
  low: "低",
  medium: "中",
  high: "高",
  xhigh: "超高",
  max: "最高",
};

export type ProviderProtocol = "openai-chat" | "anthropic" | "gemini";

export type VendorPresetId =
  | "local-qwen4"
  | "deepseek"
  | "volcengine-ark"
  | "openai"
  | "claude"
  | "gemini"
  | "grok";

export interface ModelDescriptor {
  id: string;
  label: string;
  supportedEfforts: ReasoningEffort[];
  contextTokens?: number;
  maxOutputTokens?: number;
  supportsVision?: boolean;
}

export function modelSupportsVision(modelId: string, modelMeta?: ModelDescriptor): boolean {
  if (modelMeta?.supportsVision !== undefined) {
    return modelMeta.supportsVision;
  }
  const lower = modelId.toLowerCase();
  return /gpt-4o|gpt-4\.1|gpt-5|o4-mini|o3|claude-3|claude-sonnet-4|claude-opus-4|gemini-|grok-4|qwen4|qwen.*vl|deepseek-flash|deepseek-v4-flash/u.test(
    lower,
  );
}

export interface VendorPreset {
  id: VendorPresetId;
  displayName: string;
  protocol: ProviderProtocol;
  defaultBaseUrl: string;
  requiresApiKey: boolean;
  isLocal: boolean;
  defaultModels: ModelDescriptor[];
  defaultModelId: string;
  defaultEffort: ReasoningEffort;
  description: string;
}

export const VENDOR_PRESETS: Record<VendorPresetId, VendorPreset> = {
  "local-qwen4": {
    id: "local-qwen4",
    displayName: "本地 Qwen4",
    protocol: "openai-chat",
    defaultBaseUrl: "http://127.0.0.1:18080/v1",
    requiresApiKey: false,
    isLocal: true,
    defaultModelId: "qwen4-35b-a3b",
    defaultEffort: "low",
    description: "本机可选预设（127.0.0.1:18080，默认未激活；外部手动启动后可在模型连接中一键启用或改端口）",
    defaultModels: [
      {
        id: "qwen4-35b-a3b",
        label: "Qwen4 35B A3B",
        supportedEfforts: ["off", "low", "high", "xhigh"],
        contextTokens: 65536,
        maxOutputTokens: 16384,
        supportsVision: true,
      },
    ],
  },
  deepseek: {
    id: "deepseek",
    displayName: "DeepSeek",
    protocol: "openai-chat",
    defaultBaseUrl: "https://api.deepseek.com",
    requiresApiKey: true,
    isLocal: false,
    defaultModelId: "deepseek-flash",
    defaultEffort: "high",
    description: "DeepSeek 官方接口（2026 模型系列：V4.1 Flash / V4 Pro，支持 OpenAI 与 Anthropic 双协议）",
    defaultModels: [
      {
        id: "deepseek-flash",
        label: "DeepSeek V4.1 Flash",
        supportedEfforts: ["off", "low", "high", "max"],
        contextTokens: 1048576,
        maxOutputTokens: 393216,
        supportsVision: true,
      },
      {
        id: "deepseek-v4-pro",
        label: "DeepSeek V4 Pro",
        supportedEfforts: ["off", "low", "high", "max"],
        contextTokens: 1048576,
        maxOutputTokens: 393216,
        supportsVision: false,
      },
      {
        id: "deepseek-chat",
        label: "DeepSeek Chat (兼容)",
        supportedEfforts: ["off", "low", "high", "max"],
        contextTokens: 131072,
        maxOutputTokens: 8192,
      },
      {
        id: "deepseek-reasoner",
        label: "DeepSeek Reasoner (兼容)",
        supportedEfforts: ["low", "high", "max"],
        contextTokens: 131072,
        maxOutputTokens: 32768,
      },
    ],
  },
  "volcengine-ark": {
    id: "volcengine-ark",
    displayName: "火山方舟 (DeepSeek / 豆包)",
    protocol: "openai-chat",
    defaultBaseUrl: "https://ark.cn-beijing.volces.com/api/v3",
    requiresApiKey: true,
    isLocal: false,
    defaultModelId: "deepseek-r1-250528",
    defaultEffort: "high",
    description: "火山方舟 OpenAI 兼容接口（支持 UUID API Key 与推理接入点 ID）",
    defaultModels: [
      {
        id: "deepseek-r1-250528",
        label: "DeepSeek R1 (方舟)",
        supportedEfforts: ["low", "high"],
        contextTokens: 131072,
        maxOutputTokens: 16384,
      },
      {
        id: "deepseek-v3-250324",
        label: "DeepSeek V3 (方舟)",
        supportedEfforts: ["off"],
        contextTokens: 131072,
        maxOutputTokens: 16384,
      },
    ],
  },
  openai: {
    id: "openai",
    displayName: "OpenAI (GPT)",
    protocol: "openai-chat",
    defaultBaseUrl: "https://api.openai.com/v1",
    requiresApiKey: true,
    isLocal: false,
    defaultModelId: "gpt-5",
    defaultEffort: "medium",
    description: "OpenAI Chat Completions 协议",
    defaultModels: [
      {
        id: "gpt-5",
        label: "GPT-5",
        supportedEfforts: ["off", "minimal", "low", "medium", "high", "xhigh"],
        supportsVision: true,
      },
      {
        id: "gpt-4.1",
        label: "GPT-4.1",
        supportedEfforts: ["off"],
        supportsVision: true,
      },
      {
        id: "o4-mini",
        label: "o4-mini",
        supportedEfforts: ["low", "medium", "high"],
        supportsVision: true,
      },
    ],
  },
  claude: {
    id: "claude",
    displayName: "Anthropic (Claude)",
    protocol: "anthropic",
    defaultBaseUrl: "https://api.anthropic.com/v1",
    requiresApiKey: true,
    isLocal: false,
    defaultModelId: "claude-sonnet-4-6",
    defaultEffort: "high",
    description: "Anthropic Messages 原生协议",
    defaultModels: [
      {
        id: "claude-sonnet-4-6",
        label: "Claude Sonnet 4.6",
        supportedEfforts: ["off", "low", "medium", "high", "max"],
        supportsVision: true,
      },
      {
        id: "claude-opus-4-6",
        label: "Claude Opus 4.6",
        supportedEfforts: ["off", "low", "medium", "high", "max"],
        supportsVision: true,
      },
    ],
  },
  gemini: {
    id: "gemini",
    displayName: "Google (Gemini)",
    protocol: "gemini",
    defaultBaseUrl: "https://generativelanguage.googleapis.com/v1beta",
    requiresApiKey: true,
    isLocal: false,
    defaultModelId: "gemini-2.5-pro",
    defaultEffort: "high",
    description: "Gemini 原生流式协议",
    defaultModels: [
      {
        id: "gemini-2.5-pro",
        label: "Gemini 2.5 Pro",
        supportedEfforts: ["off", "minimal", "low", "medium", "high"],
        supportsVision: true,
      },
      {
        id: "gemini-2.5-flash",
        label: "Gemini 2.5 Flash",
        supportedEfforts: ["off", "minimal", "low", "medium", "high"],
        supportsVision: true,
      },
    ],
  },
  grok: {
    id: "grok",
    displayName: "xAI (Grok)",
    protocol: "openai-chat",
    defaultBaseUrl: "https://api.x.ai/v1",
    requiresApiKey: true,
    isLocal: false,
    defaultModelId: "grok-4",
    defaultEffort: "high",
    description: "xAI OpenAI 兼容协议",
    defaultModels: [
      {
        id: "grok-4",
        label: "Grok 4",
        supportedEfforts: ["off", "low", "high"],
        supportsVision: true,
      },
      {
        id: "grok-3-mini",
        label: "Grok 3 Mini",
        supportedEfforts: ["low", "high"],
      },
    ],
  },
};

export const VENDOR_PRESET_LIST: VendorPreset[] = [
  VENDOR_PRESETS["local-qwen4"],
  VENDOR_PRESETS.deepseek,
  VENDOR_PRESETS["volcengine-ark"],
  VENDOR_PRESETS.openai,
  VENDOR_PRESETS.claude,
  VENDOR_PRESETS.gemini,
  VENDOR_PRESETS.grok,
];

export const PROTOCOL_LABELS: Record<ProviderProtocol, string> = {
  "openai-chat": "OpenAI 兼容",
  anthropic: "Anthropic Messages",
  gemini: "Gemini 原生",
};
