import React, { useCallback, useEffect, useState } from "react";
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
  VATRE_APP_VERSION,
  type AppSettings,
  type AppUpdateCheckResult,
  type ChatFontScale,
  type ConnectionConfig,
  type ConnectionSaveInput,
  type ConnectionTestResult,
  type DiscoveredContextRuleItem,
  type MemoryEntryItem,
  type MemoryEntryType,
  type MemoryScope,
  type ModelCombo,
  type ModelComboSaveInput,
  type PermissionMode,
  type ThemeMode,
  type UsageAnalyticsSummary,
  type UsageRangeKey,
} from "../../shared/protocol";
import { FullAccessConfirmModal } from "./FullAccessConfirmModal";
import {
  ArrowRightMiniIcon,
  ArrowUpCircleIcon,
  ChartBarIcon,
  CheckIcon,
  CloseIcon,
  LinkPlugIcon,
  MemoryBrainIcon,
  PaletteAppearanceIcon,
  PlusIcon,
  RefreshIcon,
  SlidersIcon,
  SplitModelIcon,
  VatreMark,
} from "./Icons";

export type SettingsTab = "general" | "appearance" | "memory" | "combos" | "connections" | "usage";

interface SettingsModalProps {
  open: boolean;
  initialTab?: SettingsTab;
  settings: AppSettings;
  connections: ConnectionConfig[];
  modelCombos: ModelCombo[];
  workspaceDir?: string | null;
  projectId?: string | null;
  onClose: () => void;
  onUpdateTheme: (mode: ThemeMode) => Promise<void>;
  onUpdateDefaultPermission: (mode: PermissionMode) => Promise<void>;
  onUpdateSettings: (patch: Partial<AppSettings>) => Promise<void>;
  onSaveCombo: (input: ModelComboSaveInput) => Promise<ModelCombo>;
  onDeleteCombo: (id: string) => Promise<void>;
  onSaveConnection: (input: ConnectionSaveInput) => Promise<void>;
  onDeleteConnection: (id: string) => Promise<void>;
  onTestConnection: (params: { id?: string; draft?: ConnectionSaveInput }) => Promise<ConnectionTestResult>;
  onQueryUsage: (range: UsageRangeKey) => Promise<UsageAnalyticsSummary>;
  onListMemories: (params: { workspaceDir?: string | null; projectId?: string | null }) => Promise<{
    globalEntries: MemoryEntryItem[];
    projectEntries: MemoryEntryItem[];
    ruleFiles: DiscoveredContextRuleItem[];
    memoryRootDir: string;
    projectMemoryDir: string | null;
  }>;
  onSaveMemory: (params: {
    scope: MemoryScope;
    workspaceDir?: string | null;
    projectId?: string | null;
    slug?: string;
    type: MemoryEntryType;
    name: string;
    description: string;
    content: string;
  }) => Promise<{
    entry: MemoryEntryItem;
    globalEntries: MemoryEntryItem[];
    projectEntries: MemoryEntryItem[];
  }>;
  onDeleteMemory: (params: {
    scope: MemoryScope;
    slug: string;
    workspaceDir?: string | null;
    projectId?: string | null;
  }) => Promise<{
    deletedSlug: string;
    globalEntries: MemoryEntryItem[];
    projectEntries: MemoryEntryItem[];
  }>;
  updateInfo?: AppUpdateCheckResult | null;
  updateChecking?: boolean;
  onCheckUpdate?: (opts?: { simulateVersion?: string; openModal?: boolean }) => Promise<void>;
  onPreviewUpdateAnimation?: () => Promise<void>;
}

const THEME_OPTIONS: Array<{ id: ThemeMode; label: string; desc: string }> = [
  { id: "light", label: "浅色", desc: "温润纸白画布，适于白天阅读推导" },
  { id: "dark", label: "深色", desc: "柔和深灰视窗，夜间专注低眩光" },
  { id: "system", label: "跟随系统", desc: "随 macOS 外观设定自动切换" },
];

const FONT_SCALE_OPTIONS: Array<{ id: ChatFontScale; label: string }> = [
  { id: "compact", label: "紧凑" },
  { id: "default", label: "标准" },
  { id: "comfortable", label: "舒展" },
];

const NAV_TABS: Array<{ id: SettingsTab; label: string; icon: React.ReactNode }> = [
  { id: "general", label: "通用", icon: <SlidersIcon size={14} /> },
  { id: "appearance", label: "外观", icon: <PaletteAppearanceIcon size={14} /> },
  { id: "memory", label: "记忆", icon: <MemoryBrainIcon size={14} /> },
  { id: "combos", label: "规划与执行", icon: <SplitModelIcon size={14} /> },
  { id: "connections", label: "模型连接", icon: <LinkPlugIcon size={14} /> },
  { id: "usage", label: "用量与 Token", icon: <ChartBarIcon size={14} /> },
];

const USAGE_RANGES: Array<{ id: UsageRangeKey; label: string }> = [
  { id: "1d", label: "今日" },
  { id: "7d", label: "近 7 天" },
  { id: "30d", label: "近 30 天" },
  { id: "all", label: "全部" },
];

const PHASE_LABELS: Record<"single" | "plan" | "execute", string> = {
  single: "单模型直答",
  plan: "规划阶段",
  execute: "执行阶段",
};

function formatCompactTokens(val: number): string {
  if (val >= 1_000_000) return `${(val / 1_000_000).toFixed(2)}M`;
  if (val >= 10_000) return `${(val / 1_000).toFixed(1)}K`;
  return val.toLocaleString();
}

const OrchestrationModelRow: React.FC<{
  label: string;
  connections: ConnectionConfig[];
  connectionId: string;
  modelId: string;
  effort: ReasoningEffort;
  dimmed?: boolean;
  onChange: (nextConnId: string, nextModelId: string, nextEffort: ReasoningEffort) => void;
}> = ({ label, connections, connectionId, modelId, effort, dimmed, onChange }) => {
  const activeConn = connections.find((c) => c.id === connectionId) ?? connections[0];
  const activeModel = activeConn?.models.find((m) => m.id === modelId) ?? activeConn?.models[0];
  const supportedEfforts = activeModel?.supportedEfforts ?? ["low"];
  const currentValue = activeConn && activeModel ? `${activeConn.id}::${activeModel.id}` : "";
  const activeEffort = supportedEfforts.includes(effort) ? effort : supportedEfforts[0];

  return (
    <div className="v-grouped-row" style={{ opacity: dimmed ? 0.58 : 1, transition: "opacity 160ms ease" }}>
      <span className="v-grouped-label">{label}</span>
      <div className="v-orchestration-controls">
        <select
          className="v-select-inline"
          aria-label={label}
          value={currentValue}
          onChange={(e) => {
            const [nextCid, nextMid] = e.target.value.split("::");
            const conn = connections.find((c) => c.id === nextCid);
            const model = conn?.models.find((m) => m.id === nextMid);
            if (!conn || !model) return;
            const nextEffort = model.supportedEfforts.includes(effort)
              ? effort
              : model.supportedEfforts[0];
            onChange(conn.id, model.id, nextEffort);
          }}
        >
          {connections.map((conn) => (
            <optgroup key={conn.id} label={conn.name}>
              {conn.models.map((m) => (
                <option key={`${conn.id}::${m.id}`} value={`${conn.id}::${m.id}`}>
                  {m.label}
                </option>
              ))}
            </optgroup>
          ))}
        </select>

        <select
          className="v-select-inline v-select-effort"
          aria-label={`${label}思考强度`}
          value={activeEffort}
          onChange={(e) => {
            if (!activeConn || !activeModel) return;
            onChange(activeConn.id, activeModel.id, e.target.value as ReasoningEffort);
          }}
        >
          {supportedEfforts.map((ef) => (
            <option key={ef} value={ef}>
              {REASONING_EFFORT_LABELS[ef]}
            </option>
          ))}
        </select>
      </div>
    </div>
  );
};

export const SettingsModal: React.FC<SettingsModalProps> = ({
  open,
  initialTab = "general",
  settings,
  connections,
  modelCombos,
  workspaceDir,
  projectId,
  onClose,
  onUpdateTheme,
  onUpdateDefaultPermission,
  onUpdateSettings,
  onSaveCombo,
  onDeleteCombo,
  onSaveConnection,
  onDeleteConnection,
  onTestConnection,
  onQueryUsage,
  onListMemories,
  onSaveMemory,
  onDeleteMemory,
  updateInfo = null,
  updateChecking = false,
  onCheckUpdate,
  onPreviewUpdateAnimation,
}) => {
  const [activeTab, setActiveTab] = useState<SettingsTab>(initialTab);
  const [repoDraft, setRepoDraft] = useState(settings.updateRepo || "Viniper-Chu/vatre");

  useEffect(() => {
    setRepoDraft(settings.updateRepo || "Viniper-Chu/vatre");
  }, [settings.updateRepo]);

  // 规划与执行自定义组合编辑态
  const [comboSelectedId, setComboSelectedId] = useState<string | "new">(
    modelCombos[0]?.id ?? "new",
  );
  const [comboName, setComboName] = useState("");
  const [comboPlannerConnId, setComboPlannerConnId] = useState(settings.defaultPlannerConnectionId);
  const [comboPlannerModelId, setComboPlannerModelId] = useState(settings.defaultPlannerModelId);
  const [comboPlannerEffort, setComboPlannerEffort] = useState<ReasoningEffort>(settings.defaultPlannerEffort);
  const [comboExecutorConnId, setComboExecutorConnId] = useState(settings.defaultExecutorConnectionId);
  const [comboExecutorModelId, setComboExecutorModelId] = useState(settings.defaultExecutorModelId);
  const [comboExecutorEffort, setComboExecutorEffort] = useState<ReasoningEffort>(settings.defaultExecutorEffort);
  const [comboSetAsDefault, setComboSetAsDefault] = useState(false);
  const [comboSaving, setComboSaving] = useState(false);
  const [comboError, setComboError] = useState<string | null>(null);
  const [comboNotice, setComboNotice] = useState<string | null>(null);
  const [comboConfirmDelete, setComboConfirmDelete] = useState(false);

  // 连接管理表单态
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

  // 用量统计状态
  const [usageRange, setUsageRange] = useState<UsageRangeKey>("7d");
  const [usageData, setUsageData] = useState<UsageAnalyticsSummary | null>(null);
  const [usageLoading, setUsageLoading] = useState(false);

  // Claude Code 式分层记忆管理状态
  const [memoryScope, setMemoryScope] = useState<MemoryScope>("global");
  const [globalMemories, setGlobalMemories] = useState<MemoryEntryItem[]>([]);
  const [projectMemories, setProjectMemories] = useState<MemoryEntryItem[]>([]);
  const [ruleFiles, setRuleFiles] = useState<DiscoveredContextRuleItem[]>([]);
  const [memoryLoading, setMemoryLoading] = useState(false);
  const [memType, setMemType] = useState<MemoryEntryType>("feedback");
  const [memSlug, setMemSlug] = useState("");
  const [memName, setMemName] = useState("");
  const [memDesc, setMemDesc] = useState("");
  const [memContent, setMemContent] = useState("");
  const [memNotice, setMemNotice] = useState<string | null>(null);
  const [memSaving, setMemSaving] = useState(false);

  const refreshMemories = useCallback(async () => {
    setMemoryLoading(true);
    try {
      const res = await onListMemories({ workspaceDir, projectId });
      setGlobalMemories(res.globalEntries);
      setProjectMemories(res.projectEntries);
      setRuleFiles(res.ruleFiles);
    } finally {
      setMemoryLoading(false);
    }
  }, [onListMemories, projectId, workspaceDir]);

  useEffect(() => {
    if (open && activeTab === "memory") {
      void refreshMemories();
    }
  }, [activeTab, open, refreshMemories]);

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

  const fetchUsage = useCallback(
    async (range: UsageRangeKey) => {
      setUsageLoading(true);
      try {
        const res = await onQueryUsage(range);
        setUsageData(res);
      } finally {
        setUsageLoading(false);
      }
    },
    [onQueryUsage],
  );

  const loadCombo = useCallback(
    (combo: ModelCombo) => {
      setComboSelectedId(combo.id);
      setComboName(combo.name);
      setComboPlannerConnId(combo.plannerConnectionId);
      setComboPlannerModelId(combo.plannerModelId);
      setComboPlannerEffort(combo.plannerEffort);
      setComboExecutorConnId(combo.executorConnectionId);
      setComboExecutorModelId(combo.executorModelId);
      setComboExecutorEffort(combo.executorEffort);
      setComboSetAsDefault(settings.defaultComboId === combo.id);
      setComboError(null);
      setComboNotice(null);
      setComboConfirmDelete(false);
    },
    [settings.defaultComboId],
  );

  const startNewCombo = useCallback(() => {
    setComboSelectedId("new");
    setComboName("");
    setComboPlannerConnId(settings.defaultPlannerConnectionId);
    setComboPlannerModelId(settings.defaultPlannerModelId);
    setComboPlannerEffort(settings.defaultPlannerEffort);
    setComboExecutorConnId(settings.defaultExecutorConnectionId);
    setComboExecutorModelId(settings.defaultExecutorModelId);
    setComboExecutorEffort(settings.defaultExecutorEffort);
    setComboSetAsDefault(modelCombos.length === 0);
    setComboError(null);
    setComboNotice(null);
    setComboConfirmDelete(false);
  }, [modelCombos.length, settings]);

  useEffect(() => {
    if (!open) return;
    setActiveTab(initialTab);
    if (selectedId !== "new") {
      const matched = connections.find((c) => c.id === selectedId) ?? connections[0];
      if (matched) loadFromConnection(matched);
      else startNewWithPreset("deepseek");
    }
    if (comboSelectedId !== "new") {
      const matchedCombo = modelCombos.find((c) => c.id === comboSelectedId) ?? modelCombos[0];
      if (matchedCombo) loadCombo(matchedCombo);
      else startNewCombo();
    }
  }, [open, initialTab]);

  const handleSaveCombo = async () => {
    const trimmed = comboName.trim();
    if (!trimmed) {
      setComboError("请填写组合名称，便于在输入框直接识别选用");
      return;
    }
    setComboSaving(true);
    setComboError(null);
    setComboNotice(null);
    try {
      const saved = await onSaveCombo({
        id: comboSelectedId === "new" ? undefined : comboSelectedId,
        name: trimmed,
        plannerConnectionId: comboPlannerConnId,
        plannerModelId: comboPlannerModelId,
        plannerEffort: comboPlannerEffort,
        executorConnectionId: comboExecutorConnId,
        executorModelId: comboExecutorModelId,
        executorEffort: comboExecutorEffort,
        setAsDefault: comboSetAsDefault,
      });
      setComboSelectedId(saved.id);
      setComboName(saved.name);
      setComboNotice("已保存并同步对应会话");
      setComboConfirmDelete(false);
    } catch (err) {
      setComboError(err instanceof Error ? err.message : "保存失败");
    } finally {
      setComboSaving(false);
    }
  };

  const handleDeleteCombo = async () => {
    if (comboSelectedId === "new") return;
    const targetId = comboSelectedId;
    await onDeleteCombo(targetId);
    const remaining = modelCombos.filter((c) => c.id !== targetId);
    if (remaining[0]) loadCombo(remaining[0]);
    else startNewCombo();
  };

  useEffect(() => {
    if (open && activeTab === "usage") {
      void fetchUsage(usageRange);
    }
  }, [open, activeTab, usageRange, fetchUsage]);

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

  const bucketMaxTotal = usageData
    ? Math.max(
        1,
        ...usageData.buckets.map((b) => b.uncachedInputTokens + b.cacheReadTokens + b.outputTokens),
      )
    : 1;
  const maxModelTotal = usageData?.byModel[0]?.totalTokens || 1;

  return (
    <div className="v-modal-backdrop" onClick={onClose}>
      <div className="v-modal v-modal-settings" onClick={(e) => e.stopPropagation()}>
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

        <div className="v-settings-shell">
          <nav className="v-settings-nav" aria-label="设置分类">
            {NAV_TABS.map((tab) => (
              <button
                key={tab.id}
                type="button"
                className="v-ghost-btn v-settings-nav-btn"
                data-active={activeTab === tab.id ? "true" : "false"}
                onClick={() => setActiveTab(tab.id)}
              >
                {tab.icon}
                <span>{tab.label}</span>
              </button>
            ))}
          </nav>

          <div className="v-settings-pane v-scroll">
            {activeTab === "general" ? (
              <>
                <section style={{ display: "flex", flexDirection: "column", gap: 10 }}>
                  <div className="v-grouped-panel">
                    <div className="v-grouped-row">
                      <div style={{ display: "flex", alignItems: "center", gap: 10, minWidth: 0 }}>
                        <span style={{ color: "var(--accent)", display: "inline-flex", flexShrink: 0 }}>
                          <VatreMark size={24} animated={Boolean(updateInfo?.hasUpdate)} />
                        </span>
                        <div style={{ minWidth: 0 }}>
                          <div style={{ display: "flex", alignItems: "center", gap: 7, flexWrap: "wrap" }}>
                            <span style={{ fontWeight: 600 }}>Vatre Desktop</span>
                            <span className="v-update-ver-pill v-tabular">v{VATRE_APP_VERSION}</span>
                          </div>
                          <div style={{ fontSize: 12, color: "var(--text-muted)", marginTop: 2 }}>
                            {updateInfo?.statusText || `当前版本 v${VATRE_APP_VERSION}，支持 GitHub Releases 检查更新`}
                          </div>
                        </div>
                      </div>
                      <div style={{ display: "flex", alignItems: "center", gap: 6, flexShrink: 0 }}>
                        {onPreviewUpdateAnimation ? (
                          <button
                            type="button"
                            className="v-ghost-btn"
                            style={{ padding: "5px 9px", fontSize: 12 }}
                            onClick={() => void onPreviewUpdateAnimation()}
                          >
                            预览更新动画
                          </button>
                        ) : null}
                        {onCheckUpdate ? (
                          <button
                            type="button"
                            className="v-primary-btn"
                            style={{ padding: "5px 11px", fontSize: 12, display: "inline-flex", alignItems: "center", gap: 5 }}
                            disabled={updateChecking}
                            onClick={() => void onCheckUpdate({ openModal: true })}
                          >
                            <ArrowUpCircleIcon size={13} />
                            <span>{updateChecking ? "检查中…" : "检查更新"}</span>
                          </button>
                        ) : null}
                      </div>
                    </div>

                    <div className="v-grouped-row">
                      <div>
                        <div style={{ fontWeight: 500, fontSize: 13 }}>GitHub 发布仓库</div>
                        <div style={{ fontSize: 12, color: "var(--text-muted)" }}>
                          用于检查 Release 新版本与下载 Apple Silicon 签名包（owner/repo）
                        </div>
                      </div>
                      <input
                        className="v-input"
                        style={{ width: 200, fontSize: 12.5 }}
                        aria-label="GitHub 发布仓库"
                        placeholder="Viniper-Chu/vatre"
                        value={repoDraft}
                        onChange={(e) => setRepoDraft(e.target.value)}
                        onBlur={() => {
                          const clean = repoDraft.trim() || "Viniper-Chu/vatre";
                          if (clean !== settings.updateRepo) {
                            void onUpdateSettings({ updateRepo: clean });
                          }
                        }}
                        onKeyDown={(e) => {
                          if (e.key === "Enter") {
                            const clean = repoDraft.trim() || "Viniper-Chu/vatre";
                            if (clean !== settings.updateRepo) {
                              void onUpdateSettings({ updateRepo: clean });
                            }
                          }
                        }}
                      />
                    </div>
                  </div>
                </section>

                <div style={{ borderTop: "1px solid var(--border-hairline)" }} />

                <section style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                  <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12 }}>
                    <div>
                      <div style={{ fontWeight: 500 }}>新对话默认模式</div>
                      <div
                        style={{
                          fontSize: 12.5,
                          color: settings.defaultPermissionMode === "full" ? "var(--danger)" : "var(--text-muted)",
                        }}
                      >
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

                <section style={{ display: "flex", flexDirection: "column", gap: 10 }}>
                  <div className="v-grouped-panel">
                    <div className="v-grouped-row">
                      <div>
                        <div style={{ fontWeight: 500 }}>默认启用规划与执行</div>
                        <div style={{ fontSize: 12, color: "var(--text-muted)" }}>
                          开启后新对话自动使用默认自定义组合，关闭则以单模型直答发起
                        </div>
                      </div>
                      <button
                        type="button"
                        role="switch"
                        aria-label="默认启用规划与执行"
                        aria-checked={settings.defaultDualModelEnabled}
                        className="v-switch"
                        data-checked={settings.defaultDualModelEnabled ? "true" : "false"}
                        onClick={() => {
                          const nextEnabled = !settings.defaultDualModelEnabled;
                          const nextDefaultId =
                            nextEnabled && !settings.defaultComboId && modelCombos[0]
                              ? modelCombos[0].id
                              : settings.defaultComboId;
                          void onUpdateSettings({
                            defaultDualModelEnabled: nextEnabled,
                            defaultComboId: nextDefaultId,
                          });
                        }}
                      >
                        <span className="v-switch-thumb" />
                      </button>
                    </div>
                    <div className="v-grouped-row">
                      <div>
                        <div style={{ fontWeight: 500, fontSize: 13 }}>当前默认组合</div>
                        <div style={{ fontSize: 12, color: "var(--text-muted)" }}>
                          {settings.defaultDualModelEnabled
                            ? modelCombos.find((c) => c.id === settings.defaultComboId)?.name ??
                              "未指定组合（可在“规划与执行”页创建并命名）"
                            : "已设为单模型直答（在下方输入框仍可随时按组合名称切换）"}
                        </div>
                      </div>
                      <button
                        type="button"
                        className="v-ghost-btn"
                        style={{ padding: "5px 10px", fontSize: 12.5, color: "var(--accent)" }}
                        onClick={() => setActiveTab("combos")}
                      >
                        <span>管理组合</span>
                        <ArrowRightMiniIcon size={12} />
                      </button>
                    </div>
                  </div>
                </section>
              </>
            ) : null}

            {activeTab === "appearance" ? (
              <section style={{ display: "flex", flexDirection: "column", gap: 16 }}>
                <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
                  <div>
                    <div style={{ fontWeight: 500 }}>主题外观</div>
                    <div style={{ fontSize: 12.5, color: "var(--text-muted)" }}>
                      选择贴合当前光线环境的工作台色彩与明暗对比
                    </div>
                  </div>
                  <div className="v-theme-cards" role="radiogroup" aria-label="主题外观">
                    {THEME_OPTIONS.map((opt) => {
                      const active = settings.themeMode === opt.id;
                      return (
                        <button
                          key={opt.id}
                          type="button"
                          role="radio"
                          aria-checked={active}
                          className="v-theme-card"
                          data-theme-preview={opt.id}
                          data-active={active ? "true" : "false"}
                          onClick={() => void onUpdateTheme(opt.id)}
                        >
                          <div className="v-theme-preview-box" aria-hidden="true">
                            <span className="v-theme-preview-sidebar" />
                            <span className="v-theme-preview-stage">
                              <span className="v-theme-preview-line is-short" />
                              <span className="v-theme-preview-line is-accent" />
                            </span>
                          </div>
                          <div className="v-theme-card-meta">
                            <span style={{ fontWeight: active ? 600 : 500, fontSize: 13 }}>{opt.label}</span>
                            <span style={{ fontSize: 11.5, color: "var(--text-muted)", textAlign: "left" }}>
                              {opt.desc}
                            </span>
                          </div>
                        </button>
                      );
                    })}
                  </div>
                </div>

                <div style={{ borderTop: "1px solid var(--border-hairline)" }} />

                <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12 }}>
                  <div>
                    <div style={{ fontWeight: 500 }}>对话阅读字号与密度</div>
                    <div style={{ fontSize: 12.5, color: "var(--text-muted)" }}>
                      统一调节消息正文、数学公式周围文字与思考轨迹字号
                    </div>
                  </div>
                  <div className="v-segmented" role="group" aria-label="对话字号">
                    {FONT_SCALE_OPTIONS.map((opt) => (
                      <button
                        key={opt.id}
                        type="button"
                        className="v-segmented-item"
                        data-active={settings.fontScale === opt.id ? "true" : "false"}
                        onClick={() => void onUpdateSettings({ fontScale: opt.id })}
                      >
                        {opt.label}
                      </button>
                    ))}
                  </div>
                </div>
              </section>
            ) : null}

            {activeTab === "memory" ? (
              <section style={{ display: "flex", flexDirection: "column", gap: 14 }}>
                <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10 }}>
                  <div>
                    <div style={{ fontWeight: 500 }}>分层记忆与规则系统</div>
                    <div style={{ fontSize: 12.5, color: "var(--text-muted)" }}>
                      自动发现祖先/项目 AGENT.md，并维护全局/项目 MEMORY.md 长期主题档案
                    </div>
                  </div>
                  <button
                    type="button"
                    className="v-ghost-btn"
                    style={{ padding: "4px 9px", fontSize: 12 }}
                    disabled={memoryLoading}
                    onClick={() => void refreshMemories()}
                  >
                    <RefreshIcon size={13} />
                    <span>刷新</span>
                  </button>
                </div>

                {/* 1. 已发现 AGENT.md 规则层次 */}
                <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                  <div style={{ fontSize: 12.5, fontWeight: 500 }}>已注入上下文规范文件（{ruleFiles.length}）</div>
                  {ruleFiles.length > 0 ? (
                    <div className="v-grouped-panel">
                      {ruleFiles.map((rf) => (
                        <div key={rf.filePath} className="v-grouped-row">
                          <div style={{ minWidth: 0 }}>
                            <div style={{ fontSize: 13, fontWeight: 500 }}>{rf.label}</div>
                            <div style={{ fontSize: 11.5, color: "var(--text-muted)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                              {rf.filePath}
                            </div>
                          </div>
                          <span className="v-usage-conn-tag v-tabular">{rf.charCount} 字</span>
                        </div>
                      ))}
                    </div>
                  ) : (
                    <div className="v-grouped-panel" style={{ padding: "12px 14px", fontSize: 12.5, color: "var(--text-muted)" }}>
                      暂未检测到 ~/.vatre/AGENT.md 或工作区 AGENT.md 规范文件
                    </div>
                  )}
                </div>

                {/* 2. 全局 / 当前项目记忆条目 */}
                <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
                  <div className="v-segmented" role="group" aria-label="记忆作用域">
                    <button
                      type="button"
                      className="v-segmented-item"
                      data-active={memoryScope === "global" ? "true" : "false"}
                      onClick={() => setMemoryScope("global")}
                    >
                      全局记忆 ({globalMemories.length})
                    </button>
                    <button
                      type="button"
                      className="v-segmented-item"
                      data-active={memoryScope === "project" ? "true" : "false"}
                      onClick={() => setMemoryScope("project")}
                    >
                      项目记忆 ({projectMemories.length})
                    </button>
                  </div>
                  <button
                    type="button"
                    className="v-ghost-btn"
                    style={{ padding: "4px 9px", fontSize: 12, color: "var(--accent)" }}
                    onClick={() => {
                      setMemSlug("");
                      setMemName("");
                      setMemDesc("");
                      setMemContent("");
                      setMemNotice(null);
                    }}
                  >
                    <PlusIcon size={13} />
                    <span>新增条目</span>
                  </button>
                </div>

                <div style={{ display: "grid", gridTemplateColumns: "210px 1fr", gap: 12, alignItems: "start" }}>
                  <div className="v-memory-list v-scroll">
                    {(memoryScope === "global" ? globalMemories : projectMemories).length === 0 ? (
                      <div style={{ padding: "14px 10px", fontSize: 12, color: "var(--text-muted)" }}>
                        当前作用域暂无记忆条目
                      </div>
                    ) : (
                      (memoryScope === "global" ? globalMemories : projectMemories).map((item) => (
                        <div key={item.id} className="v-memory-item" data-active={memSlug === item.slug ? "true" : "false"}>
                          <button
                            type="button"
                            className="v-ghost-btn v-memory-pick"
                            onClick={() => {
                              setMemSlug(item.slug);
                              setMemType(item.type);
                              setMemName(item.name);
                              setMemDesc(item.description);
                              setMemContent(item.content);
                              setMemNotice(null);
                            }}
                          >
                            <span style={{ fontWeight: 500, fontSize: 12.5 }}>{item.name}</span>
                            <span style={{ fontSize: 11, color: "var(--text-muted)" }}>
                              [{item.type}] {item.description}
                            </span>
                          </button>
                          <button
                            type="button"
                            className="v-ghost-btn v-icon-btn"
                            style={{ width: 22, height: 22 }}
                            data-tip="删除此记忆"
                            aria-label="删除记忆"
                            onClick={async () => {
                              const next = await onDeleteMemory({
                                scope: item.scope,
                                slug: item.slug,
                                workspaceDir,
                                projectId,
                              });
                              setGlobalMemories(next.globalEntries);
                              setProjectMemories(next.projectEntries);
                              if (memSlug === item.slug) {
                                setMemSlug("");
                                setMemName("");
                                setMemDesc("");
                                setMemContent("");
                              }
                            }}
                          >
                            <CloseIcon size={11} />
                          </button>
                        </div>
                      ))
                    )}
                  </div>

                  <div className="v-grouped-panel" style={{ padding: 12, display: "flex", flexDirection: "column", gap: 9 }}>
                    <div style={{ display: "grid", gridTemplateColumns: "1fr 120px", gap: 8 }}>
                      <input
                        className="v-input"
                        placeholder="记忆标题（例如：数学解答格式偏好）"
                        value={memName}
                        onChange={(e) => setMemName(e.target.value)}
                      />
                      <select
                        className="v-select-inline"
                        value={memType}
                        onChange={(e) => setMemType(e.target.value as MemoryEntryType)}
                      >
                        <option value="feedback">feedback 纠偏</option>
                        <option value="user">user 习惯</option>
                        <option value="project">project 项目</option>
                        <option value="reference">reference 参考</option>
                      </select>
                    </div>
                    <input
                      className="v-input"
                      placeholder="一行索引说明（供 MEMORY.md 快速召回）"
                      value={memDesc}
                      onChange={(e) => setMemDesc(e.target.value)}
                    />
                    <textarea
                      className="v-textarea"
                      style={{ minHeight: 96, border: "1px solid var(--border-hairline)", borderRadius: 8, padding: 8, fontSize: 13 }}
                      placeholder="记忆详细正文（Markdown）…"
                      value={memContent}
                      onChange={(e) => setMemContent(e.target.value)}
                    />
                    <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                      <span style={{ fontSize: 12, color: memNotice ? "var(--accent)" : "var(--text-muted)" }}>
                        {memNotice ?? (memoryScope === "project" && !workspaceDir && !projectId ? "当前未绑定目录或项目，建议改用全局记忆" : "自动维护对应作用域 MEMORY.md 索引")}
                      </span>
                      <button
                        type="button"
                        className="v-primary-btn"
                        disabled={memSaving || !memName.trim() || !memContent.trim()}
                        onClick={async () => {
                          setMemSaving(true);
                          setMemNotice(null);
                          try {
                            const res = await onSaveMemory({
                              scope: memoryScope,
                              workspaceDir,
                              projectId,
                              slug: memSlug || undefined,
                              type: memType,
                              name: memName.trim(),
                              description: memDesc.trim(),
                              content: memContent.trim(),
                            });
                            setGlobalMemories(res.globalEntries);
                            setProjectMemories(res.projectEntries);
                            setMemSlug(res.entry.slug);
                            setMemNotice(`已写入 ${res.entry.slug}.md 并更新 MEMORY.md`);
                          } catch (err) {
                            setMemNotice(err instanceof Error ? err.message : "保存失败");
                          } finally {
                            setMemSaving(false);
                          }
                        }}
                      >
                        {memSaving ? "保存中…" : "保存记忆"}
                      </button>
                    </div>
                  </div>
                </div>
              </section>
            ) : null}

            {activeTab === "combos" ? (
              <section style={{ display: "flex", flexDirection: "column", gap: 14 }}>
                <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10 }}>
                  <div>
                    <div style={{ fontWeight: 500 }}>规划与执行自定义组合</div>
                    <div style={{ fontSize: 12.5, color: "var(--text-muted)" }}>
                      为「只读规划模型」与「工具执行模型」配对并自定义名称，可在聊天输入框直接点选
                    </div>
                  </div>
                  <button
                    type="button"
                    className="v-ghost-btn"
                    style={{ padding: "5px 10px", fontSize: 12.5, color: "var(--accent)", flexShrink: 0 }}
                    onClick={startNewCombo}
                  >
                    <PlusIcon size={14} />
                    <span>新建组合</span>
                  </button>
                </div>

                <div style={{ display: "grid", gridTemplateColumns: "196px 1fr", gap: 14, alignItems: "start" }}>
                  <div style={{ display: "flex", flexDirection: "column", gap: 3 }}>
                    {modelCombos.map((combo) => {
                      const active = comboSelectedId === combo.id;
                      const isDefault = settings.defaultComboId === combo.id;
                      return (
                        <button
                          key={combo.id}
                          type="button"
                          className="v-ghost-btn"
                          data-active={active ? "true" : "false"}
                          style={{
                            flexDirection: "column",
                            alignItems: "flex-start",
                            gap: 2,
                            padding: "7px 10px",
                            width: "100%",
                          }}
                          onClick={() => loadCombo(combo)}
                        >
                          <span
                            style={{
                              display: "flex",
                              alignItems: "center",
                              justifyContent: "space-between",
                              width: "100%",
                              gap: 6,
                              fontSize: 13,
                              fontWeight: active ? 600 : 500,
                            }}
                          >
                            <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                              {combo.name}
                            </span>
                            {isDefault ? (
                              <span className="v-nav-kbd" style={{ color: "var(--accent)" }}>
                                默认
                              </span>
                            ) : null}
                          </span>
                          <span
                            style={{
                              display: "flex",
                              flexDirection: "column",
                              alignItems: "flex-start",
                              gap: 1,
                              fontSize: 11,
                              lineHeight: 1.32,
                              color: "var(--text-muted)",
                              maxWidth: "100%",
                              textAlign: "left",
                            }}
                          >
                            <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", maxWidth: "100%" }}>
                              规划：{combo.plannerModelId}（{REASONING_EFFORT_LABELS[combo.plannerEffort]}）
                            </span>
                            <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", maxWidth: "100%" }}>
                              执行：{combo.executorModelId}（{REASONING_EFFORT_LABELS[combo.executorEffort]}）
                            </span>
                          </span>
                        </button>
                      );
                    })}

                    {comboSelectedId === "new" ? (
                      <div
                        className="v-ghost-btn"
                        data-active="true"
                        style={{ justifyContent: "flex-start", padding: "7px 10px", fontSize: 13 }}
                      >
                        + 新建组合
                      </div>
                    ) : null}
                  </div>

                  <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
                    <div className="v-grouped-panel">
                      <label className="v-grouped-row">
                        <span className="v-grouped-label">组合名称</span>
                        <input
                          className="v-row-input"
                          placeholder="例如：高思规划 + 极速执行"
                          value={comboName}
                          onChange={(e) => {
                            setComboName(e.target.value);
                            setComboError(null);
                            setComboNotice(null);
                          }}
                        />
                      </label>

                      <OrchestrationModelRow
                        label="规划模型"
                        connections={connections}
                        connectionId={comboPlannerConnId}
                        modelId={comboPlannerModelId}
                        effort={comboPlannerEffort}
                        onChange={(cid, mid, eff) => {
                          setComboPlannerConnId(cid);
                          setComboPlannerModelId(mid);
                          setComboPlannerEffort(eff);
                          setComboNotice(null);
                        }}
                      />

                      <OrchestrationModelRow
                        label="执行模型"
                        connections={connections}
                        connectionId={comboExecutorConnId}
                        modelId={comboExecutorModelId}
                        effort={comboExecutorEffort}
                        onChange={(cid, mid, eff) => {
                          setComboExecutorConnId(cid);
                          setComboExecutorModelId(mid);
                          setComboExecutorEffort(eff);
                          setComboNotice(null);
                        }}
                      />

                      <div className="v-grouped-row">
                        <div>
                          <div style={{ fontSize: 13, fontWeight: 500 }}>设为新对话默认组合</div>
                          <div style={{ fontSize: 11.5, color: "var(--text-muted)" }}>
                            新开会话时自动选用本组合进行任务拆分与执行
                          </div>
                        </div>
                        <button
                          type="button"
                          role="switch"
                          aria-label="设为新对话默认组合"
                          aria-checked={comboSetAsDefault}
                          className="v-switch"
                          data-checked={comboSetAsDefault ? "true" : "false"}
                          onClick={() => setComboSetAsDefault((v) => !v)}
                        >
                          <span className="v-switch-thumb" />
                        </button>
                      </div>
                    </div>

                    {comboError ? <div style={{ fontSize: 12.5, color: "var(--danger)" }}>{comboError}</div> : null}
                    {comboNotice ? <div style={{ fontSize: 12.5, color: "var(--success)" }}>{comboNotice}</div> : null}

                    <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", paddingTop: 2 }}>
                      <div>
                        {comboSelectedId !== "new" ? (
                          comboConfirmDelete ? (
                            <div style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                              <button
                                type="button"
                                className="v-ghost-btn"
                                style={{ padding: "5px 10px", fontSize: 12.5, color: "var(--danger)" }}
                                onClick={() => void handleDeleteCombo()}
                              >
                                确认删除
                              </button>
                              <button
                                type="button"
                                className="v-ghost-btn"
                                style={{ padding: "5px 9px", fontSize: 12.5 }}
                                onClick={() => setComboConfirmDelete(false)}
                              >
                                取消
                              </button>
                            </div>
                          ) : (
                            <button
                              type="button"
                              className="v-ghost-btn"
                              style={{ padding: "6px 10px", fontSize: 12.5, color: "var(--danger)" }}
                              onClick={() => setComboConfirmDelete(true)}
                            >
                              删除组合
                            </button>
                          )
                        ) : null}
                      </div>

                      <button
                        type="button"
                        className="v-primary-btn"
                        disabled={comboSaving}
                        onClick={() => void handleSaveCombo()}
                      >
                        <CheckIcon size={13} />
                        <span>{comboSaving ? "保存中…" : "保存组合"}</span>
                      </button>
                    </div>
                  </div>
                </div>
              </section>
            ) : null}

            {activeTab === "connections" ? (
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

                <div style={{ display: "grid", gridTemplateColumns: "156px 1fr", gap: 14, alignItems: "start" }}>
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
            ) : null}

            {activeTab === "usage" ? (
              <section style={{ display: "flex", flexDirection: "column", gap: 14 }}>
                <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10, flexWrap: "wrap" }}>
                  <div>
                    <div style={{ fontWeight: 500 }}>模型用量与 Token 统计</div>
                    <div style={{ fontSize: 12, color: "var(--text-muted)" }}>
                      基于本机 SQLite 真实请求记录汇总（输入、KV 缓存与生成消耗）
                    </div>
                  </div>
                  <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                    <div className="v-segmented" role="group" aria-label="统计时间范围">
                      {USAGE_RANGES.map((r) => (
                        <button
                          key={r.id}
                          type="button"
                          className="v-segmented-item"
                          style={{ padding: "3.5px 9px", fontSize: 12 }}
                          data-active={usageRange === r.id ? "true" : "false"}
                          onClick={() => setUsageRange(r.id)}
                        >
                          {r.label}
                        </button>
                      ))}
                    </div>
                    <button
                      type="button"
                      className="v-ghost-btn v-icon-btn"
                      disabled={usageLoading}
                      title="刷新统计"
                      aria-label="刷新用量统计"
                      onClick={() => void fetchUsage(usageRange)}
                    >
                      <RefreshIcon size={13} />
                    </button>
                  </div>
                </div>

                {/* 核心指标概览卡 */}
                <div className="v-usage-kpis">
                  <div className="v-usage-card">
                    <span className="v-usage-card-label">总消耗 Token</span>
                    <span className="v-usage-card-val v-tabular">
                      {usageData ? formatCompactTokens(usageData.totals.totalTokens) : "--"}
                    </span>
                    <span className="v-usage-card-sub v-tabular">
                      {usageData
                        ? `入 ${formatCompactTokens(usageData.totals.inputTokens)} / 出 ${formatCompactTokens(usageData.totals.outputTokens)}`
                        : "统计中…"}
                    </span>
                  </div>

                  <div className="v-usage-card">
                    <span className="v-usage-card-label">KV 缓存命中率</span>
                    <span className="v-usage-card-val v-tabular">
                      {usageData?.totals.cacheHitRate !== null && usageData?.totals.cacheHitRate !== undefined
                        ? `${(usageData.totals.cacheHitRate * 100).toFixed(1)}%`
                        : "--"}
                    </span>
                    <span className="v-usage-card-sub v-tabular">
                      {usageData
                        ? `复用 ${formatCompactTokens(usageData.totals.cacheReadTokens)}`
                        : "尚无数据"}
                    </span>
                  </div>

                  <div className="v-usage-card">
                    <span className="v-usage-card-label">深度思考 Token</span>
                    <span className="v-usage-card-val v-tabular">
                      {usageData ? formatCompactTokens(usageData.totals.reasoningTokens) : "--"}
                    </span>
                    <span className="v-usage-card-sub v-tabular">含规划与执行思考</span>
                  </div>

                  <div className="v-usage-card">
                    <span className="v-usage-card-label">模型调用次数</span>
                    <span className="v-usage-card-val v-tabular">
                      {usageData ? `${usageData.totals.requests}` : "--"}
                    </span>
                    <span className="v-usage-card-sub v-tabular">
                      {usageData
                        ? `${usageData.totals.sessionsCount} 对话${usageData.totals.avgTokensPerSecond !== null ? ` / ${usageData.totals.avgTokensPerSecond} tok/s` : ""}`
                        : "统计中…"}
                    </span>
                  </div>
                </div>

                {/* 堆叠柱状趋势图 */}
                <div className="v-usage-chart-card">
                  <div className="v-usage-chart-head">
                    <span style={{ fontWeight: 500, fontSize: 13 }}>Token 消耗趋势</span>
                    <div className="v-usage-legend">
                      <span className="v-usage-legend-item">
                        <span className="v-usage-dot" style={{ background: "var(--accent)" }} />
                        <span>未缓存输入</span>
                      </span>
                      <span className="v-usage-legend-item">
                        <span className="v-usage-dot" style={{ background: "var(--success)" }} />
                        <span>缓存读取</span>
                      </span>
                      <span className="v-usage-legend-item">
                        <span className="v-usage-dot" style={{ background: "var(--gold)" }} />
                        <span>模型输出</span>
                      </span>
                    </div>
                  </div>

                  {usageData && usageData.buckets.length > 0 && usageData.totals.totalTokens > 0 ? (
                    <div className="v-usage-bars">
                      {usageData.buckets.map((b, i) => {
                        const totalBar = b.uncachedInputTokens + b.cacheReadTokens + b.outputTokens;
                        const totalPct = totalBar > 0 ? Math.max(5, Math.round((totalBar / bucketMaxTotal) * 100)) : 0;
                        const outPct = totalBar > 0 ? Math.round((b.outputTokens / totalBar) * 100) : 0;
                        const cachePct = totalBar > 0 ? Math.round((b.cacheReadTokens / totalBar) * 100) : 0;
                        const uncachedPct = Math.max(0, 100 - outPct - cachePct);
                        const showLabel =
                          usageData.buckets.length <= 12 ||
                          i === 0 ||
                          i === usageData.buckets.length - 1 ||
                          i % Math.ceil(usageData.buckets.length / 6) === 0;
                        return (
                          <div
                            key={b.dateKey}
                            className="v-usage-bar-col"
                            title={`${b.label}\n请求 ${b.requests} 次\n未缓存输入 ${b.uncachedInputTokens.toLocaleString()}\n缓存读取 ${b.cacheReadTokens.toLocaleString()}\n输出 ${b.outputTokens.toLocaleString()}`}
                          >
                            <div className="v-usage-bar-track">
                              {totalPct > 0 ? (
                                <div className="v-usage-bar-stack" style={{ height: `${totalPct}%` }}>
                                  {uncachedPct > 0 ? (
                                    <div
                                      className="v-usage-bar-seg"
                                      style={{ height: `${uncachedPct}%`, background: "var(--accent)" }}
                                    />
                                  ) : null}
                                  {cachePct > 0 ? (
                                    <div
                                      className="v-usage-bar-seg"
                                      style={{ height: `${cachePct}%`, background: "var(--success)" }}
                                    />
                                  ) : null}
                                  {outPct > 0 ? (
                                    <div
                                      className="v-usage-bar-seg"
                                      style={{ height: `${outPct}%`, background: "var(--gold)" }}
                                    />
                                  ) : null}
                                </div>
                              ) : null}
                            </div>
                            <span className="v-usage-bar-label v-tabular">{showLabel ? b.label : ""}</span>
                          </div>
                        );
                      })}
                    </div>
                  ) : (
                    <div className="v-usage-empty">当前时间段内暂无消耗记录</div>
                  )}
                </div>

                {/* 协同阶段分摊 */}
                {usageData ? (
                  <div className="v-usage-phases">
                    {usageData.byPhase.map((p) => (
                      <div key={p.phase} className="v-usage-phase-chip">
                        <span style={{ fontSize: 12, color: "var(--text-secondary)" }}>
                          {PHASE_LABELS[p.phase]}
                        </span>
                        <span className="v-tabular" style={{ fontSize: 12.5, fontWeight: 500 }}>
                          {p.requests} 次 / {formatCompactTokens(p.totalTokens)}
                        </span>
                      </div>
                    ))}
                  </div>
                ) : null}

                {/* 按模型消耗明细 */}
                <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                  <div style={{ fontWeight: 500, fontSize: 13 }}>按模型使用明细</div>
                  {usageData && usageData.byModel.length > 0 ? (
                    <div className="v-grouped-panel">
                      {usageData.byModel.map((row) => {
                        const pct = Math.max(4, Math.round((row.totalTokens / maxModelTotal) * 100));
                        return (
                          <div key={row.key} className="v-usage-model-row">
                            <div className="v-usage-model-top">
                              <span style={{ display: "inline-flex", alignItems: "center", gap: 7, minWidth: 0 }}>
                                <span style={{ fontWeight: 600, fontSize: 13 }}>{row.modelLabel}</span>
                                <span className="v-usage-conn-tag">{row.connectionName}</span>
                                {row.planRequests > 0 || row.executeRequests > 0 ? (
                                  <span className="v-usage-role-tags v-tabular">
                                    <span>规划 {row.planRequests}</span>
                                    <ArrowRightMiniIcon size={10} />
                                    <span>执行 {row.executeRequests}</span>
                                  </span>
                                ) : null}
                              </span>
                              <span className="v-tabular" style={{ fontWeight: 600, fontSize: 13 }}>
                                {row.totalTokens.toLocaleString()} tokens
                              </span>
                            </div>

                            <div className="v-telemetry-bar-track" style={{ marginTop: 2 }}>
                              <div
                                className="v-telemetry-bar-fill"
                                style={{ width: `${pct}%`, background: "var(--accent)" }}
                              />
                            </div>

                            <div className="v-usage-model-meta v-tabular">
                              <span>
                                {row.requests} 次调用 / 输入 {row.inputTokens.toLocaleString()} / 输出 {row.outputTokens.toLocaleString()}
                              </span>
                              <span>
                                {row.reasoningTokens > 0 ? `思考 ${row.reasoningTokens.toLocaleString()} / ` : ""}
                                {row.cacheHitRate !== null ? `缓存 ${(row.cacheHitRate * 100).toFixed(1)}%` : "无缓存统计"}
                                {row.avgTokensPerSecond !== null ? ` / ${row.avgTokensPerSecond} tok/s` : ""}
                              </span>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  ) : (
                    <div className="v-grouped-panel" style={{ padding: "18px 14px", textAlign: "center", color: "var(--text-muted)", fontSize: 12.5 }}>
                      当前范围内还没有模型调用统计数据，发出任意对话后将自动累计。
                    </div>
                  )}
                </div>
              </section>
            ) : null}
          </div>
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
