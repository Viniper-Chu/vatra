import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { REASONING_EFFORTS, type ReasoningEffort } from "../shared/model-presets";
import type { ConnectionConfig, LocalModelStatus } from "../shared/protocol";
import { isLoopbackUrl } from "./net-policy";

export interface ResolvedLocalPolicy {
  endpointOrigin: string;
  apiModel: string;
  modelDisplay: string;
  contextTokens: number;
  compactionTriggerTokens: number;
  outputLimit: number;
  visionEnabled: boolean;
  supportedEfforts: ReasoningEffort[];
  defaultEffort: ReasoningEffort;
  effortWireInTemplate: boolean;
  templateKwargs?: Record<string, unknown>;
  preserveReasoningHistory: boolean;
  mathOutputGuidance?: string;
  authPlaceholder?: string;
  parallelToolCalls: boolean;
  thinkingSampling?: {
    temperature?: number;
    top_p?: number;
    top_k?: number;
  };
  nonThinkingSampling?: {
    temperature?: number;
    top_p?: number;
    top_k?: number;
  };
}

let cachedFile:
  | { path: string; mtimeNs: bigint; size: bigint; raw: string }
  | undefined;

function normalizeOrigin(rawUrl: string): string | undefined {
  try {
    return new URL(rawUrl).origin;
  } catch {
    return undefined;
  }
}

function candidateProfilePaths(): string[] {
  const fromEnv = process.env.VATRA_LOCAL_MODEL_PROFILE?.trim();
  if (fromEnv) return [fromEnv];
  const home = homedir();
  return [
    join(home, ".vatra", "local-model-profile.json"),
    join(home, "本地模型", "开发维护", "server-profile.json"),
  ];
}

function readProfileFileIfPresent(): string | undefined {
  for (const path of candidateProfilePaths()) {
    if (!existsSync(path)) continue;
    try {
      const st = statSync(path, { bigint: true });
      if (
        cachedFile &&
        cachedFile.path === path &&
        cachedFile.mtimeNs === st.mtimeNs &&
        cachedFile.size === st.size
      ) {
        return cachedFile.raw;
      }
      const raw = readFileSync(path, "utf8");
      cachedFile = { path, mtimeNs: st.mtimeNs, size: st.size, raw };
      return raw;
    } catch {
      cachedFile = undefined;
    }
  }
  return undefined;
}

function normalizeEffortName(raw: string): ReasoningEffort | undefined {
  if (raw === "none") return "off";
  if ((REASONING_EFFORTS as readonly string[]).includes(raw)) {
    return raw as ReasoningEffort;
  }
  return undefined;
}

export function resolveLocalPolicy(connection: ConnectionConfig): ResolvedLocalPolicy | undefined {
  if (!isLoopbackUrl(connection.baseUrl)) return undefined;
  const connOrigin = normalizeOrigin(connection.baseUrl);
  if (!connOrigin) return undefined;

  const primaryModel = connection.models.find((m) => m.id === connection.defaultModelId) ?? connection.models[0];
  const fallback: ResolvedLocalPolicy = {
    endpointOrigin: connOrigin,
    apiModel: primaryModel?.id ?? connection.defaultModelId,
    modelDisplay: primaryModel?.label ?? connection.name,
    contextTokens: primaryModel?.contextTokens ?? 65536,
    compactionTriggerTokens: Math.floor((primaryModel?.contextTokens ?? 65536) * 0.75),
    outputLimit: primaryModel?.maxOutputTokens ?? 16384,
    visionEnabled: true,
    supportedEfforts: primaryModel?.supportedEfforts ?? ["off", "low", "high", "xhigh"],
    defaultEffort: "low",
    effortWireInTemplate: true,
    preserveReasoningHistory: true,
    authPlaceholder: "local-qwen-only",
    parallelToolCalls: false,
    nonThinkingSampling: { temperature: 0.6, top_p: 0.8, top_k: 20 },
  };

  const raw = readProfileFileIfPresent();
  if (!raw) return fallback;

  try {
    const cfg = JSON.parse(raw) as Record<string, any>;
    const cfgOrigin = typeof cfg.endpoint === "string" ? normalizeOrigin(cfg.endpoint) : undefined;
    if (cfgOrigin && cfgOrigin !== connOrigin) return fallback;

    const control = cfg.thinking_control && typeof cfg.thinking_control === "object" ? cfg.thinking_control : {};
    const aliases = control.effort_aliases && typeof control.effort_aliases === "object" ? control.effort_aliases : {};
    const rawEfforts: string[] = Array.isArray(control.supported_efforts) ? control.supported_efforts : [];

    // 过滤被 alias 合并的源档位，并将 none 规范化为 off
    const filtered = rawEfforts.filter((lvl) => !Object.hasOwn(aliases, lvl) || aliases[lvl] === lvl);
    const normalizedSet = new Set<ReasoningEffort>();
    for (const item of filtered) {
      const eff = normalizeEffortName(String(item));
      if (eff) normalizedSet.add(eff);
    }
    const supportedEfforts =
      normalizedSet.size > 0
        ? REASONING_EFFORTS.filter((e) => normalizedSet.has(e))
        : fallback.supportedEfforts;

    const rawDefault = typeof control.default === "string" ? String(control.default) : "low";
    const resolvedDefault = normalizeEffortName(String(aliases[rawDefault] ?? rawDefault)) ?? "low";

    const sampling = cfg.thinking_sampling && typeof cfg.thinking_sampling === "object"
      ? {
          ...(typeof cfg.thinking_sampling.temperature === "number" ? { temperature: cfg.thinking_sampling.temperature } : {}),
          ...(typeof cfg.thinking_sampling.top_p === "number" ? { top_p: cfg.thinking_sampling.top_p } : {}),
          ...(typeof cfg.thinking_sampling.top_k === "number" ? { top_k: cfg.thinking_sampling.top_k } : {}),
        }
      : undefined;

    const rawNonThinking = cfg.non_thinking_sampling;
    const nonThinkingSampling =
      rawNonThinking && typeof rawNonThinking === "object"
        ? {
            ...(typeof rawNonThinking.temperature === "number" ? { temperature: rawNonThinking.temperature } : {}),
            ...(typeof rawNonThinking.top_p === "number" ? { top_p: rawNonThinking.top_p } : {}),
            ...(typeof rawNonThinking.top_k === "number" ? { top_k: rawNonThinking.top_k } : {}),
          }
        : { temperature: 0.6, top_p: 0.8, top_k: 20 };

    const authPlaceholder =
      cfg.authentication?.kind === "local-placeholder" &&
      typeof cfg.authentication.value === "string" &&
      cfg.authentication.value.trim()
        ? cfg.authentication.value.trim()
        : "local-qwen-only";

    const contextTokens =
      Number.isInteger(cfg.context_tokens) && cfg.context_tokens > 0
        ? cfg.context_tokens
        : fallback.contextTokens;
    const compactionTriggerTokens =
      Number.isInteger(cfg.compaction_trigger_tokens) && cfg.compaction_trigger_tokens > 0
        ? cfg.compaction_trigger_tokens
        : Math.floor(contextTokens * 0.75);
    const visionEnabled =
      cfg.vision && typeof cfg.vision === "object"
        ? cfg.vision.enabled !== false
        : true;

    return {
      endpointOrigin: connOrigin,
      apiModel: typeof cfg.api_model === "string" && cfg.api_model.trim() ? cfg.api_model.trim() : fallback.apiModel,
      modelDisplay: typeof cfg.model_display === "string" && cfg.model_display.trim() ? cfg.model_display.trim() : fallback.modelDisplay,
      contextTokens,
      compactionTriggerTokens,
      outputLimit: Number.isInteger(cfg.output_limit) && cfg.output_limit > 0 ? cfg.output_limit : fallback.outputLimit,
      visionEnabled,
      supportedEfforts,
      defaultEffort: supportedEfforts.includes(resolvedDefault) ? resolvedDefault : supportedEfforts[0],
      effortWireInTemplate: control.wire_parameter === "chat_template_kwargs.reasoning_effort",
      templateKwargs: cfg.chat_template_kwargs && typeof cfg.chat_template_kwargs === "object" ? cfg.chat_template_kwargs : undefined,
      preserveReasoningHistory: cfg.preserve_reasoning_history !== false,
      mathOutputGuidance: typeof cfg.math_output_guidance === "string" ? cfg.math_output_guidance : undefined,
      authPlaceholder,
      parallelToolCalls: cfg.parallel_tool_calls === true,
      thinkingSampling: sampling,
      nonThinkingSampling,
    };
  } catch {
    return fallback;
  }
}

/** 本地模型连接：把运行时探测状态（缺省时用本地策略）写回对应模型的思考档位与上下文/输出上限。云端连接原样返回。 */
export function mergeLocalPolicyIntoConnection(conn: ConnectionConfig, status?: LocalModelStatus): ConnectionConfig {
  if (!conn.isLocal) return conn;
  const policy = resolveLocalPolicy(conn);
  if (!policy) return conn;
  return {
    ...conn,
    models: conn.models.map((m) =>
      m.id === policy.apiModel || conn.models.length === 1
        ? {
            ...m,
            supportedEfforts: status?.supportedEfforts ?? policy.supportedEfforts,
            contextTokens: status?.contextTokens ?? policy.contextTokens,
            maxOutputTokens: status?.outputLimit ?? policy.outputLimit,
          }
        : m,
    ),
  };
}

export async function probeConnectionStatus(connection: ConnectionConfig): Promise<LocalModelStatus> {
  const checkedAt = Date.now();
  const local = !connection.requiresApiKey && isLoopbackUrl(connection.baseUrl);
  const policy = local ? resolveLocalPolicy(connection) : undefined;
  const origin = normalizeOrigin(connection.baseUrl);

  if (!local || !origin) {
    return {
      connectionId: connection.id,
      isLocal: false,
      online: true,
      checkedAt,
      message: connection.hasApiKey || !connection.requiresApiKey ? "云端连接已就绪" : "尚未填写 API Key",
    };
  }

  if (!connection.enabled) {
    return {
      connectionId: connection.id,
      isLocal: true,
      online: false,
      modelDisplay: policy?.modelDisplay ?? connection.name,
      contextTokens: policy?.contextTokens,
      outputLimit: policy?.outputLimit,
      supportedEfforts: policy?.supportedEfforts,
      defaultEffort: policy?.defaultEffort,
      checkedAt,
      message: "本机可选预设（默认未激活，可在模型连接一键启用）",
    };
  }

  // 只读状态探测，严禁执行任何启动、重启或休眠命令
  const probeUrls = [
    `${origin}/health`,
    `${connection.baseUrl.replace(/\/+$/u, "")}/models`,
  ];

  const headers: Record<string, string> = {};
  if (policy?.authPlaceholder) {
    headers.Authorization = `Bearer ${policy.authPlaceholder}`;
  }

  for (const url of probeUrls) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 1400);
    try {
      const res = await fetch(url, { method: "GET", headers, signal: controller.signal });
      clearTimeout(timer);
      if (res.ok) {
        return {
          connectionId: connection.id,
          isLocal: true,
          online: true,
          modelDisplay: policy?.modelDisplay ?? connection.name,
          contextTokens: policy?.contextTokens,
          outputLimit: policy?.outputLimit,
          supportedEfforts: policy?.supportedEfforts,
          defaultEffort: policy?.defaultEffort,
          checkedAt,
          message: `本地模型在线（${origin}）`,
        };
      }
      if (res.status === 503) {
        return {
          connectionId: connection.id,
          isLocal: true,
          online: false,
          modelDisplay: policy?.modelDisplay ?? connection.name,
          contextTokens: policy?.contextTokens,
          outputLimit: policy?.outputLimit,
          supportedEfforts: policy?.supportedEfforts,
          defaultEffort: policy?.defaultEffort,
          checkedAt,
          message: "本地模型正在加载或休眠中（请在外部确认运行状态）",
        };
      }
    } catch {
      clearTimeout(timer);
    }
  }

  return {
    connectionId: connection.id,
    isLocal: true,
    online: false,
    modelDisplay: policy?.modelDisplay ?? connection.name,
    contextTokens: policy?.contextTokens,
    outputLimit: policy?.outputLimit,
    supportedEfforts: policy?.supportedEfforts,
    defaultEffort: policy?.defaultEffort,
    checkedAt,
    message: `本地模型未在外部运行（${origin}）`,
  };
}
