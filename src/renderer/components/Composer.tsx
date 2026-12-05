import React, { useEffect, useRef, useState } from "react";
import {
  REASONING_EFFORTS,
  REASONING_EFFORT_LABELS,
  type ModelDescriptor,
  type ReasoningEffort,
} from "../../shared/model-presets";
import type { ChatMessage, ConnectionConfig, LocalModelStatus, QueuedMessage } from "../../shared/protocol";
import { ContextTelemetry } from "./ContextTelemetry";
import {
  CheckIcon,
  ChevronDownIcon,
  CloseIcon,
  RefreshIcon,
  SendArrowIcon,
  SteerIcon,
  StopSquareIcon,
  UndoIcon,
} from "./Icons";

interface ComposerProps {
  connections: ConnectionConfig[];
  modelStatuses: Record<string, LocalModelStatus>;
  selectedConnectionId: string;
  selectedModelId: string;
  selectedEffort: ReasoningEffort;
  draftText: string;
  queuedMessages: QueuedMessage[];
  branchMessages: ChatMessage[];
  currentModelMeta?: ModelDescriptor;
  isRunning: boolean;
  onDraftChange: (next: string) => void;
  onSelectModel: (connectionId: string, modelId: string, effort: ReasoningEffort) => void;
  onSelectEffort: (effort: ReasoningEffort) => void;
  onSend: (content: string) => Promise<void>;
  onEnqueue: (content: string) => Promise<void>;
  onSteer: (content?: string, queueItemId?: string) => Promise<void>;
  onRemoveQueued: (queueItemId: string, restoreToInput: boolean) => Promise<void>;
  onClearQueue: () => Promise<void>;
  onStop: () => Promise<void>;
  onRefreshStatus: (connectionId: string) => Promise<void>;
  onOpenSettings: () => void;
}

export const Composer: React.FC<ComposerProps> = ({
  connections,
  modelStatuses,
  selectedConnectionId,
  selectedModelId,
  selectedEffort,
  draftText,
  queuedMessages,
  branchMessages,
  currentModelMeta,
  isRunning,
  onDraftChange,
  onSelectModel,
  onSelectEffort,
  onSend,
  onEnqueue,
  onSteer,
  onRemoveQueued,
  onClearQueue,
  onStop,
  onRefreshStatus,
  onOpenSettings,
}) => {
  const [modelMenuOpen, setModelMenuOpen] = useState(false);
  const [probing, setProbing] = useState(false);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);

  const currentConnection =
    connections.find((c) => c.id === selectedConnectionId) ?? connections[0];
  const currentModel =
    currentModelMeta ??
    currentConnection?.models.find((m) => m.id === selectedModelId) ??
    currentConnection?.models[0];
  const currentStatus = currentConnection ? modelStatuses[currentConnection.id] : undefined;
  const supportedEfforts = currentModel?.supportedEfforts ?? ["low"];

  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "24px";
    el.style.height = `${Math.min(170, Math.max(24, el.scrollHeight))}px`;
  }, [draftText]);

  useEffect(() => {
    if (!modelMenuOpen) return;
    const close = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        setModelMenuOpen(false);
      }
    };
    window.addEventListener("mousedown", close);
    return () => window.removeEventListener("mousedown", close);
  }, [modelMenuOpen]);

  const submitSend = async () => {
    const trimmed = draftText.trim();
    if (!trimmed) return;
    onDraftChange("");
    try {
      await onSend(trimmed);
    } catch {
      onDraftChange(trimmed);
    }
  };

  const submitEnqueue = async () => {
    const trimmed = draftText.trim();
    if (!trimmed) return;
    onDraftChange("");
    try {
      await onEnqueue(trimmed);
    } catch {
      onDraftChange(trimmed);
    }
  };

  const submitSteer = async () => {
    const trimmed = draftText.trim();
    if (!trimmed) return;
    onDraftChange("");
    try {
      await onSteer(trimmed);
    } catch {
      onDraftChange(trimmed);
    }
  };

  const handleRefresh = async () => {
    if (!currentConnection || probing) return;
    setProbing(true);
    try {
      await onRefreshStatus(currentConnection.id);
    } finally {
      setProbing(false);
    }
  };

  const showOfflineBanner = Boolean(currentConnection?.isLocal && currentStatus && !currentStatus.online);

  return (
    <div className="v-composer-dock">
      <div className="v-composer-shell">
        {queuedMessages.length > 0 ? (
          <div className="v-queue-strip">
            <div className="v-queue-head">
              <span className="v-tabular">待发送队列 ({queuedMessages.length})</span>
              <button
                type="button"
                className="v-ghost-btn"
                style={{ padding: "1px 6px", fontSize: 11.5 }}
                onClick={() => void onClearQueue()}
              >
                清空
              </button>
            </div>
            <div className="v-queue-list v-scroll">
              {queuedMessages.map((q, idx) => (
                <div key={q.id} className="v-queue-item">
                  <span className="v-queue-idx v-tabular">#{idx + 1}</span>
                  <span className="v-queue-text" title={q.content}>
                    {q.content}
                  </span>
                  <div className="v-queue-actions">
                    <button
                      type="button"
                      className="v-ghost-btn v-queue-act-btn"
                      title="立即中断当前回答并引导执行 (⌘↵)"
                      aria-label="立即引导"
                      onClick={() => void onSteer(undefined, q.id)}
                    >
                      <SteerIcon size={12} />
                    </button>
                    <button
                      type="button"
                      className="v-ghost-btn v-queue-act-btn"
                      title="撤回至输入框继续编辑"
                      aria-label="撤回编辑"
                      onClick={() => void onRemoveQueued(q.id, true)}
                    >
                      <UndoIcon size={12} />
                    </button>
                    <button
                      type="button"
                      className="v-ghost-btn v-queue-act-btn"
                      title="移除"
                      aria-label="移除排队消息"
                      onClick={() => void onRemoveQueued(q.id, false)}
                    >
                      <CloseIcon size={12} />
                    </button>
                  </div>
                </div>
              ))}
            </div>
          </div>
        ) : null}

        {showOfflineBanner ? (
          <div className="v-local-status-tip">
            <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
              <span className="v-dot v-dot-offline" />
              <span>{currentStatus?.message}</span>
            </span>
            <button
              type="button"
              className="v-ghost-btn v-icon-btn"
              style={{ width: 24, height: 24 }}
              title="重新检测本地模型状态"
              aria-label="重新检测本地模型状态"
              onClick={() => void handleRefresh()}
            >
              <RefreshIcon size={12} />
            </button>
          </div>
        ) : null}

        <textarea
          ref={textareaRef}
          rows={1}
          className="v-textarea v-scroll"
          value={draftText}
          placeholder={
            isRunning
              ? "生成中：按 Enter 加入待发队列，按 ⌘+Enter 立即引导回答…"
              : "输入消息或数学问题…"
          }
          onChange={(e) => onDraftChange(e.target.value)}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing) return;
            if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
              e.preventDefault();
              if (!draftText.trim()) return;
              if (isRunning) void submitSteer();
              else void submitSend();
            } else if (e.key === "Enter" && !e.shiftKey) {
              e.preventDefault();
              if (!draftText.trim()) return;
              if (isRunning) void submitEnqueue();
              else void submitSend();
            }
          }}
        />

        <div className="v-composer-bar">
          <div className="v-composer-left">
            {/* 模型下拉触发器（无框悬停） */}
            <div ref={menuRef} style={{ position: "relative" }}>
              <button
                type="button"
                className="v-ghost-btn v-model-trigger"
                data-active={modelMenuOpen ? "true" : "false"}
                title="选择模型"
                onClick={() => setModelMenuOpen((o) => !o)}
              >
                {currentConnection?.isLocal ? (
                  <span
                    className={`v-dot ${currentStatus?.online ? "v-dot-online" : "v-dot-offline"}`}
                    title={currentStatus?.message}
                  />
                ) : null}
                <span>{currentModel?.label ?? currentModel?.id ?? "未选择模型"}</span>
                <ChevronDownIcon size={12} />
              </button>

              {modelMenuOpen ? (
                <div
                  className="v-popover v-scroll"
                  data-origin="bottom-left"
                  style={{ bottom: 36, left: 0, minWidth: 248, maxHeight: 320 }}
                >
                  {connections.map((conn) => {
                    const st = modelStatuses[conn.id];
                    return (
                      <div key={conn.id} style={{ padding: "4px 0" }}>
                        <div
                          style={{
                            padding: "3px 10px",
                            fontSize: 11.5,
                            color: "var(--text-muted)",
                            display: "flex",
                            alignItems: "center",
                            justifyContent: "space-between",
                          }}
                        >
                          <span>{conn.name}</span>
                          {conn.isLocal ? (
                            <span style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
                              <span className={`v-dot ${st?.online ? "v-dot-online" : "v-dot-offline"}`} />
                              <span>{st?.online ? "在线" : "未运行"}</span>
                            </span>
                          ) : !conn.hasApiKey && conn.requiresApiKey ? (
                            <span>未填 Key</span>
                          ) : null}
                        </div>

                        {conn.models.map((m) => {
                          const isSelected = conn.id === currentConnection?.id && m.id === currentModel?.id;
                          return (
                            <button
                              key={`${conn.id}:${m.id}`}
                              type="button"
                              className="v-popover-item"
                              onClick={() => {
                                const nextEffort = m.supportedEfforts.includes(selectedEffort)
                                  ? selectedEffort
                                  : m.supportedEfforts[0];
                                onSelectModel(conn.id, m.id, nextEffort);
                                setModelMenuOpen(false);
                              }}
                            >
                              <span style={{ display: "flex", flexDirection: "column", gap: 1 }}>
                                <span style={{ fontWeight: isSelected ? 600 : 400 }}>{m.label}</span>
                                {m.contextTokens ? (
                                  <span className="v-tabular" style={{ fontSize: 11, color: "var(--text-muted)" }}>
                                    {Math.round(m.contextTokens / 1024)}K 上下文
                                  </span>
                                ) : null}
                              </span>
                              {isSelected ? (
                                <span style={{ color: "var(--accent)" }}>
                                  <CheckIcon size={14} />
                                </span>
                              ) : null}
                            </button>
                          );
                        })}
                      </div>
                    );
                  })}

                  <div style={{ borderTop: "1px solid var(--border-hairline)", marginTop: 4, paddingTop: 4 }}>
                    <button
                      type="button"
                      className="v-popover-item"
                      style={{ color: "var(--accent)" }}
                      onClick={() => {
                        setModelMenuOpen(false);
                        onOpenSettings();
                      }}
                    >
                      配置模型连接…
                    </button>
                  </div>
                </div>
              ) : null}
            </div>

            {/* 完整 7 档思考强度（不支持档位置灰禁用） */}
            <div className="v-effort-group" role="group" aria-label="思考强度">
              {REASONING_EFFORTS.map((effort) => {
                const supported = supportedEfforts.includes(effort);
                const active = supported && selectedEffort === effort;
                return (
                  <button
                    key={effort}
                    type="button"
                    disabled={!supported}
                    className="v-ghost-btn v-effort-btn"
                    data-active={active ? "true" : "false"}
                    title={supported ? `思考强度：${REASONING_EFFORT_LABELS[effort]}` : "当前所选模型不支持此思考档位"}
                    onClick={() => onSelectEffort(effort)}
                  >
                    {REASONING_EFFORT_LABELS[effort]}
                  </button>
                );
              })}
            </div>
          </div>

          <div className="v-composer-right">
            <ContextTelemetry
              messages={branchMessages}
              model={currentModel}
              isRunning={isRunning}
            />

            {isRunning ? (
              <>
                {draftText.trim() ? (
                  <>
                    <button
                      type="button"
                      className="v-ghost-btn v-mode-pill"
                      title="待当前回答结束后自动发送 (Enter)"
                      onClick={() => void submitEnqueue()}
                    >
                      排队 ↵
                    </button>
                    <button
                      type="button"
                      className="v-primary-btn v-mode-pill"
                      title="立即中断当前生成并转向此指令 (⌘+Enter)"
                      onClick={() => void submitSteer()}
                    >
                      引导 ⌘↵
                    </button>
                  </>
                ) : null}
                <button
                  type="button"
                  className="v-stop-btn"
                  title="停止生成"
                  aria-label="停止生成"
                  onClick={() => void onStop()}
                >
                  <StopSquareIcon size={12} />
                </button>
              </>
            ) : (
              <button
                type="button"
                className="v-send-btn"
                disabled={!draftText.trim()}
                title="发送 (Enter)"
                aria-label="发送"
                onClick={() => void submitSend()}
              >
                <SendArrowIcon size={16} />
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
};
