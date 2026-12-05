import React, { useEffect, useRef, useState } from "react";
import {
  REASONING_EFFORTS,
  REASONING_EFFORT_LABELS,
  type ModelDescriptor,
  type ReasoningEffort,
} from "../../shared/model-presets";
import {
  PERMISSION_MODES,
  PERMISSION_MODE_DESCRIPTIONS,
  PERMISSION_MODE_LABELS,
  type ChatMessage,
  type ConnectionConfig,
  type LocalModelStatus,
  type PermissionMode,
  type QueuedMessage,
  type WorkspaceFileItem,
} from "../../shared/protocol";
import { ContextTelemetry } from "./ContextTelemetry";
import { FullAccessConfirmModal } from "./FullAccessConfirmModal";
import {
  ArrowRightMiniIcon,
  AlertTriangleIcon,
  CheckIcon,
  ChevronDownIcon,
  CloseIcon,
  FileTextIcon,
  FolderIcon,
  QuoteAskIcon,
  RefreshIcon,
  SendArrowIcon,
  ShieldIcon,
  SplitModelIcon,
  SteerIcon,
  StopSquareIcon,
  UndoIcon,
} from "./Icons";

export interface DraftModelConfig {
  connectionId: string;
  modelId: string;
  reasoningEffort: ReasoningEffort;
  dualModelEnabled: boolean;
  plannerConnectionId: string;
  plannerModelId: string;
  plannerReasoningEffort: ReasoningEffort;
  executorConnectionId: string;
  executorModelId: string;
  executorReasoningEffort: ReasoningEffort;
}

interface ComposerProps {
  connections: ConnectionConfig[];
  modelStatuses: Record<string, LocalModelStatus>;
  modelConfig: DraftModelConfig;
  permissionMode: PermissionMode;
  hasWorkspace: boolean;
  draftText: string;
  quotedText: string | null;
  queuedMessages: QueuedMessage[];
  branchMessages: ChatMessage[];
  currentModelMeta?: ModelDescriptor;
  isRunning: boolean;
  focusRequestKey?: number;
  onDraftChange: (next: string) => void;
  onClearQuotedText: () => void;
  onUpdateModelConfig: (patch: Partial<DraftModelConfig>) => void;
  onChangePermissionMode: (mode: PermissionMode) => Promise<void>;
  onSearchWorkspaceFiles: (query: string) => Promise<{ workspaceRoot: string | null; files: WorkspaceFileItem[] }>;
  onBindDirectoryQuick: () => Promise<void>;
  onSend: (content: string, quotedText?: string) => Promise<void>;
  onEnqueue: (content: string) => Promise<void>;
  onSteer: (content?: string, queueItemId?: string, quotedText?: string) => Promise<void>;
  onRemoveQueued: (queueItemId: string, restoreToInput: boolean) => Promise<void>;
  onClearQueue: () => Promise<void>;
  onStop: () => Promise<void>;
  onRefreshStatus: (connectionId: string) => Promise<void>;
  onOpenSettings: (tab?: "general" | "orchestration" | "connections" | "usage") => void;
}

export const Composer: React.FC<ComposerProps> = ({
  connections,
  modelStatuses,
  modelConfig,
  permissionMode,
  hasWorkspace,
  draftText,
  quotedText,
  queuedMessages,
  branchMessages,
  currentModelMeta,
  isRunning,
  focusRequestKey,
  onDraftChange,
  onClearQuotedText,
  onUpdateModelConfig,
  onChangePermissionMode,
  onSearchWorkspaceFiles,
  onBindDirectoryQuick,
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
  const [editingDualRole, setEditingDualRole] = useState<"planner" | "executor">("planner");
  const [permMenuOpen, setPermMenuOpen] = useState(false);
  const [confirmingFullAccess, setConfirmingFullAccess] = useState(false);
  const [probing, setProbing] = useState(false);

  const [mentionMatch, setMentionMatch] = useState<{ startIdx: number; query: string } | null>(null);
  const [mentionFiles, setMentionFiles] = useState<WorkspaceFileItem[]>([]);
  const [mentionHasRoot, setMentionHasRoot] = useState(hasWorkspace);
  const [mentionIndex, setMentionIndex] = useState(0);

  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const modelMenuRef = useRef<HTMLDivElement>(null);
  const permMenuRef = useRef<HTMLDivElement>(null);
  const mentionTimerRef = useRef<number | null>(null);

  const resolveConnAndModel = (connId: string, mId: string) => {
    const conn = connections.find((c) => c.id === connId) ?? connections[0];
    const model = conn?.models.find((m) => m.id === mId) ?? conn?.models[0];
    return { conn, model };
  };

  const singleResolved = resolveConnAndModel(modelConfig.connectionId, modelConfig.modelId);
  const plannerResolved = resolveConnAndModel(modelConfig.plannerConnectionId, modelConfig.plannerModelId);
  const executorResolved = resolveConnAndModel(modelConfig.executorConnectionId, modelConfig.executorModelId);

  const currentConnection = modelConfig.dualModelEnabled ? executorResolved.conn : singleResolved.conn;
  const currentModel = currentModelMeta ?? (modelConfig.dualModelEnabled ? executorResolved.model : singleResolved.model);
  const currentStatus = currentConnection ? modelStatuses[currentConnection.id] : undefined;

  const activeEffortRole = modelConfig.dualModelEnabled ? editingDualRole : "single";
  const activeRoleResolved =
    activeEffortRole === "planner"
      ? plannerResolved
      : activeEffortRole === "executor"
        ? executorResolved
        : singleResolved;
  const supportedEfforts = activeRoleResolved.model?.supportedEfforts ?? ["low"];
  const activeEffortValue =
    activeEffortRole === "planner"
      ? modelConfig.plannerReasoningEffort
      : activeEffortRole === "executor"
        ? modelConfig.executorReasoningEffort
        : modelConfig.reasoningEffort;

  const plannerBaseName = plannerResolved.model?.label ?? plannerResolved.model?.id ?? "规划";
  const executorBaseName = executorResolved.model?.label ?? executorResolved.model?.id ?? "执行";
  const sameModelName = plannerBaseName === executorBaseName;
  const plannerShort = sameModelName
    ? `${plannerBaseName} (${REASONING_EFFORT_LABELS[modelConfig.plannerReasoningEffort]})`
    : plannerBaseName;
  const executorShort = sameModelName
    ? `${executorBaseName} (${REASONING_EFFORT_LABELS[modelConfig.executorReasoningEffort]})`
    : executorBaseName;

  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "24px";
    el.style.height = `${Math.min(170, Math.max(24, el.scrollHeight))}px`;
  }, [draftText]);

  useEffect(() => {
    if (focusRequestKey && textareaRef.current) {
      textareaRef.current.focus();
    }
  }, [focusRequestKey]);

  useEffect(() => {
    const closeMenus = (e: MouseEvent) => {
      if (modelMenuRef.current && !modelMenuRef.current.contains(e.target as Node)) {
        setModelMenuOpen(false);
      }
      if (permMenuRef.current && !permMenuRef.current.contains(e.target as Node)) {
        setPermMenuOpen(false);
      }
    };
    window.addEventListener("mousedown", closeMenus);
    return () => window.removeEventListener("mousedown", closeMenus);
  }, []);

  const detectMention = (text: string, cursor: number) => {
    const before = text.slice(0, cursor);
    const match = /(?:^|\s)@([^\s@]*)$/u.exec(before);
    if (!match) {
      setMentionMatch(null);
      return;
    }
    const query = match[1];
    const startIdx = before.length - query.length - 1;
    setMentionMatch({ startIdx, query });
  };

  useEffect(() => {
    if (!mentionMatch) {
      setMentionFiles([]);
      return;
    }
    if (mentionTimerRef.current !== null) {
      window.clearTimeout(mentionTimerRef.current);
    }
    mentionTimerRef.current = window.setTimeout(() => {
      mentionTimerRef.current = null;
      void onSearchWorkspaceFiles(mentionMatch.query).then((res) => {
        setMentionHasRoot(Boolean(res.workspaceRoot));
        setMentionFiles(res.files);
        setMentionIndex(0);
      });
    }, 100);
    return () => {
      if (mentionTimerRef.current !== null) {
        window.clearTimeout(mentionTimerRef.current);
      }
    };
  }, [mentionMatch?.query, onSearchWorkspaceFiles]);

  const applyMentionSelection = (relativePath: string) => {
    if (!mentionMatch || !textareaRef.current) return;
    const el = textareaRef.current;
    const cursor = el.selectionStart ?? draftText.length;
    const before = draftText.slice(0, mentionMatch.startIdx);
    const after = draftText.slice(cursor);
    const insertion = `@${relativePath} `;
    const nextText = `${before}${insertion}${after}`;
    onDraftChange(nextText);
    setMentionMatch(null);
    const nextPos = before.length + insertion.length;
    window.requestAnimationFrame(() => {
      el.focus();
      el.setSelectionRange(nextPos, nextPos);
    });
  };

  const submitSend = async () => {
    const trimmed = draftText.trim();
    if (!trimmed) return;
    const activeQuote = quotedText ?? undefined;
    onDraftChange("");
    onClearQuotedText();
    setMentionMatch(null);
    try {
      await onSend(trimmed, activeQuote);
    } catch {
      onDraftChange(trimmed);
    }
  };

  const submitEnqueue = async () => {
    const trimmed = draftText.trim();
    if (!trimmed) return;
    onDraftChange("");
    setMentionMatch(null);
    try {
      await onEnqueue(trimmed);
    } catch {
      onDraftChange(trimmed);
    }
  };

  const submitSteer = async () => {
    const trimmed = draftText.trim();
    if (!trimmed) return;
    const activeQuote = quotedText ?? undefined;
    onDraftChange("");
    onClearQuotedText();
    setMentionMatch(null);
    try {
      await onSteer(trimmed, undefined, activeQuote);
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
        {mentionMatch ? (
          <div className="v-popover v-mention-popover v-scroll" data-origin="bottom-left">
            {!mentionHasRoot ? (
              <button
                type="button"
                className="v-popover-item"
                style={{ color: "var(--accent)" }}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => {
                  setMentionMatch(null);
                  void onBindDirectoryQuick();
                }}
              >
                <span>绑定本地工作目录后可使用 @ 引用文件</span>
                <FolderIcon size={13} />
              </button>
            ) : mentionFiles.length === 0 ? (
              <div style={{ padding: "8px 10px", fontSize: 12, color: "var(--text-muted)" }}>
                工作区内没有匹配的文件
              </div>
            ) : (
              mentionFiles.map((file, idx) => (
                <button
                  key={file.relativePath}
                  type="button"
                  className="v-popover-item v-mention-item"
                  data-active={idx === mentionIndex ? "true" : "false"}
                  onMouseDown={(e) => {
                    e.preventDefault();
                    applyMentionSelection(file.relativePath);
                  }}
                >
                  <span style={{ display: "inline-flex", alignItems: "center", gap: 7, minWidth: 0 }}>
                    <FileTextIcon size={13} />
                    <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                      {file.relativePath}
                    </span>
                  </span>
                </button>
              ))
            )}
          </div>
        ) : null}

        {quotedText ? (
          <div className="v-quote-banner">
            <span className="v-quote-icon">
              <QuoteAskIcon size={12} />
            </span>
            <span className="v-quote-preview" title={quotedText}>
              {quotedText.replace(/\s+/gu, " ")}
            </span>
            <button
              type="button"
              className="v-ghost-btn v-icon-btn"
              style={{ width: 22, height: 22 }}
              title="取消局部引用"
              aria-label="取消引用"
              onClick={onClearQuotedText}
            >
              <CloseIcon size={12} />
            </button>
          </div>
        ) : null}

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
              : hasWorkspace
                ? "输入消息，或输入 @ 引用工作区文件…"
                : "输入消息或数学问题…"
          }
          onChange={(e) => {
            const val = e.target.value;
            onDraftChange(val);
            detectMention(val, e.target.selectionStart ?? val.length);
          }}
          onClick={(e) => {
            const target = e.target as HTMLTextAreaElement;
            detectMention(target.value, target.selectionStart ?? target.value.length);
          }}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing) return;

            if (mentionMatch && mentionHasRoot && mentionFiles.length > 0) {
              if (e.key === "ArrowDown") {
                e.preventDefault();
                setMentionIndex((i) => (i + 1) % mentionFiles.length);
                return;
              }
              if (e.key === "ArrowUp") {
                e.preventDefault();
                setMentionIndex((i) => (i - 1 + mentionFiles.length) % mentionFiles.length);
                return;
              }
              if (e.key === "Tab" || (e.key === "Enter" && !e.shiftKey && !e.metaKey && !e.ctrlKey)) {
                e.preventDefault();
                applyMentionSelection(mentionFiles[mentionIndex]?.relativePath ?? mentionFiles[0].relativePath);
                return;
              }
              if (e.key === "Escape") {
                e.preventDefault();
                setMentionMatch(null);
                return;
              }
            }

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
            {/* 模型下拉触发器（支持单模型 / Antigravity 式规划 + 执行双模切换） */}
            <div ref={modelMenuRef} style={{ position: "relative" }}>
              <button
                type="button"
                className="v-ghost-btn v-model-trigger"
                data-active={modelMenuOpen ? "true" : "false"}
                title={
                  modelConfig.dualModelEnabled
                    ? `协同模式：${plannerShort} -> ${executorShort}`
                    : "选择模型"
                }
                onClick={() => {
                  setPermMenuOpen(false);
                  setModelMenuOpen((o) => !o);
                }}
              >
                {modelConfig.dualModelEnabled ? (
                  <>
                    <SplitModelIcon size={12} />
                    <span>{plannerShort}</span>
                    <ArrowRightMiniIcon size={10} />
                    <span>{executorShort}</span>
                  </>
                ) : (
                  <>
                    {currentConnection?.isLocal ? (
                      <span
                        className={`v-dot ${currentStatus?.online ? "v-dot-online" : "v-dot-offline"}`}
                        title={currentStatus?.message}
                      />
                    ) : null}
                    <span>{currentModel?.label ?? currentModel?.id ?? "未选择模型"}</span>
                  </>
                )}
                <ChevronDownIcon size={12} />
              </button>

              {modelMenuOpen ? (
                <div
                  className="v-popover v-scroll"
                  data-origin="bottom-left"
                  style={{ bottom: 36, left: 0, width: 318, maxHeight: 420 }}
                >
                  <div style={{ padding: "4px 6px 6px", display: "flex", flexDirection: "column", gap: 6 }}>
                    <div className="v-segmented" style={{ width: "100%" }} role="group" aria-label="模型协同模式">
                      <button
                        type="button"
                        className="v-segmented-item"
                        style={{ flex: 1, fontSize: 12, padding: "4px 8px", whiteSpace: "nowrap" }}
                        data-active={!modelConfig.dualModelEnabled ? "true" : "false"}
                        onClick={() => onUpdateModelConfig({ dualModelEnabled: false })}
                      >
                        单模型
                      </button>
                      <button
                        type="button"
                        className="v-segmented-item"
                        style={{ flex: 1, fontSize: 12, padding: "4px 8px", whiteSpace: "nowrap" }}
                        data-active={modelConfig.dualModelEnabled ? "true" : "false"}
                        onClick={() => onUpdateModelConfig({ dualModelEnabled: true })}
                      >
                        规划 + 执行
                      </button>
                    </div>

                    {modelConfig.dualModelEnabled ? (
                      <div className="v-segmented" style={{ width: "100%" }} role="group" aria-label="当前配置角色">
                        <button
                          type="button"
                          className="v-segmented-item"
                          style={{
                            flex: 1,
                            minWidth: 0,
                            fontSize: 11.5,
                            padding: "4px 7px",
                            whiteSpace: "nowrap",
                            overflow: "hidden",
                            textOverflow: "ellipsis",
                          }}
                          data-active={editingDualRole === "planner" ? "true" : "false"}
                          title={`规划：${plannerResolved.model?.label ?? modelConfig.plannerModelId}`}
                          onClick={() => setEditingDualRole("planner")}
                        >
                          规划：{plannerResolved.model?.label ?? modelConfig.plannerModelId}
                        </button>
                        <button
                          type="button"
                          className="v-segmented-item"
                          style={{
                            flex: 1,
                            minWidth: 0,
                            fontSize: 11.5,
                            padding: "4px 7px",
                            whiteSpace: "nowrap",
                            overflow: "hidden",
                            textOverflow: "ellipsis",
                          }}
                          data-active={editingDualRole === "executor" ? "true" : "false"}
                          title={`执行：${executorResolved.model?.label ?? modelConfig.executorModelId}`}
                          onClick={() => setEditingDualRole("executor")}
                        >
                          执行：{executorResolved.model?.label ?? modelConfig.executorModelId}
                        </button>
                      </div>
                    ) : null}
                  </div>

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
                          const targetConnId = modelConfig.dualModelEnabled
                            ? editingDualRole === "planner"
                              ? modelConfig.plannerConnectionId
                              : modelConfig.executorConnectionId
                            : modelConfig.connectionId;
                          const targetModelId = modelConfig.dualModelEnabled
                            ? editingDualRole === "planner"
                              ? modelConfig.plannerModelId
                              : modelConfig.executorModelId
                            : modelConfig.modelId;
                          const isSelected = conn.id === targetConnId && m.id === targetModelId;
                          return (
                            <button
                              key={`${conn.id}:${m.id}`}
                              type="button"
                              className="v-popover-item"
                              onClick={() => {
                                if (!modelConfig.dualModelEnabled) {
                                  const nextEffort = m.supportedEfforts.includes(modelConfig.reasoningEffort)
                                    ? modelConfig.reasoningEffort
                                    : m.supportedEfforts[0];
                                  onUpdateModelConfig({
                                    connectionId: conn.id,
                                    modelId: m.id,
                                    reasoningEffort: nextEffort,
                                  });
                                  setModelMenuOpen(false);
                                } else if (editingDualRole === "planner") {
                                  const nextEffort = m.supportedEfforts.includes(modelConfig.plannerReasoningEffort)
                                    ? modelConfig.plannerReasoningEffort
                                    : m.supportedEfforts.includes("high")
                                      ? "high"
                                      : m.supportedEfforts[0];
                                  onUpdateModelConfig({
                                    plannerConnectionId: conn.id,
                                    plannerModelId: m.id,
                                    plannerReasoningEffort: nextEffort,
                                  });
                                  setEditingDualRole("executor");
                                } else {
                                  const nextEffort = m.supportedEfforts.includes(modelConfig.executorReasoningEffort)
                                    ? modelConfig.executorReasoningEffort
                                    : m.supportedEfforts[0];
                                  onUpdateModelConfig({
                                    executorConnectionId: conn.id,
                                    executorModelId: m.id,
                                    executorReasoningEffort: nextEffort,
                                  });
                                  setModelMenuOpen(false);
                                }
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
                    {modelConfig.dualModelEnabled ? (
                      <button
                        type="button"
                        className="v-popover-item"
                        style={{ color: "var(--text-secondary)", fontSize: 12.5 }}
                        onClick={() => {
                          setModelMenuOpen(false);
                          onOpenSettings("orchestration");
                        }}
                      >
                        在设置中调整默认双模协同…
                      </button>
                    ) : null}
                    <button
                      type="button"
                      className="v-popover-item"
                      style={{ color: "var(--accent)" }}
                      onClick={() => {
                        setModelMenuOpen(false);
                        onOpenSettings("connections");
                      }}
                    >
                      配置模型连接…
                    </button>
                  </div>
                </div>
              ) : null}
            </div>

            {modelConfig.dualModelEnabled ? (
              <div className="v-role-mini-switch" role="group" aria-label="切换思考强度调节角色">
                <button
                  type="button"
                  className="v-ghost-btn v-role-mini-btn"
                  data-active={editingDualRole === "planner" ? "true" : "false"}
                  title={`当前调节：规划模型（${plannerBaseName}）思考强度`}
                  onClick={() => setEditingDualRole("planner")}
                >
                  规划
                </button>
                <button
                  type="button"
                  className="v-ghost-btn v-role-mini-btn"
                  data-active={editingDualRole === "executor" ? "true" : "false"}
                  title={`当前调节：执行模型（${executorBaseName}）思考强度`}
                  onClick={() => setEditingDualRole("executor")}
                >
                  执行
                </button>
              </div>
            ) : null}

            {/* 完整 7 档思考强度（不支持档位置灰禁用） */}
            <div className="v-effort-group" role="group" aria-label="思考强度">
              {REASONING_EFFORTS.map((effort) => {
                const supported = supportedEfforts.includes(effort);
                const active = supported && activeEffortValue === effort;
                const prefix =
                  activeEffortRole === "planner"
                    ? "规划思考强度："
                    : activeEffortRole === "executor"
                      ? "执行思考强度："
                      : "思考强度：";
                return (
                  <button
                    key={effort}
                    type="button"
                    disabled={!supported}
                    className="v-ghost-btn v-effort-btn"
                    data-active={active ? "true" : "false"}
                    title={supported ? `${prefix}${REASONING_EFFORT_LABELS[effort]}` : "当前所选模型不支持此思考档位"}
                    onClick={() => {
                      if (activeEffortRole === "planner") {
                        onUpdateModelConfig({ plannerReasoningEffort: effort });
                      } else if (activeEffortRole === "executor") {
                        onUpdateModelConfig({ executorReasoningEffort: effort });
                      } else {
                        onUpdateModelConfig({ reasoningEffort: effort });
                      }
                    }}
                  >
                    {REASONING_EFFORT_LABELS[effort]}
                  </button>
                );
              })}
            </div>

            {/* 四档访问模式触发器（去掉“权限”前缀，完全访问常驻标红） */}
            <div ref={permMenuRef} style={{ position: "relative" }}>
              <button
                type="button"
                className="v-ghost-btn v-perm-trigger"
                data-active={permMenuOpen ? "true" : "false"}
                data-danger={permissionMode === "full" ? "true" : undefined}
                title={PERMISSION_MODE_DESCRIPTIONS[permissionMode]}
                aria-label={`当前模式：${PERMISSION_MODE_LABELS[permissionMode]}`}
                onClick={() => {
                  setModelMenuOpen(false);
                  setPermMenuOpen((o) => !o);
                }}
              >
                {permissionMode === "full" ? <AlertTriangleIcon size={12} /> : <ShieldIcon size={12} />}
                <span>{PERMISSION_MODE_LABELS[permissionMode]}</span>
                <ChevronDownIcon size={11} />
              </button>

              {permMenuOpen ? (
                <div
                  className="v-popover"
                  data-origin="bottom-left"
                  style={{ bottom: 36, left: 0, width: 266 }}
                >
                  {PERMISSION_MODES.map((mode) => {
                    const isCurrent = permissionMode === mode;
                    const isDanger = mode === "full";
                    return (
                      <button
                        key={mode}
                        type="button"
                        className="v-popover-item"
                        data-danger={isDanger ? "true" : undefined}
                        style={{ alignItems: "flex-start", padding: "8px 10px" }}
                        onClick={() => {
                          setPermMenuOpen(false);
                          if (mode === "full" && permissionMode !== "full") {
                            setConfirmingFullAccess(true);
                            return;
                          }
                          void onChangePermissionMode(mode);
                        }}
                      >
                        <div style={{ display: "flex", flexDirection: "column", gap: 2 }}>
                          <span style={{ fontWeight: isCurrent ? 600 : 500 }}>
                            {PERMISSION_MODE_LABELS[mode]}
                          </span>
                          <span style={{ fontSize: 11.5, color: "var(--text-muted)", lineHeight: 1.4 }}>
                            {PERMISSION_MODE_DESCRIPTIONS[mode]}
                          </span>
                        </div>
                        {isCurrent ? (
                          <span style={{ color: isDanger ? "var(--danger)" : "var(--accent)", marginTop: 2 }}>
                            <CheckIcon size={14} />
                          </span>
                        ) : null}
                      </button>
                    );
                  })}
                </div>
              ) : null}
            </div>
          </div>

          <div className="v-composer-right">
            <ContextTelemetry
              messages={branchMessages}
              model={currentModel}
              isRunning={isRunning}
              onOpenUsageAnalytics={() => onOpenSettings("usage")}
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

      <FullAccessConfirmModal
        open={confirmingFullAccess}
        scopeLabel="当前对话"
        onCancel={() => setConfirmingFullAccess(false)}
        onConfirm={() => {
          setConfirmingFullAccess(false);
          void onChangePermissionMode("full");
        }}
      />
    </div>
  );
};
