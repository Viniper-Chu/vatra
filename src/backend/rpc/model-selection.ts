import { VENDOR_PRESETS, type ReasoningEffort } from "../../shared/model-presets";
import type { ConnectionConfig, LocalModelStatus } from "../../shared/protocol";
import { probeConnectionStatus, resolveLocalPolicy } from "../local-qwen-probe";
import type { RpcContext } from "./context";

export async function resolveAllLocalStatuses(connections: ConnectionConfig[]): Promise<Record<string, LocalModelStatus>> {
  const entries = await Promise.all(
    connections.map(async (conn) => [conn.id, await probeConnectionStatus(conn)] as const),
  );
  return Object.fromEntries(entries);
}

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

export function pickDefaultSelection(
  connections: ConnectionConfig[],
  modelStatuses: Record<string, LocalModelStatus>,
): {
  connectionId: string;
  modelId: string;
  reasoningEffort: ReasoningEffort;
} {
  const first = connections.find((c) => c.enabled) ?? connections[0];
  if (!first) {
    const preset = VENDOR_PRESETS.deepseek;
    return {
      connectionId: "conn-deepseek",
      modelId: preset.defaultModelId,
      reasoningEffort: preset.defaultEffort,
    };
  }
  const merged = mergeLocalPolicyIntoConnection(first, modelStatuses[first.id]);
  const model = merged.models.find((m) => m.id === merged.defaultModelId) ?? merged.models[0];
  const efforts = model?.supportedEfforts ?? ["low"];
  const presetDefault = VENDOR_PRESETS[first.presetId]?.defaultEffort;
  const effort: ReasoningEffort =
    presetDefault && efforts.includes(presetDefault)
      ? presetDefault
      : efforts.includes("low")
        ? "low"
        : efforts[0];
  return {
    connectionId: merged.id,
    modelId: model?.id ?? merged.defaultModelId,
    reasoningEffort: effort,
  };
}

export function resolveValidatedModelSelection(
  ctx: RpcContext,
  connectionId: string | undefined,
  modelId: string | undefined,
  effort: ReasoningEffort | undefined,
  fallback: { connectionId: string; modelId: string; reasoningEffort: ReasoningEffort },
  strict = false,
): { connectionId: string; modelId: string; reasoningEffort: ReasoningEffort } {
  const connId = connectionId ?? fallback.connectionId;
  const conn = ctx.db.getConnection(connId) ?? (strict ? undefined : ctx.db.listConnections()[0]);
  if (!conn) throw new Error("所选模型连接不存在。");
  const merged = mergeLocalPolicyIntoConnection(conn);
  const chosenModelId = modelId ?? (conn.id === fallback.connectionId ? fallback.modelId : merged.defaultModelId);
  const modelMeta = merged.models.find((m) => m.id === chosenModelId) ?? (strict ? undefined : merged.models[0]);
  if (!modelMeta) throw new Error("所选模型未在连接中登记。");
  const desiredEffort = effort ?? fallback.reasoningEffort;
  const validEffort = modelMeta.supportedEfforts.includes(desiredEffort)
    ? desiredEffort
    : modelMeta.supportedEfforts[0];
  return {
    connectionId: merged.id,
    modelId: modelMeta.id,
    reasoningEffort: validEffort,
  };
}
