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

/**
 * 思考档位回退的唯一规则（P-2 决定）：请求档位受支持则原样返回，否则取档位序上最接近的受支持档（距离相同取较低档）；
 * 支持列表为空时回退 low。
 */
export function nearestSupportedEffort(supported: readonly ReasoningEffort[], desired: ReasoningEffort): ReasoningEffort {
  if (supported.length === 0) return "low";
  if (supported.includes(desired)) return desired;
  const idx = REASONING_EFFORTS.indexOf(desired);
  let best = supported[0]!;
  let bestDist = Infinity;
  for (const cand of supported) {
    const dist = Math.abs(REASONING_EFFORTS.indexOf(cand) - idx);
    if (dist < bestDist || (dist === bestDist && REASONING_EFFORTS.indexOf(cand) < REASONING_EFFORTS.indexOf(best))) {
      bestDist = dist;
      best = cand;
    }
  }
  return best;
}

/** 档位名解析：`none` 视作 `off`，其余须为已知档位，否则 undefined（大小写与空白由调用方处理）。 */
export function parseEffortName(raw: string): ReasoningEffort | undefined {
  if (raw === "none") return "off";
  return (REASONING_EFFORTS as readonly string[]).includes(raw) ? (raw as ReasoningEffort) : undefined;
}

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

const DISALLOWED_DEEPSEEK_AGENT_MODELS = new Set(["deepseek-chat", "deepseek-reasoner"]);

const DEEPSEEK_DISALLOWED_MODEL_ERROR =
  "Vatra 为 Agent 模式，不支持加入 deepseek-chat / deepseek-reasoner 对话兼容模型，请改用 deepseek-flash 或 deepseek-v4-pro。";

function isDeepSeekOfficialTarget(presetId?: string, baseUrl?: string): boolean {
  return presetId === "deepseek" || isOfficialDeepSeekUrl(baseUrl);
}

export function isOfficialDeepSeekUrl(url?: string): boolean {
  try {
    return new URL(url ?? "").hostname === "api.deepseek.com";
  } catch {
    return false;
  }
}

export function connectionKeyIssue(url: string, key?: string): string | undefined {
  if (!isOfficialDeepSeekUrl(url)) return;
  if (!url.trim().toLowerCase().startsWith("https://")) return "DeepSeek 官方接口需要 HTTPS。";
  if (/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/iu.test(key?.trim() ?? "")) {
    return "当前值是 UUID。请在「设置 → 模型连接」填写 DeepSeek 官方 API Key（通常以 sk- 开头）。使用第三方平台时请新建对应平台的连接。";
  }
}

export function isDisallowedDeepSeekAgentModel(modelId: string): boolean {
  return DISALLOWED_DEEPSEEK_AGENT_MODELS.has(modelId.trim().toLowerCase());
}

export function assertAllowedConnectionModels(
  presetId: string | undefined,
  baseUrl: string | undefined,
  modelIds: string[],
): void {
  if (isDeepSeekOfficialTarget(presetId, baseUrl) && modelIds.some((id) => isDisallowedDeepSeekAgentModel(id))) {
    throw new Error(DEEPSEEK_DISALLOWED_MODEL_ERROR);
  }
}

interface VendorPreset {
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
