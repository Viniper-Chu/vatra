import { connectionKeyIssue } from "../shared/model-presets";
import type { ConnectionConfig, ConnectionSaveInput } from "../shared/protocol";
import type { VatraDatabase } from "./db";
import type { SecretStore } from "./keychain";

export function sameKeyTarget(saved: ConnectionConfig, draft: Pick<ConnectionConfig, "protocol" | "baseUrl">): boolean {
  const normalize = (url: string) => url.trim().replace(/\/+$/u, "");
  return saved.protocol === draft.protocol && normalize(saved.baseUrl) === normalize(draft.baseUrl);
}

const saving = new Set<string>();

export async function saveConnectionWithKey(
  db: VatraDatabase, secrets: SecretStore, id: string,
  existing: ConnectionConfig | undefined, input: ConnectionSaveInput, isLocal: boolean,
): Promise<ConnectionConfig> {
  const newKey = input.clearApiKey ? undefined : input.apiKey?.trim();
  const issue = connectionKeyIssue(input.baseUrl, newKey);
  if (issue && !input.clearApiKey) throw new Error(issue);
  if (existing?.hasApiKey && !input.clearApiKey && !newKey && !sameKeyTarget(existing, input)) {
    throw new Error("连接地址或协议已改变，请为新接口填写密钥，或先在原连接中清除密钥。");
  }
  if (saving.has(id)) throw new Error("连接正在保存，请稍候。");
  saving.add(id);
  try {
    const changing = Boolean(newKey || input.clearApiKey);
    const previous = changing ? await secrets.get(id) : undefined;
    try {
      if (input.clearApiKey) await secrets.delete(id);
      else if (newKey) await secrets.set(id, newKey);
      if (changing && await secrets.get(id) !== (newKey || undefined)) {
        throw new Error("钥匙串回读校验失败，请检查访问权限。");
      }
      return db.upsertConnection({
        ...input, name: input.name.trim(), baseUrl: input.baseUrl.trim(),
        defaultModelId: input.defaultModelId || input.models[0].id,
      }, id, isLocal, changing ? Boolean(newKey) : Boolean(existing?.hasApiKey));
    } catch (error) {
      if (changing) {
        if (previous) await secrets.set(id, previous);
        else await secrets.delete(id);
      }
      throw error;
    }
  } finally {
    saving.delete(id);
  }
}
