import React, { useEffect, useState } from "react";
import {
  PROTOCOL_LABELS,
  REASONING_EFFORTS,
  REASONING_EFFORT_LABELS,
  VENDOR_PRESETS,
  VENDOR_PRESET_LIST,
  type ModelDescriptor,
  type ProviderProtocol,
  type ReasoningEffort,
  type VendorPresetId,
} from "../../shared/model-presets";
import {
  PERMISSION_MODES,
  PERMISSION_MODE_DESCRIPTIONS,
  PERMISSION_MODE_LABELS,
  type AppSettings,
  type ConnectionConfig,
  type ConnectionSaveInput,
  type ConnectionTestResult,
  type PermissionMode,
  type ThemeMode,
} from "../../shared/protocol";
import { FullAccessConfirmModal } from "./FullAccessConfirmModal";
import { CloseIcon, PlusIcon } from "./Icons";

interface SettingsModalProps {
  open: boolean;
  settings: AppSettings;
  connections: ConnectionConfig[];
  onClose: () => void;
  onUpdateTheme: (mode: ThemeMode) => Promise<void>;
  onUpdateDefaultPermission: (mode: PermissionMode) => Promise<void>;
  onSaveConnection: (input: ConnectionSaveInput) => Promise<void>;
  onDeleteConnection: (id: string) => Promise<void>;
  onTestConnection: (params: { id?: string; draft?: ConnectionSaveInput }) => Promise<ConnectionTestResult>;
}

const THEME_OPTIONS: Array<{ id: ThemeMode; label: string }> = [
  { id: "light", label: "浅色" },
  { id: "dark", label: "深色" },
  { id: "system", label: "跟随系统" },
];

export const SettingsModal: React.FC<SettingsModalProps> = ({
  open,
  settings,
  connections,
  onClose,
  onUpdateTheme,
  onUpdateDefaultPermission,
  onSaveConnection,
  onDeleteConnection,
  onTestConnection,
}) => {
  const [selectedId, setSelectedId] = useState<string | "new">(connections[0]?.id ?? "new");
  const [presetId, setPresetId] = useState<VendorPresetId>("local-qwen4");
  const [protocol, setProtocol] = useState<ProviderProtocol>("openai-chat");
  const [name, setName] = useState("");
  const [baseUrl, setBaseUrl] = useState("");
  const [requiresApiKey, setRequiresApiKey] = useState(false);
  const [apiKeyInput, setApiKeyInput] = useState("");
  const [modelsText, setModelsText] = useState("");
  const [supportedEfforts, setSupportedEfforts] = useState<ReasoningEffort[]>(["low", "high"]);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<ConnectionTestResult | null>(null);
  const [errorText, setErrorText] = useState<string | null>(null);
  const [confirmingFullAccess, setConfirmingFullAccess] = useState(false);

  const loadFromConnection = (conn: ConnectionConfig) => {
    setSelectedId(conn.id);
    setPresetId(conn.presetId);
    setProtocol(conn.protocol);
    setName(conn.name);
    setBaseUrl(conn.baseUrl);
    setRequiresApiKey(conn.requiresApiKey);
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
    setApiKeyInput("");
    setModelsText(preset.defaultModels.map((m) => m.id).join(", "));
    setSupportedEfforts(preset.defaultModels[0]?.supportedEfforts ?? ["low", "high"]);
    setTestResult(null);
    setErrorText(null);
  };

  useEffect(() => {
    if (!open) return;
    if (selectedId === "new") return;
    const matched = connections.find((c) => c.id === selectedId) ?? connections[0];
    if (matched) loadFromConnection(matched);
    else startNewWithPreset("deepseek");
  }, [open]);

  if (!open) return null;

  const existing = selectedId !== "new" ? connections.find((c) => c.id === selectedId) : undefined;

  const buildDraft = (): ConnectionSaveInput => {
    const preset = VENDOR_PRESETS[presetId];
    const ids = modelsText
      .split(/[,，\n]/u)
      .map((s) => s.trim())
      .filter(Boolean);
    const uniqueIds = [...new Set(ids)];
    const models: ModelDescriptor[] = (uniqueIds.length ? uniqueIds : [preset.defaultModelId]).map((id) => {
      const fromExisting = existing?.models.find((m) => m.id === id);
      const fromPreset = preset.defaultModels.find((m) => m.id === id);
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
      ...(apiKeyInput.trim() ? { apiKey: apiKeyInput.trim() } : {}),
    };
  };

  const toggleEffort = (ef: ReasoningEffort) => {
    setSupportedEfforts((prev) => {
      const next = prev.includes(ef) ? prev.filter((x) => x !== ef) : [...prev, ef];
      return REASONING_EFFORTS.filter((e) => next.includes(e));
    });
  };

  const handleSave = async () => {
    setSaving(true);
    setErrorText(null);
    try {
      await onSaveConnection(buildDraft());
      setApiKeyInput("");
      setTestResult({ ok: true, latencyMs: 0, message: "连接配置已保存" });
    } catch (err) {
      setErrorText(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  const handleClearKey = async () => {
    if (!existing) return;
    setSaving(true);
    setErrorText(null);
    try {
      await onSaveConnection({ ...buildDraft(), clearApiKey: true });
      setTestResult({ ok: true, latencyMs: 0, message: "已从 macOS 钥匙串清除密钥" });
    } catch (err) {
      setErrorText(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  const handleTest = async () => {
    setTesting(true);
    setErrorText(null);
    setTestResult(null);
    try {
      const res = await onTestConnection({ id: existing?.id, draft: buildDraft() });
      setTestResult(res);
    } catch (err) {
      setTestResult({ ok: false, latencyMs: 0, message: err instanceof Error ? err.message : String(err) });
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
      setErrorText(err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <div className="v-modal-backdrop" onClick={onClose}>
      <div className="v-modal" onClick={(e) => e.stopPropagation()}>
        <div className="v-modal-head">
          <span style={{ fontWeight: 600, fontSize: 15, letterSpacing: "-0.015em" }}>设置</span>
          <button
            type="button"
            className="v-ghost-btn v-icon-btn"
            aria-label="关闭设置"
            onClick={onClose}
          >
            <CloseIcon size={16} />
          </button>
        </div>

        <div className="v-modal-body v-scroll">
          {/* 外观：macOS 分段控制器 */}
          <section style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12 }}>
            <div>
              <div style={{ fontWeight: 500 }}>外观</div>
              <div style={{ fontSize: 12.5, color: "var(--text-muted)" }}>在浅色、深色或跟随系统间切换</div>
            </div>
            <div className="v-segmented" role="group" aria-label="外观模式">
              {THEME_OPTIONS.map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  className="v-segmented-item"
                  data-active={settings.themeMode === opt.id ? "true" : "false"}
                  onClick={() => void onUpdateTheme(opt.id)}
                >
                  {opt.label}
                </button>
              ))}
            </div>
          </section>

          <div style={{ borderTop: "1px solid var(--border-hairline)" }} />

          {/* 新建会话默认访问档位（无“权限”前缀） */}
          <section style={{ display: "flex", flexDirection: "column", gap: 8 }}>
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12 }}>
              <div>
                <div style={{ fontWeight: 500 }}>新对话默认模式</div>
                <div style={{ fontSize: 12.5, color: settings.defaultPermissionMode === "full" ? "var(--danger)" : "var(--text-muted)" }}>
                  {PERMISSION_MODE_DESCRIPTIONS[settings.defaultPermissionMode]}
                </div>
              </div>
              <div className="v-segmented" role="group" aria-label="新对话默认模式">
                {PERMISSION_MODES.map((mode) => (
                  <button
                    key={mode}
                    type="button"
                    className="v-segmented-item"
                    data-active={settings.defaultPermissionMode === mode ? "true" : "false"}
                    data-danger={mode === "full" && settings.defaultPermissionMode === "full" ? "true" : undefined}
                    onClick={() => {
                      if (mode === "full" && settings.defaultPermissionMode !== "full") {
                        setConfirmingFullAccess(true);
                        return;
                      }
                      void onUpdateDefaultPermission(mode);
                    }}
                  >
                    {PERMISSION_MODE_LABELS[mode]}
                  </button>
                ))}
              </div>
            </div>
          </section>

          <div style={{ borderTop: "1px solid var(--border-hairline)" }} />

          {/* 模型协议与分组内嵌表单 */}
          <section style={{ display: "flex", flexDirection: "column", gap: 14 }}>
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
              <div>
                <div style={{ fontWeight: 500 }}>模型连接与协议</div>
                <div style={{ fontSize: 12.5, color: "var(--text-muted)" }}>
                  支持 OpenAI 兼容、Anthropic 与 Gemini；密钥仅存系统钥匙串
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

            <div style={{ display: "grid", gridTemplateColumns: "174px 1fr", gap: 16, alignItems: "start" }}>
              {/* 左侧连接列表 */}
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
                    }}
                    onClick={() => loadFromConnection(c)}
                  >
                    <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{c.name}</span>
                    <span style={{ fontSize: 11, color: "var(--text-muted)" }}>
                      {c.isLocal ? "本机" : c.hasApiKey ? "已存" : "缺Key"}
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

              {/* 右侧 Apple 分组表单 */}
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
                      placeholder="https://api.deepseek.com/v1"
                      onChange={(e) => setBaseUrl(e.target.value)}
                    />
                  </label>

                  {requiresApiKey ? (
                    <div className="v-grouped-row">
                      <span className="v-grouped-label">API Key</span>
                      <input
                        type="password"
                        className="v-row-input"
                        value={apiKeyInput}
                        placeholder={existing?.hasApiKey ? "已存钥匙串（留空不变）" : "请输入 API Key"}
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
                      placeholder="deepseek-chat, deepseek-reasoner"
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

                {errorText ? (
                  <div style={{ fontSize: 12.5, color: "var(--danger)" }}>{errorText}</div>
                ) : null}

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
        </div>
      </div>

      <FullAccessConfirmModal
        open={confirmingFullAccess}
        scopeLabel="所有新建对话的默认模式"
        onCancel={() => setConfirmingFullAccess(false)}
        onConfirm={() => {
          setConfirmingFullAccess(false);
          void onUpdateDefaultPermission("full");
        }}
      />
    </div>
  );
};
