import React, { useEffect, useState } from "react";
import {
  assertAllowedConnectionModels,
  PROTOCOL_LABELS,
  REASONING_EFFORTS,
  REASONING_EFFORT_LABELS,
  VENDOR_PRESETS,
  VENDOR_PRESET_LIST,
  type ModelDescriptor,
  type ProviderProtocol,
  type ReasoningEffort,
  type VendorPresetId,
} from "../../../shared/model-presets";
import type {
  ConnectionConfig,
  ConnectionSaveInput,
  ConnectionTestResult,
} from "../../../shared/protocol";
import { PlusIcon } from "../Icons";
import { errorMessage } from "../../../shared/errors";

/** 连接编辑回调：设置弹窗原样透传，类型以此为唯一来源。 */
export interface ConnectionEditorCallbacks {
  onSaveConnection: (input: ConnectionSaveInput) => Promise<ConnectionConfig>;
  onDeleteConnection: (id: string) => Promise<void>;
  onTestConnection: (params: { id?: string; draft?: ConnectionSaveInput }) => Promise<ConnectionTestResult>;
}

interface ConnectionEditorPaneProps extends ConnectionEditorCallbacks {
  open: boolean;
  connections: ConnectionConfig[];
}

export const ConnectionEditorPane: React.FC<ConnectionEditorPaneProps> = ({
  open,
  connections,
  onSaveConnection,
  onDeleteConnection,
  onTestConnection,
}) => {
  const [selectedId, setSelectedId] = useState<string | "new">(connections[0]?.id ?? "new");
  const [presetId, setPresetId] = useState<VendorPresetId>("deepseek");
  const [protocol, setProtocol] = useState<ProviderProtocol>("openai-chat");
  const [name, setName] = useState("");
  const [baseUrl, setBaseUrl] = useState("");
  const [requiresApiKey, setRequiresApiKey] = useState(true);
  const [enabled, setEnabled] = useState(true);
  const [apiKeyInput, setApiKeyInput] = useState("");
  const [modelsText, setModelsText] = useState("");
  const [supportedEfforts, setSupportedEfforts] = useState<ReasoningEffort[]>(["off", "low", "high", "max"]);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<ConnectionTestResult | null>(null);
  const [errorText, setErrorText] = useState<string | null>(null);

  const loadFromConnection = (conn: ConnectionConfig) => {
    setSelectedId(conn.id);
    setPresetId(conn.presetId);
    setProtocol(conn.protocol);
    setName(conn.name);
    setBaseUrl(conn.baseUrl);
    setRequiresApiKey(conn.requiresApiKey);
    setEnabled(conn.enabled);
    setApiKeyInput("");
    setModelsText(conn.models.map((m) => m.id).join(", "));
    setSupportedEfforts(conn.models[0]?.supportedEfforts ?? ["low", "high"]);
    setTestResult(null);
    setErrorText(null);
  };

  const startNewWithPreset = (pid: VendorPresetId) => {
    const preset = VENDOR_PRESETS[pid];
    setSelectedId("new");
    setPresetId(pid);
    setProtocol(preset.protocol);
    setName(preset.displayName);
    setBaseUrl(preset.defaultBaseUrl);
    setRequiresApiKey(preset.requiresApiKey);
    setEnabled(true);
    setApiKeyInput("");
    setModelsText(preset.defaultModels.map((m) => m.id).join(", "));
    setSupportedEfforts(preset.defaultModels[0]?.supportedEfforts ?? ["low", "high"]);
    setTestResult(null);
    setErrorText(null);
  };

  useEffect(() => {
    if (!open) return;
    if (selectedId !== "new") {
      const matched = connections.find((c) => c.id === selectedId) ?? connections[0];
      if (matched) loadFromConnection(matched);
      else startNewWithPreset("deepseek");
    }
  }, [open]);

  const existing = selectedId !== "new" ? connections.find((c) => c.id === selectedId) : undefined;

  const buildDraft = (overrideEnabled?: boolean): ConnectionSaveInput => {
    const preset = VENDOR_PRESETS[presetId];
    const ids = modelsText
      .split(/[,，\n]/u)
      .map((s) => s.trim())
      .filter(Boolean);
    const uniqueIds = [...new Set(ids)];
    const models: ModelDescriptor[] = (uniqueIds.length ? uniqueIds : [preset.defaultModelId]).map((id) => {
      const fromExisting = existing?.models.find((m) => m.id === id);
      const fromPreset = preset.defaultModels.find((m) => m.id === id);
      const vis = fromExisting?.supportsVision ?? fromPreset?.supportsVision;
      return {
        id,
        label: fromExisting?.label ?? fromPreset?.label ?? id,
        supportedEfforts: supportedEfforts.length ? supportedEfforts : ["off"],
        ...(fromExisting?.contextTokens ?? fromPreset?.contextTokens
          ? { contextTokens: fromExisting?.contextTokens ?? fromPreset?.contextTokens }
          : {}),
        ...(fromExisting?.maxOutputTokens ?? fromPreset?.maxOutputTokens
          ? { maxOutputTokens: fromExisting?.maxOutputTokens ?? fromPreset?.maxOutputTokens }
          : {}),
        ...(vis !== undefined ? { supportsVision: vis } : {}),
      };
    });

    return {
      ...(existing ? { id: existing.id } : {}),
      name: name.trim(),
      presetId,
      protocol,
      baseUrl: baseUrl.trim(),
      models,
      defaultModelId: models[0].id,
      requiresApiKey,
      enabled: overrideEnabled ?? enabled,
      ...(apiKeyInput.trim() ? { apiKey: apiKeyInput.trim() } : {}),
    };
  };

  const toggleEffort = (ef: ReasoningEffort) => {
    setSupportedEfforts((prev) => {
      const next = prev.includes(ef) ? prev.filter((x) => x !== ef) : [...prev, ef];
      return REASONING_EFFORTS.filter((e) => next.includes(e));
    });
  };

  const handleSave = async (overrideEnabled?: boolean) => {
    setSaving(true);
    setErrorText(null);
    const wasNew = selectedId === "new";
    try {
      const draft = buildDraft(overrideEnabled);
      assertAllowedConnectionModels(
        draft.presetId,
        draft.baseUrl,
        [...draft.models.map((m) => m.id), draft.defaultModelId],
      );
      const saved = await onSaveConnection(draft);
      if (wasNew || selectedId !== saved.id) {
        loadFromConnection(saved);
      } else {
        setApiKeyInput("");
        setModelsText(saved.models.map((m) => m.id).join(", "));
      }
      setTestResult({ ok: true, latencyMs: 0, message: "连接配置已保存" });
    } catch (err) {
      setErrorText(errorMessage(err));
    } finally {
      setSaving(false);
    }
  };

  const handleClearKey = async () => {
    if (!existing) return;
    setSaving(true);
    setErrorText(null);
    try {
      const saved = await onSaveConnection({ ...buildDraft(), apiKey: undefined, clearApiKey: true });
      loadFromConnection(saved);
      setTestResult({ ok: true, latencyMs: 0, message: "已从 macOS 钥匙串清除密钥" });
    } catch (err) {
      setErrorText(errorMessage(err));
    } finally {
      setSaving(false);
    }
  };

  const handleTest = async () => {
    setTesting(true);
    setErrorText(null);
    setTestResult(null);
    try {
      const draft = buildDraft();
      assertAllowedConnectionModels(
        draft.presetId,
        draft.baseUrl,
        [...draft.models.map((m) => m.id), draft.defaultModelId],
      );
      const res = await onTestConnection({ id: existing?.id, draft });
      setTestResult(res.ok && draft.apiKey ? { ...res, message: res.message + "。请点击保存以使用新密钥。" } : res);
    } catch (err) {
      setTestResult({ ok: false, latencyMs: 0, message: errorMessage(err) });
    } finally {
      setTesting(false);
    }
  };

  const handleDelete = async () => {
    if (!existing || connections.length <= 1) return;
    setErrorText(null);
    try {
      await onDeleteConnection(existing.id);
      const next = connections.find((c) => c.id !== existing.id);
      if (next) loadFromConnection(next);
      else startNewWithPreset("deepseek");
    } catch (err) {
      setErrorText(errorMessage(err));
    }
  };

  return (
    <section style={{ display: "flex", flexDirection: "column", gap: 14 }}>
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
        <div>
          <div style={{ fontWeight: 500 }}>模型连接与协议</div>
          <div style={{ fontSize: 12.5, color: "var(--text-muted)" }}>
            支持 OpenAI 兼容、Anthropic 与 Gemini；本机端口预设默认未激活，可在此一键启用
          </div>
        </div>
        <button
          type="button"
          className="v-ghost-btn"
          style={{ padding: "5px 10px", fontSize: 12.5, color: "var(--accent)" }}
          onClick={() => startNewWithPreset("deepseek")}
        >
          <PlusIcon size={14} />
          <span>添加连接</span>
        </button>
      </div>

      <div className="v-settings-edit-grid" style={{ display: "grid", gridTemplateColumns: "156px minmax(0, 1fr)", gap: 14, alignItems: "start" }}>
        <div style={{ display: "flex", flexDirection: "column", gap: 3 }}>
          {connections.map((c) => (
            <button
              key={c.id}
              type="button"
              className="v-ghost-btn"
              data-active={selectedId === c.id ? "true" : "false"}
              style={{
                justifyContent: "space-between",
                padding: "7px 10px",
                fontSize: 13,
                width: "100%",
                opacity: c.enabled ? 1 : 0.72,
              }}
              onClick={() => loadFromConnection(c)}
            >
              <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{c.name}</span>
              <span style={{ fontSize: 11, color: "var(--text-muted)", flexShrink: 0 }}>
                {!c.enabled ? "未启用" : c.isLocal ? "本机" : c.hasApiKey ? "已存" : "缺Key"}
              </span>
            </button>
          ))}
          {selectedId === "new" ? (
            <div
              className="v-ghost-btn"
              data-active="true"
              style={{ justifyContent: "flex-start", padding: "7px 10px", fontSize: 13 }}
            >
              + 新建连接
            </div>
          ) : null}
        </div>

        <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
          {selectedId === "new" ? (
            <div style={{ display: "flex", flexWrap: "wrap", gap: 4 }}>
              {VENDOR_PRESET_LIST.map((preset) => (
                <button
                  key={preset.id}
                  type="button"
                  className="v-ghost-btn"
                  data-active={presetId === preset.id ? "true" : "false"}
                  style={{ padding: "4px 9px", fontSize: 12 }}
                  onClick={() => startNewWithPreset(preset.id)}
                >
                  {preset.displayName}
                </button>
              ))}
            </div>
          ) : null}

          <div className="v-grouped-panel">
            <div className="v-grouped-row">
              <div>
                <div style={{ fontSize: 13, fontWeight: 500 }}>启用此模型连接</div>
                <div style={{ fontSize: 11.5, color: "var(--text-muted)" }}>
                  关闭时不会出现在对话底部切换列表，也不会自动探测本机端口
                </div>
              </div>
              <button
                type="button"
                role="switch"
                aria-label="启用此模型连接"
                aria-checked={enabled}
                className="v-switch"
                data-checked={enabled ? "true" : "false"}
                onClick={() => {
                  const nextVal = !enabled;
                  setEnabled(nextVal);
                  if (existing && name.trim() && baseUrl.trim()) {
                    void handleSave(nextVal);
                  }
                }}
              >
                <span className="v-switch-thumb" />
              </button>
            </div>

            <label className="v-grouped-row">
              <span className="v-grouped-label">连接名称</span>
              <input className="v-row-input" value={name} onChange={(e) => setName(e.target.value)} />
            </label>

            <div className="v-grouped-row">
              <span className="v-grouped-label">通信协议</span>
              <div className="v-segmented" role="group" aria-label="通信协议">
                {(Object.keys(PROTOCOL_LABELS) as ProviderProtocol[]).map((p) => (
                  <button
                    key={p}
                    type="button"
                    className="v-segmented-item"
                    style={{ padding: "3px 9px", fontSize: 12 }}
                    data-active={protocol === p ? "true" : "false"}
                    onClick={() => setProtocol(p)}
                  >
                    {p === "openai-chat" ? "OpenAI" : p === "anthropic" ? "Claude" : "Gemini"}
                  </button>
                ))}
              </div>
            </div>

            <label className="v-grouped-row">
              <span className="v-grouped-label">接口地址</span>
              <input
                className="v-row-input"
                style={{ fontFamily: "ui-monospace, SF Mono, Menlo, monospace", fontSize: 12 }}
                value={baseUrl}
                placeholder="https://api.deepseek.com"
                onChange={(e) => setBaseUrl(e.target.value)}
              />
            </label>

            {requiresApiKey ? (
              <div className="v-grouped-row">
                <span className="v-grouped-label">API Key</span>
                <input
                  type="password"
                  autoComplete="off"
                  spellCheck={false}
                  className="v-row-input"
                  value={apiKeyInput}
                  placeholder={existing?.hasApiKey ? "已存钥匙串（留空不变）" : "请输入 API Key（官方多为 sk- 开头）"}
                  onChange={(e) => setApiKeyInput(e.target.value)}
                />
                {existing?.hasApiKey ? (
                  <button
                    type="button"
                    className="v-ghost-btn"
                    style={{ padding: "2px 7px", fontSize: 11.5, color: "var(--danger)", flexShrink: 0 }}
                    onClick={() => void handleClearKey()}
                  >
                    清除
                  </button>
                ) : null}
              </div>
            ) : (
              <div className="v-grouped-row">
                <span className="v-grouped-label">本地服务</span>
                <span style={{ fontSize: 12, color: "var(--text-muted)" }}>免密钥 / 仅探测外部在线状态</span>
              </div>
            )}

            <label className="v-grouped-row">
              <span className="v-grouped-label">模型列表</span>
              <input
                className="v-row-input"
                value={modelsText}
                placeholder="deepseek-flash, deepseek-v4-pro"
                onChange={(e) => setModelsText(e.target.value)}
              />
            </label>

            <div className="v-grouped-row" style={{ alignItems: "center" }}>
              <span className="v-grouped-label">思考档位</span>
              <div style={{ display: "flex", flexWrap: "wrap", justifyContent: "flex-end", gap: 2 }}>
                {REASONING_EFFORTS.map((ef) => (
                  <button
                    key={ef}
                    type="button"
                    className="v-ghost-btn"
                    data-active={supportedEfforts.includes(ef) ? "true" : "false"}
                    style={{ padding: "2.5px 7px", fontSize: 11.5, borderRadius: 6.5 }}
                    onClick={() => toggleEffort(ef)}
                  >
                    {REASONING_EFFORT_LABELS[ef]}
                  </button>
                ))}
              </div>
            </div>
          </div>

          {errorText ? <div style={{ fontSize: 12.5, color: "var(--danger)" }}>{errorText}</div> : null}

          {testResult ? (
            <div
              className="v-tabular"
              style={{
                display: "flex",
                flexWrap: "wrap",
                gap: 10,
                fontSize: 12.5,
                color: testResult.ok ? "var(--success)" : "var(--danger)",
              }}
            >
              <span>{testResult.message}</span>
              {testResult.latencyMs > 0 ? <span>{testResult.latencyMs}ms</span> : null}
              {testResult.detectedWindowTokens ? (
                <span>上下文 {testResult.detectedWindowTokens.toLocaleString()} tokens</span>
              ) : null}
            </div>
          ) : null}

          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", paddingTop: 2 }}>
            <div>
              {existing && connections.length > 1 ? (
                <button
                  type="button"
                  className="v-ghost-btn"
                  style={{ padding: "6px 10px", fontSize: 12.5, color: "var(--danger)" }}
                  onClick={() => void handleDelete()}
                >
                  删除连接
                </button>
              ) : null}
            </div>
            <div style={{ display: "flex", gap: 8 }}>
              <button
                type="button"
                className="v-ghost-btn"
                disabled={testing}
                style={{ padding: "6px 12px", fontSize: 13 }}
                onClick={() => void handleTest()}
              >
                {testing ? "测试中…" : "测试连接"}
              </button>
              <button
                type="button"
                className="v-primary-btn"
                disabled={saving}
                onClick={() => void handleSave()}
              >
                {saving ? "保存中…" : "保存"}
              </button>
            </div>
          </div>
        </div>
      </div>
    </section>
  );
};
