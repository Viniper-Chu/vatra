import React, { useLayoutEffect, useState } from "react";
import {
  REASONING_EFFORT_LABELS,
  type ModelDescriptor,
  type ReasoningEffort,
} from "../../../shared/model-presets";
import {
  PERMISSION_MODES,
  PERMISSION_MODE_DESCRIPTIONS,
  PERMISSION_MODE_LABELS,
  type ConnectionConfig,
  type DraftModelConfig,
  type LocalModelStatus,
  type ModelCombo,
  type PermissionMode,
  type SettingsTab,
} from "../../../shared/protocol";
import {
  AlertTriangleIcon,
  CheckIcon,
  ChevronDownIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  ShieldIcon,
  SplitModelIcon,
} from "../Icons";

export interface ComposerModelAndPermMenusProps {
  connections: ConnectionConfig[];
  modelCombos: ModelCombo[];
  modelStatuses: Record<string, LocalModelStatus>;
  modelConfig: DraftModelConfig;
  permissionMode: PermissionMode;
  activeCombo: ModelCombo | null;
  currentConnection?: ConnectionConfig;
  currentModel?: ModelDescriptor;
  currentStatus?: LocalModelStatus;
  supportedEfforts: ReasoningEffort[];
  activeEffortValue: ReasoningEffort;
  modelMenuOpen: boolean;
  setModelMenuOpen: React.Dispatch<React.SetStateAction<boolean>>;
  permMenuOpen: boolean;
  setPermMenuOpen: React.Dispatch<React.SetStateAction<boolean>>;
  onClosePlusMenu: () => void;
  modelMenuRef: React.RefObject<HTMLDivElement | null>;
  permMenuRef: React.RefObject<HTMLDivElement | null>;
  onUpdateModelConfig: (patch: Partial<DraftModelConfig>) => void;
  onChangePermissionMode: (mode: PermissionMode) => Promise<void>;
  onRequestFullAccess: () => void;
  onOpenSettings: (tab?: SettingsTab) => void;
}

type CascadeSubmenu = "effort" | "models" | null;
type FlyDirection = "right" | "left" | "inline";

function isRecommendedEffort(effort: ReasoningEffort, supported: ReasoningEffort[]): boolean {
  if (supported.includes("medium")) return effort === "medium";
  if (supported.includes("high")) return effort === "high";
  return effort === supported[0];
}

function isHighCostEffort(effort: ReasoningEffort, supported: ReasoningEffort[]): boolean {
  return (effort === "max" || effort === "xhigh") && supported.length > 2;
}

export const ComposerModelAndPermMenus: React.FC<ComposerModelAndPermMenusProps> = ({
  connections,
  modelCombos,
  modelStatuses,
  modelConfig,
  permissionMode,
  activeCombo,
  currentConnection,
  currentModel,
  currentStatus,
  supportedEfforts,
  activeEffortValue,
  modelMenuOpen,
  setModelMenuOpen,
  permMenuOpen,
  setPermMenuOpen,
  onClosePlusMenu,
  modelMenuRef,
  permMenuRef,
  onUpdateModelConfig,
  onChangePermissionMode,
  onRequestFullAccess,
  onOpenSettings,
}) => {
  const [subMenu, setSubMenu] = useState<CascadeSubmenu>(null);
  const [flyDir, setFlyDir] = useState<FlyDirection>("right");

  useLayoutEffect(() => {
    if (!modelMenuOpen) {
      setSubMenu(null);
      return;
    }
    const rect = modelMenuRef.current?.getBoundingClientRect();
    if (!rect) return;
    if (window.innerWidth - (rect.left + 292) >= 274) {
      setFlyDir("right");
    } else if (rect.left >= 274) {
      setFlyDir("left");
    } else {
      setFlyDir("inline");
    }
  }, [modelMenuOpen, modelMenuRef]);

  const activeTitle = activeCombo
    ? activeCombo.name
    : currentModel?.label ?? currentModel?.id ?? "未选择模型";
  const activeSubtitle = activeCombo
    ? `${activeCombo.plannerModelId} -> ${activeCombo.executorModelId}`
    : currentConnection?.isLocal
      ? `${currentStatus?.online ? "本机在线" : "本机未运行"}${currentModel?.contextTokens ? ` / ${Math.round(currentModel.contextTokens / 1024)}K 上下文` : ""}`
      : `${currentConnection?.name ?? "模型连接"}${currentModel?.contextTokens ? ` / ${Math.round(currentModel.contextTokens / 1024)}K 上下文` : ""}`;

  const visibleConnections = connections.some((c) => c.enabled)
    ? connections.filter((c) => c.enabled || c.id === modelConfig.connectionId)
    : connections;

  const renderEffortSubmenu = () => (
    <div
      className={flyDir === "inline" ? "v-cascade-inline-pane" : "v-cascade-submenu"}
      data-side={flyDir}
      role="menu"
      aria-label="思考强度"
    >
      {flyDir === "inline" ? (
        <button type="button" className="v-cascade-back-btn" onClick={() => setSubMenu(null)}>
          <ChevronLeftIcon size={13} />
          <span>返回模型菜单</span>
        </button>
      ) : null}
      <div className="v-cascade-sub-note">
        思考强度越高，回复越详尽，但耗时更长，且会更快消耗上下文与用量。
      </div>
      <div className="v-cascade-sub-scroll v-scroll">
        {supportedEfforts.map((effort) => {
          const selected = activeEffortValue === effort;
          const recommended = isRecommendedEffort(effort, supportedEfforts);
          const highCost = isHighCostEffort(effort, supportedEfforts);
          return (
            <button
              key={effort}
              type="button"
              className="v-popover-item v-cascade-option"
              data-selected={selected ? "true" : "false"}
              onClick={() => {
                const patch: Partial<DraftModelConfig> = { reasoningEffort: effort };
                if (modelConfig.dualModelEnabled) {
                  patch.plannerReasoningEffort = effort;
                }
                onUpdateModelConfig(patch);
                setModelMenuOpen(false);
              }}
            >
              <span className="v-cascade-option-main">
                <span>{REASONING_EFFORT_LABELS[effort]}</span>
                {recommended ? <span className="v-cascade-pill">推荐</span> : null}
                {highCost ? <span className="v-cascade-pill is-warn">高消耗</span> : null}
              </span>
              {selected ? (
                <span className="v-cascade-check">
                  <CheckIcon size={14} />
                </span>
              ) : null}
            </button>
          );
        })}
      </div>
    </div>
  );

  const renderModelsSubmenu = () => (
    <div
      className={flyDir === "inline" ? "v-cascade-inline-pane" : "v-cascade-submenu is-models"}
      data-side={flyDir}
      role="menu"
      aria-label="更多模型"
    >
      {flyDir === "inline" ? (
        <button type="button" className="v-cascade-back-btn" onClick={() => setSubMenu(null)}>
          <ChevronLeftIcon size={13} />
          <span>返回模型菜单</span>
        </button>
      ) : null}
      <div className="v-cascade-sub-scroll v-scroll">
        {modelCombos.length > 0 ? (
          <div className="v-cascade-group">
            <div className="v-cascade-group-head">
              <span>规划与执行组合</span>
              <button
                type="button"
                className="v-ghost-btn v-cascade-link-btn"
                onClick={() => {
                  setModelMenuOpen(false);
                  onOpenSettings("combos");
                }}
              >
                管理
              </button>
            </div>
            {modelCombos.map((combo) => {
              const selected = Boolean(modelConfig.dualModelEnabled && activeCombo?.id === combo.id);
              return (
                <button
                  key={combo.id}
                  type="button"
                  className="v-popover-item v-cascade-option"
                  data-selected={selected ? "true" : "false"}
                  onClick={() => {
                    onUpdateModelConfig({
                      comboId: combo.id,
                      dualModelEnabled: true,
                      connectionId: combo.plannerConnectionId,
                      modelId: combo.plannerModelId,
                      reasoningEffort: combo.plannerEffort,
                      plannerConnectionId: combo.plannerConnectionId,
                      plannerModelId: combo.plannerModelId,
                      plannerReasoningEffort: combo.plannerEffort,
                      executorConnectionId: combo.executorConnectionId,
                      executorModelId: combo.executorModelId,
                      executorReasoningEffort: combo.executorEffort,
                    });
                    setModelMenuOpen(false);
                  }}
                >
                  <span className="v-cascade-option-col">
                    <span className="v-cascade-option-main">
                      <span>{combo.name}</span>
                      <span className="v-cascade-pill">组合</span>
                    </span>
                    <span className="v-cascade-option-sub">
                      {combo.plannerModelId} → {combo.executorModelId}
                    </span>
                  </span>
                  {selected ? (
                    <span className="v-cascade-check">
                      <CheckIcon size={14} />
                    </span>
                  ) : null}
                </button>
              );
            })}
          </div>
        ) : null}

        {visibleConnections.map((conn) => {
          const st = modelStatuses[conn.id];
          const needsKey = !conn.hasApiKey && conn.requiresApiKey;
          const isOffline = Boolean(conn.isLocal && !st?.online);
          return (
            <div key={conn.id} className="v-cascade-group">
              <div className="v-cascade-group-head">
                <span>{conn.name}</span>
                {conn.isLocal ? (
                  <span className="v-cascade-status">
                    <span className={`v-dot ${st?.online ? "v-dot-online" : "v-dot-offline"}`} />
                    <span>{st?.online ? "在线" : "未运行"}</span>
                  </span>
                ) : needsKey ? (
                  <span className="v-cascade-status">需填 Key</span>
                ) : null}
              </div>
              {conn.models.map((m) => {
                const selected =
                  !activeCombo &&
                  !modelConfig.dualModelEnabled &&
                  conn.id === modelConfig.connectionId &&
                  m.id === modelConfig.modelId;
                return (
                  <button
                    key={`${conn.id}:${m.id}`}
                    type="button"
                    className="v-popover-item v-cascade-option"
                    data-selected={selected ? "true" : "false"}
                    onClick={() => {
                      const nextEffort = m.supportedEfforts.includes(modelConfig.reasoningEffort)
                        ? modelConfig.reasoningEffort
                        : m.supportedEfforts[0];
                      onUpdateModelConfig({
                        comboId: null,
                        dualModelEnabled: false,
                        connectionId: conn.id,
                        modelId: m.id,
                        reasoningEffort: nextEffort,
                      });
                      setModelMenuOpen(false);
                    }}
                  >
                    <span className="v-cascade-option-col">
                      <span className="v-cascade-option-main">
                        <span>{m.label}</span>
                        {isOffline ? <span className="v-cascade-pill">离线</span> : null}
                        {needsKey ? <span className="v-cascade-pill">缺 Key</span> : null}
                      </span>
                      {m.contextTokens ? (
                        <span className="v-cascade-option-sub v-tabular">
                          {Math.round(m.contextTokens / 1024)}K 上下文
                        </span>
                      ) : null}
                    </span>
                    {selected ? (
                      <span className="v-cascade-check">
                        <CheckIcon size={14} />
                      </span>
                    ) : null}
                  </button>
                );
              })}
            </div>
          );
        })}
      </div>
    </div>
  );

  return (
    <>
      <div ref={modelMenuRef} style={{ position: "relative" }}>
        <button
          type="button"
          className="v-ghost-btn v-model-trigger"
          data-active={modelMenuOpen ? "true" : "false"}
          data-tip={
            activeCombo
              ? `自定义组合：${activeCombo.name}`
              : `当前模型：${currentModel?.label ?? currentModel?.id ?? "未选择"}`
          }
          data-tip-sub={
            activeCombo
              ? `${activeCombo.plannerModelId} -> ${activeCombo.executorModelId}`
              : "点击切换模型或深度思考强度"
          }
          onClick={() => {
            setPermMenuOpen(false);
            onClosePlusMenu();
            setModelMenuOpen((o) => !o);
          }}
        >
          {activeCombo ? (
            <SplitModelIcon size={12} />
          ) : currentConnection?.isLocal ? (
            <span
              className={`v-dot ${currentStatus?.online ? "v-dot-online" : "v-dot-offline"}`}
              title={currentStatus?.message}
            />
          ) : null}
          <span className="v-model-trigger-name">{activeTitle}</span>
          <span className="v-model-trigger-effort">
            {activeCombo
              ? `${REASONING_EFFORT_LABELS[activeEffortValue]}→${REASONING_EFFORT_LABELS[modelConfig.executorReasoningEffort]}`
              : REASONING_EFFORT_LABELS[activeEffortValue]}
          </span>
          <ChevronDownIcon size={12} />
        </button>

        {modelMenuOpen ? (
          <div className="v-popover v-cascade-popover-root" data-origin="bottom-left" style={{ bottom: 36, left: 0 }}>
            {flyDir === "inline" && subMenu === "effort" ? (
              renderEffortSubmenu()
            ) : flyDir === "inline" && subMenu === "models" ? (
              renderModelsSubmenu()
            ) : (
              <>
                <div className="v-cascade-current">
                  <div className="v-cascade-current-meta">
                    <div className="v-cascade-current-name">{activeTitle}</div>
                    <div className="v-cascade-current-sub">{activeSubtitle}</div>
                  </div>
                  <span className="v-cascade-check">
                    <CheckIcon size={15} />
                  </span>
                </div>

                <div className="v-popover-sep" />

                <div className="v-cascade-row-wrap">
                  <button
                    type="button"
                    className="v-cascade-row"
                    data-open={subMenu === "effort" ? "true" : "false"}
                    onMouseEnter={() => { if (flyDir !== "inline") setSubMenu("effort"); }}
                    onClick={() => setSubMenu((cur) => (cur === "effort" ? null : "effort"))}
                  >
                    <span>{activeCombo ? "规划思考强度" : "思考强度"}</span>
                    <span className="v-cascade-row-right">
                      <span>{REASONING_EFFORT_LABELS[activeEffortValue]}</span>
                      <ChevronRightIcon size={13} />
                    </span>
                  </button>
                  {flyDir !== "inline" && subMenu === "effort" ? renderEffortSubmenu() : null}
                </div>

                <div className="v-cascade-row-wrap">
                  <button
                    type="button"
                    className="v-cascade-row"
                    data-open={subMenu === "models" ? "true" : "false"}
                    onMouseEnter={() => { if (flyDir !== "inline") setSubMenu("models"); }}
                    onClick={() => setSubMenu((cur) => (cur === "models" ? null : "models"))}
                  >
                    <span>更多模型</span>
                    <span className="v-cascade-row-right">
                      <ChevronRightIcon size={13} />
                    </span>
                  </button>
                  {flyDir !== "inline" && subMenu === "models" ? renderModelsSubmenu() : null}
                </div>

                <div className="v-popover-sep" />

                <button
                  type="button"
                  className="v-popover-item v-cascade-manage-btn"
                  onClick={() => {
                    setModelMenuOpen(false);
                    onOpenSettings("connections");
                  }}
                >
                  管理模型连接与组合…
                </button>
              </>
            )}
          </div>
        ) : null}
      </div>

      <div ref={permMenuRef} style={{ position: "relative" }}>
        <button
          type="button"
          className="v-ghost-btn v-perm-trigger"
          data-active={permMenuOpen ? "true" : "false"}
          data-danger={permissionMode === "full" ? "true" : undefined}
          data-tip={`访问模式：${PERMISSION_MODE_LABELS[permissionMode]}`}
          data-tip-sub={PERMISSION_MODE_DESCRIPTIONS[permissionMode]}
          aria-label={`当前模式：${PERMISSION_MODE_LABELS[permissionMode]}`}
          onClick={() => {
            setModelMenuOpen(false);
            onClosePlusMenu();
            setPermMenuOpen((o) => !o);
          }}
        >
          {permissionMode === "full" ? <AlertTriangleIcon size={12} /> : <ShieldIcon size={12} />}
          <span>{PERMISSION_MODE_LABELS[permissionMode]}</span>
          <ChevronDownIcon size={11} />
        </button>

        {permMenuOpen ? (
          <div className="v-popover v-perm-popover" data-origin="bottom-left" style={{ bottom: 36, left: 0 }}>
            <div className="v-perm-popover-head">权限模式</div>
            {PERMISSION_MODES.map((mode) => {
              const isCurrent = permissionMode === mode;
              const isDanger = mode === "full";
              return (
                <button
                  key={mode}
                  type="button"
                  className="v-popover-item v-perm-option"
                  data-danger={isDanger ? "true" : undefined}
                  onClick={() => {
                    setPermMenuOpen(false);
                    if (mode === "full" && permissionMode !== "full") {
                      onRequestFullAccess();
                      return;
                    }
                    void onChangePermissionMode(mode);
                  }}
                >
                  <div className="v-perm-option-body">
                    <span className="v-perm-option-title" data-current={isCurrent ? "true" : "false"}>
                      {PERMISSION_MODE_LABELS[mode]}
                    </span>
                    <span className="v-perm-option-desc">
                      {PERMISSION_MODE_DESCRIPTIONS[mode]}
                    </span>
                  </div>
                  {isCurrent ? (
                    <span className="v-perm-option-check" data-danger={isDanger ? "true" : undefined}>
                      <CheckIcon size={15} />
                    </span>
                  ) : null}
                </button>
              );
            })}
          </div>
        ) : null}
      </div>
    </>
  );
};
