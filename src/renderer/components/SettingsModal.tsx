import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  REASONING_EFFORT_LABELS,
  type ReasoningEffort,
} from "../../shared/model-presets";
import {
  RESPONSE_STYLES,
  PERMISSION_MODES,
  PERMISSION_MODE_DESCRIPTIONS,
  PERMISSION_MODE_LABELS,
  VATRA_APP_VERSION,
  type AppSettings,
  type AppUpdateCheckResult,
  type ChatFontScale,
  type ChatWidthMode,
  type ConnectionConfig,
  type ConnectionSaveInput,
  type ConnectionTestResult,
  type DiscoveredContextRuleItem,
  type InteractionTelemetrySummary,
  type MemoryEntryItem,
  type MemoryEntryType,
  type MemoryScope,
  type ModelCombo,
  type ModelComboSaveInput,
  type MotionPreference,
  type PermissionMode,
  type ReplyFontFamily,
  type SettingsTab,
  type ThemeMode,
  type UsageAnalyticsSummary,
  type UsageRangeKey,
} from "../../shared/protocol";
import { FullAccessConfirmModal } from "./FullAccessConfirmModal";
import { ConnectionEditorPane } from "./settings/ConnectionEditorPane";
import { MemorySettingsPane, UsageSettingsPane } from "./settings/MemoryAndUsagePanes";
import {
  AVATAR_PRESETS,
  resizeImageFileToAvatarDataUrl,
  UserAvatar,
} from "./UserAvatar";
import {
  ArrowRightMiniIcon,
  ArrowUpCircleIcon,
  ChartBarIcon,
  CheckIcon,
  CloseIcon,
  LinkPlugIcon,
  MemoryBrainIcon,
  MonitorSystemIcon,
  MoonDarkIcon,
  PaletteAppearanceIcon,
  PlusIcon,
  SearchGlassIcon,
  SlidersIcon,
  SplitModelIcon,
  SunLightIcon,
  VatraMark,
} from "./Icons";
import { errorMessage } from "../../shared/errors";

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
  onSaveConnection: (input: ConnectionSaveInput) => Promise<ConnectionConfig>;
  onDeleteConnection: (id: string) => Promise<void>;
  onTestConnection: (params: { id?: string; draft?: ConnectionSaveInput }) => Promise<ConnectionTestResult>;
  onQueryUsage: (range: UsageRangeKey) => Promise<UsageAnalyticsSummary>;
  onQueryTelemetry?: (rangeDays?: number) => Promise<InteractionTelemetrySummary>;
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
  onCheckUpdate?: (opts?: { openModal?: boolean }) => Promise<void>;
}

const THEME_OPTIONS: Array<{ id: ThemeMode; label: string }> = [
  { id: "system", label: "跟随系统" },
  { id: "light", label: "浅色" },
  { id: "dark", label: "深色" },
];

const REPLY_FONT_OPTIONS: Array<{ id: ReplyFontFamily; label: string }> = [
  { id: "sans", label: "默认" },
  { id: "serif", label: "衬线" },
];

const CHAT_WIDTH_OPTIONS: Array<{ id: ChatWidthMode; label: string }> = [
  { id: "narrow", label: "标准" },
  { id: "wide", label: "宽屏" },
];

const MOTION_OPTIONS: Array<{ id: MotionPreference; label: string }> = [
  { id: "system", label: "跟随系统" },
  { id: "on", label: "开启" },
  { id: "off", label: "减弱" },
];

const FONT_SCALE_OPTIONS: Array<{ id: ChatFontScale; label: string }> = [
  { id: "compact", label: "紧凑" },
  { id: "default", label: "标准" },
  { id: "comfortable", label: "舒展" },
];

const NAV_TABS: Array<{
  id: SettingsTab;
  label: string;
  group: "core" | "workspace";
  keywords: string;
  icon: React.ReactNode;
}> = [
  { id: "general", label: "通用", group: "core", keywords: "头像 avatar 个人 形象 照片 图标 回答 风格 语气 权限 默认模式 更新 版本 检查", icon: <SlidersIcon size={14} /> },
  { id: "appearance", label: "外观", group: "core", keywords: "主题 浅色 深色 跟随系统 回复字体 衬线 对话记录宽度 宽屏 窄版 缩放 字号 辅助功能 动效 动画", icon: <PaletteAppearanceIcon size={14} /> },
  { id: "memory", label: "记忆", group: "core", keywords: "记忆 memory agent 规则 长期 上下文 档案", icon: <MemoryBrainIcon size={14} /> },
  { id: "combos", label: "规划与执行", group: "workspace", keywords: "双模 组合 子智能体 权限 规划 执行", icon: <SplitModelIcon size={14} /> },
  { id: "connections", label: "模型连接", group: "workspace", keywords: "api key 模型 供应商 deepseek openai claude gemini ollama 自定义 连接", icon: <LinkPlugIcon size={14} /> },
  { id: "usage", label: "用量与 Token", group: "workspace", keywords: "用量 统计 token 费用 遥测 缓存", icon: <ChartBarIcon size={14} /> },
];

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
  onQueryTelemetry,
  onListMemories,
  onSaveMemory,
  onDeleteMemory,
  updateInfo = null,
  updateChecking = false,
  onCheckUpdate,
}) => {
  const [activeTab, setActiveTab] = useState<SettingsTab>(initialTab);
  const [settingsQuery, setSettingsQuery] = useState("");
  const [repoDraft, setRepoDraft] = useState(settings.updateRepo || "Viniper-Chu/vatra");

  const filteredNavTabs = useMemo(() => {
    const q = settingsQuery.trim().toLowerCase();
    if (!q) return NAV_TABS;
    return NAV_TABS.filter(
      (t) => t.label.toLowerCase().includes(q) || t.keywords.toLowerCase().includes(q),
    );
  }, [settingsQuery]);
  const coreNavTabs = filteredNavTabs.filter((t) => t.group === "core");
  const workspaceNavTabs = filteredNavTabs.filter((t) => t.group === "workspace");

  useEffect(() => {
    if (settingsQuery.trim() && filteredNavTabs.length > 0 && !filteredNavTabs.some((t) => t.id === activeTab)) {
      setActiveTab(filteredNavTabs[0].id);
    }
  }, [activeTab, filteredNavTabs, settingsQuery]);

  useEffect(() => {
    setRepoDraft(settings.updateRepo || "Viniper-Chu/vatra");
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
  const [confirmingFullAccess, setConfirmingFullAccess] = useState(false);
  const [avatarBusy, setAvatarBusy] = useState(false);
  const [avatarError, setAvatarError] = useState<string | null>(null);
  const avatarInputRef = useRef<HTMLInputElement>(null);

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
    setSettingsQuery("");
    setAvatarError(null);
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
      setComboError(errorMessage(err, "保存失败"));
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

  const backdropPointer = useRef<number | null>(null);
  if (!open) return null;

  return (
    <div
      className="v-modal-backdrop"
      onPointerDownCapture={(e) => {
        backdropPointer.current = e.button === 0 && e.target === e.currentTarget ? e.pointerId : null;
      }}
      onPointerCancel={() => { backdropPointer.current = null; }}
      onPointerUp={(e) => {
        const clickedOutside = backdropPointer.current === e.pointerId && e.target === e.currentTarget;
        backdropPointer.current = null;
        if (clickedOutside) onClose();
      }}
    >
      <div className="v-modal v-modal-settings" role="dialog" aria-label="设置" onClick={(e) => e.stopPropagation()}>
        <button type="button" className="v-ghost-btn v-icon-btn v-settings-close" aria-label="关闭设置" onClick={onClose}>
          <CloseIcon size={16} />
        </button>

        <div className="v-settings-shell">
          <nav className="v-settings-nav" aria-label="设置分类">
            <div className="v-settings-nav-title">设置</div>
            <div className="v-settings-search">
              <SearchGlassIcon size={13} />
              <input
                type="text"
                className="v-settings-search-input"
                value={settingsQuery}
                placeholder="搜索设置…"
                aria-label="搜索设置"
                onChange={(e) => setSettingsQuery(e.target.value)}
              />
              {settingsQuery ? (
                <button
                  type="button"
                  className="v-settings-search-clear"
                  aria-label="清空搜索"
                  onClick={() => setSettingsQuery("")}
                >
                  <CloseIcon size={11} />
                </button>
              ) : null}
            </div>
            {coreNavTabs.map((tab) => (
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
            {coreNavTabs.length > 0 && workspaceNavTabs.length > 0 ? (
              <div className="v-settings-nav-sep" role="separator" />
            ) : null}
            {workspaceNavTabs.map((tab) => (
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
            {filteredNavTabs.length === 0 ? (
              <div className="v-settings-search-empty">未找到匹配的设置分类</div>
            ) : null}
          </nav>

          <div className="v-settings-pane v-scroll" data-tab={activeTab}>
            <header className="v-settings-page-head">
              <h2>{NAV_TABS.find((t) => t.id === activeTab)?.label}</h2>
            </header>
            {activeTab === "general" ? (
              <>
                <section className="v-settings-section">
                  <h3 className="v-settings-section-title">个人形象</h3>
                  <div className="v-grouped-panel">
                    <div className="v-grouped-row">
                      <div style={{ display: "flex", alignItems: "center", gap: 12 }}>
                        <UserAvatar avatarDataUrl={settings.userAvatarDataUrl} size={44} />
                        <div>
                          <div className="v-row-title">个人头像</div>
                          <div className="v-row-desc">
                            支持上传本地图片或选择预设徽章，将显示于侧栏与你的提问气泡旁
                          </div>
                          {avatarError ? (
                            <div style={{ fontSize: 12, color: "var(--danger)", marginTop: 3 }}>{avatarError}</div>
                          ) : null}
                        </div>
                      </div>
                      <div className="v-avatar-controls">
                        <input
                          ref={avatarInputRef}
                          type="file"
                          accept="image/png,image/jpeg,image/webp,image/gif,image/svg+xml"
                          style={{ display: "none" }}
                          onChange={async (e) => {
                            const file = e.target.files?.[0];
                            e.target.value = "";
                            if (!file) return;
                            setAvatarBusy(true);
                            setAvatarError(null);
                            try {
                              const dataUrl = await resizeImageFileToAvatarDataUrl(file);
                              await onUpdateSettings({ userAvatarDataUrl: dataUrl });
                            } catch (err) {
                              setAvatarError(errorMessage(err, "上传头像失败"));
                            } finally {
                              setAvatarBusy(false);
                            }
                          }}
                        />
                        <div className="v-avatar-presets" role="group" aria-label="预设头像">
                          {AVATAR_PRESETS.map((preset) => (
                            <button
                              key={preset.id}
                              type="button"
                              className="v-avatar-preset-btn"
                              title={preset.label}
                              aria-label={preset.label}
                              data-active={settings.userAvatarDataUrl === preset.dataUrl ? "true" : "false"}
                              onClick={() => {
                                setAvatarError(null);
                                void onUpdateSettings({ userAvatarDataUrl: preset.dataUrl });
                              }}
                            >
                              <UserAvatar avatarDataUrl={preset.dataUrl} size={24} />
                            </button>
                          ))}
                        </div>
                        <button
                          type="button"
                          className="v-calm-btn"
                          disabled={avatarBusy}
                          onClick={() => avatarInputRef.current?.click()}
                        >
                          {avatarBusy ? "处理中…" : "上传图片…"}
                        </button>
                        {settings.userAvatarDataUrl ? (
                          <button
                            type="button"
                            className="v-ghost-btn"
                            style={{ padding: "5px 9px", fontSize: 12 }}
                            onClick={() => {
                              setAvatarError(null);
                              void onUpdateSettings({ userAvatarDataUrl: null });
                            }}
                          >
                            恢复默认
                          </button>
                        ) : null}
                      </div>
                    </div>
                  </div>
                </section>

                <section className="v-settings-section">
                  <h3 className="v-settings-section-title">回答</h3>
                  <div className="v-grouped-panel">
                    <div className="v-grouped-row v-response-style">
                      <div>
                        <div className="v-row-title">回答风格</div>
                        <div className="v-row-desc">影响模型最终答复的语气与详略，不改变工具调用与推理</div>
                      </div>
                      <div className="v-segmented" role="group" aria-label="输出语言风格">
                        {Object.entries(RESPONSE_STYLES).map(([value, label]) => (
                          <button
                            type="button"
                            key={value}
                            className="v-segmented-item"
                            aria-pressed={settings.responseStyle === value}
                            data-active={settings.responseStyle === value}
                            onClick={() => void onUpdateSettings({ responseStyle: value as AppSettings["responseStyle"] })}
                          >{label}</button>
                        ))}
                      </div>
                    </div>
                  </div>
                </section>

                <section className="v-settings-section">
                  <h3 className="v-settings-section-title">权限</h3>
                  <div className="v-grouped-panel">
                    <div className="v-grouped-row">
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
                  </div>
                </section>

                <section className="v-settings-section">
                  <h3 className="v-settings-section-title">规划与执行</h3>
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

                <section className="v-settings-section">
                  <h3 className="v-settings-section-title">关于与更新</h3>
                  <div className="v-grouped-panel">
                    <div className="v-grouped-row">
                      <div style={{ display: "flex", alignItems: "center", gap: 10, minWidth: 0 }}>
                        <span style={{ color: "var(--accent)", display: "inline-flex", flexShrink: 0 }}>
                          <VatraMark size={24} animated={Boolean(updateInfo?.hasUpdate)} />
                        </span>
                        <div style={{ minWidth: 0 }}>
                          <div style={{ display: "flex", alignItems: "center", gap: 7, flexWrap: "wrap" }}>
                            <span style={{ fontWeight: 600 }}>Vatra Desktop</span>
                            <span className="v-update-ver-pill v-tabular">v{VATRA_APP_VERSION}</span>
                          </div>
                          <div style={{ fontSize: 12, color: "var(--text-muted)", marginTop: 2 }}>
                            {updateInfo?.statusText || `当前版本 v${VATRA_APP_VERSION}，支持 GitHub Releases 检查更新`}
                          </div>
                        </div>
                      </div>
                      <div style={{ display: "flex", alignItems: "center", gap: 6, flexShrink: 0 }}>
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
                        placeholder="Viniper-Chu/vatra"
                        value={repoDraft}
                        onChange={(e) => setRepoDraft(e.target.value)}
                        onBlur={() => {
                          const clean = repoDraft.trim() || "Viniper-Chu/vatra";
                          if (clean !== settings.updateRepo) {
                            void onUpdateSettings({ updateRepo: clean });
                          }
                        }}
                        onKeyDown={(e) => {
                          if (e.key === "Enter") {
                            const clean = repoDraft.trim() || "Viniper-Chu/vatra";
                            if (clean !== settings.updateRepo) {
                              void onUpdateSettings({ updateRepo: clean });
                            }
                          }
                        }}
                      />
                    </div>
                  </div>
                </section>
              </>
            ) : null}

            {activeTab === "appearance" ? (
              <>
                <section className="v-settings-section">
                  <h3 className="v-settings-section-title">常规</h3>
                  <div className="v-grouped-panel">
                    <div className="v-grouped-row">
                      <div>
                        <div className="v-row-title">主题</div>
                        <div className="v-row-desc">选择浅色、深色，或跟随系统自动切换</div>
                      </div>
                      <div className="v-theme-icon-pill" role="radiogroup" aria-label="主题">
                        {THEME_OPTIONS.map((opt) => {
                          const active = settings.themeMode === opt.id;
                          return (
                            <button
                              key={opt.id}
                              type="button"
                              role="radio"
                              aria-checked={active}
                              aria-label={opt.label}
                              title={opt.label}
                              className="v-theme-icon-btn"
                              data-active={active ? "true" : "false"}
                              onClick={() => void onUpdateTheme(opt.id)}
                            >
                              {opt.id === "system" ? (
                                <MonitorSystemIcon size={15} />
                              ) : opt.id === "light" ? (
                                <SunLightIcon size={15} />
                              ) : (
                                <MoonDarkIcon size={15} />
                              )}
                            </button>
                          );
                        })}
                      </div>
                    </div>

                    <div className="v-grouped-row">
                      <div>
                        <div className="v-row-title">回复字体</div>
                        <div className="v-row-desc">调整 AI 回复正文的阅读排版字体</div>
                      </div>
                      <div className="v-segmented" role="group" aria-label="回复字体">
                        {REPLY_FONT_OPTIONS.map((opt) => (
                          <button
                            key={opt.id}
                            type="button"
                            className="v-segmented-item"
                            data-active={(settings.replyFontFamily ?? "sans") === opt.id ? "true" : "false"}
                            onClick={() => void onUpdateSettings({ replyFontFamily: opt.id })}
                          >
                            {opt.label}
                          </button>
                        ))}
                      </div>
                    </div>

                    <div className="v-grouped-row">
                      <div>
                        <div className="v-row-title">对话记录宽度</div>
                        <div className="v-row-desc">在居中专注阅读与宽屏代码视图间切换</div>
                      </div>
                      <div className="v-segmented" role="group" aria-label="对话记录宽度">
                        {CHAT_WIDTH_OPTIONS.map((opt) => (
                          <button
                            key={opt.id}
                            type="button"
                            className="v-segmented-item"
                            data-active={(settings.chatWidthMode ?? "narrow") === opt.id ? "true" : "false"}
                            onClick={() => void onUpdateSettings({ chatWidthMode: opt.id })}
                          >
                            {opt.label}
                          </button>
                        ))}
                      </div>
                    </div>

                    <div className="v-grouped-row">
                      <div>
                        <div className="v-row-title">字号与缩放</div>
                        <div className="v-row-desc">调整界面文字与数学公式的整体显示比例</div>
                      </div>
                      <div className="v-segmented" role="group" aria-label="字号与缩放">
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
                  </div>
                </section>

                <section className="v-settings-section">
                  <h3 className="v-settings-section-title">辅助功能</h3>
                  <div className="v-grouped-panel">
                    <div className="v-grouped-row">
                      <div>
                        <div className="v-row-title">动效</div>
                        <div className="v-row-desc">控制界面过渡动画与实时运行脉冲效果</div>
                      </div>
                      <div className="v-segmented" role="group" aria-label="动效">
                        {MOTION_OPTIONS.map((opt) => (
                          <button
                            key={opt.id}
                            type="button"
                            className="v-segmented-item"
                            data-active={(settings.reduceMotion ?? "system") === opt.id ? "true" : "false"}
                            onClick={() => void onUpdateSettings({ reduceMotion: opt.id })}
                          >
                            {opt.label}
                          </button>
                        ))}
                      </div>
                    </div>
                  </div>
                </section>
              </>
            ) : null}

            {activeTab === "memory" ? (
              <MemorySettingsPane
                open={open}
                active={activeTab === "memory"}
                workspaceDir={workspaceDir}
                projectId={projectId}
                onListMemories={onListMemories}
                onSaveMemory={onSaveMemory}
                onDeleteMemory={onDeleteMemory}
              />
            ) : null}

            {activeTab === "combos" ? (
              <section style={{ display: "flex", flexDirection: "column", gap: 14 }}>
                <div className="v-grouped-panel">
                  <div className="v-grouped-row">
                    <div>
                      <div style={{ fontWeight: 500 }}>子智能体权限</div>
                      <div className="v-child-setting-note">
                        {settings.subagentAccess === "read_only"
                          ? "新委派的任务仅可查阅。"
                          : "执行时沿用主会话的工作区和审批规则。规划与问询阶段始终只读。"}
                      </div>
                    </div>
                    <div className="v-segmented" role="group" aria-label="子智能体权限">
                      {(["inherit", "read_only"] as const).map(mode => (
                        <button
                          type="button" key={mode} className="v-segmented-item"
                          aria-pressed={settings.subagentAccess === mode}
                          data-active={settings.subagentAccess === mode}
                          onClick={() => void onUpdateSettings({ subagentAccess: mode })}
                        >
                          {mode === "inherit" ? "跟随主会话" : "只读"}
                        </button>
                      ))}
                    </div>
                  </div>
                </div>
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

                <div className="v-settings-edit-grid" style={{ display: "grid", gridTemplateColumns: "196px minmax(0, 1fr)", gap: 14, alignItems: "start" }}>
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
              <ConnectionEditorPane
                open={open}
                connections={connections}
                onSaveConnection={onSaveConnection}
                onDeleteConnection={onDeleteConnection}
                onTestConnection={onTestConnection}
              />
            ) : null}

            {activeTab === "usage" ? (
              <UsageSettingsPane
                open={open}
                active={activeTab === "usage"}
                onQueryUsage={onQueryUsage}
                onQueryTelemetry={onQueryTelemetry}
              />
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
