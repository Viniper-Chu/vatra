import React, { useEffect, useRef, useState } from "react";
import {
  REASONING_EFFORT_LABELS,
  type ModelDescriptor,
  type ReasoningEffort,
} from "../../shared/model-presets";
import {
  PERMISSION_MODES,
  PERMISSION_MODE_DESCRIPTIONS,
  PERMISSION_MODE_LABELS,
  type ChatAttachment,
  type ChatMessage,
  type ConnectionConfig,
  type CustomSlashCommandItem,
  type LocalModelStatus,
  type ModelCombo,
  type PermissionMode,
  type QueuedMessage,
  type VoiceTranscribeResult,
  type WorkflowMode,
  type WorkspaceFileItem,
} from "../../shared/protocol";
import { ContextTelemetry } from "./ContextTelemetry";
import { FullAccessConfirmModal } from "./FullAccessConfirmModal";
import type { SettingsTab } from "./SettingsModal";
import { startWavRecording, type WavRecorderSession } from "../lib/wav-recorder";
import {
  AlertTriangleIcon,
  AsymmetricInfinityMark,
  CheckIcon,
  ChevronDownIcon,
  CloseIcon,
  CompassPlanIcon,
  FileTextIcon,
  FolderIcon,
  GrillChatIcon,
  MicIcon,
  PaperclipIcon,
  PlusIcon,
  QuoteAskIcon,
  RefreshIcon,
  SendArrowIcon,
  ShieldIcon,
  SplitModelIcon,
  SteerIcon,
  StopSquareIcon,
  TargetGoalIcon,
  UndoIcon,
} from "./Icons";

const SLASH_WORKFLOWS: Array<{
  command: string;
  mode: Exclude<WorkflowMode, "default">;
  title: string;
  description: string;
}> = [
  {
    command: "/plan",
    mode: "plan",
    title: "规划模式 (/plan)",
    description: "只读调研后生成分步方案卡片，经你确认后再开始执行",
  },
  {
    command: "/goal",
    mode: "goal",
    title: "目标模式 (/goal)",
    description: "拆解验收标准并自动多轮核验，直到全部达成目标",
  },
  {
    command: "/grill-me",
    mode: "grill",
    title: "问询模式 (/grill-me)",
    description: "用极简问询卡逐项对齐约束条件与方案取舍",
  },
];

type SlashCommandItem =
  | {
      command: string;
      kind: "mode";
      mode: Exclude<WorkflowMode, "default">;
      title: string;
      description: string;
    }
  | {
      command: string;
      kind: "action";
      action: "compact" | "memory";
      title: string;
      description: string;
    }
  | {
      command: string;
      kind: "custom";
      customCommand: CustomSlashCommandItem;
      title: string;
      description: string;
    };

const SLASH_COMMANDS: SlashCommandItem[] = [
  ...SLASH_WORKFLOWS.map((wf) => ({ ...wf, kind: "mode" as const })),
  {
    command: "/compact",
    kind: "action",
    action: "compact",
    title: "压缩上下文 (/compact)",
    description: "把较早对话折叠归纳为精炼摘要，释放窗口容量",
  },
  {
    command: "/memory",
    kind: "action",
    action: "memory",
    title: "分层记忆 (/memory)",
    description: "查看与管理全局/项目长期记忆与 AGENT.md 规则",
  },
];

const WORKFLOW_BANNER_META: Record<Exclude<WorkflowMode, "default">, { label: string; hint: string }> = {
  plan: { label: "规划模式", hint: "只读探索后于右侧工作台确认再执行" },
  goal: { label: "目标模式", hint: "设定标准并自动复核直至全部达标" },
  grill: { label: "问询模式", hint: "先通过结构化提问澄清边界与偏好" },
};

const EFFORT_HINTS: Record<ReasoningEffort, string> = {
  off: "直接回答",
  minimal: "极简推演",
  low: "轻量思考",
  medium: "均衡推理",
  high: "深度推演",
  xhigh: "严密推导",
  max: "最大算力",
};

export interface DraftModelConfig {
  comboId: string | null;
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
  modelCombos: ModelCombo[];
  modelStatuses: Record<string, LocalModelStatus>;
  modelConfig: DraftModelConfig;
  permissionMode: PermissionMode;
  workflowMode: WorkflowMode;
  hasWorkspace: boolean;
  draftText: string;
  quotedText: string | null;
  attachments: ChatAttachment[];
  attachmentBusy: boolean;
  queuedMessages: QueuedMessage[];
  branchMessages: ChatMessage[];
  currentModelMeta?: ModelDescriptor;
  isRunning: boolean;
  focusRequestKey?: number;
  onDraftChange: (next: string) => void;
  onClearQuotedText: () => void;
  onAddAttachments: (files: FileList | File[]) => Promise<void>;
  onRemoveAttachment: (id: string) => void;
  onUpdateModelConfig: (patch: Partial<DraftModelConfig>) => void;
  onChangePermissionMode: (mode: PermissionMode) => Promise<void>;
  onChangeWorkflowMode: (mode: WorkflowMode) => void;
  onSearchWorkspaceFiles: (query: string) => Promise<{ workspaceRoot: string | null; files: WorkspaceFileItem[] }>;
  onBindDirectoryQuick: () => Promise<void>;
  onSend: (content: string, quotedText?: string, attachments?: ChatAttachment[]) => Promise<void>;
  onEnqueue: (content: string) => Promise<void>;
  onSteer: (content?: string, queueItemId?: string, quotedText?: string, attachments?: ChatAttachment[]) => Promise<void>;
  onRemoveQueued: (queueItemId: string, restoreToInput: boolean) => Promise<void>;
  onClearQueue: () => Promise<void>;
  onStop: () => Promise<void>;
  onRefreshStatus: (connectionId: string) => Promise<void>;
  onOpenSettings: (tab?: SettingsTab) => void;
  onCompactSession?: () => Promise<void>;
  customSlashCommands?: CustomSlashCommandItem[];
  onVoiceTranscribe?: (wavBase64: string) => Promise<VoiceTranscribeResult>;
  onOpenCommandPalette?: () => void;
}

export const Composer: React.FC<ComposerProps> = ({
  connections,
  modelCombos,
  modelStatuses,
  modelConfig,
  permissionMode,
  workflowMode,
  hasWorkspace,
  draftText,
  quotedText,
  attachments,
  attachmentBusy,
  queuedMessages,
  branchMessages,
  currentModelMeta,
  isRunning,
  focusRequestKey,
  onDraftChange,
  onClearQuotedText,
  onAddAttachments,
  onRemoveAttachment,
  onUpdateModelConfig,
  onChangePermissionMode,
  onChangeWorkflowMode,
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
  onCompactSession,
  customSlashCommands = [],
  onVoiceTranscribe,
  onOpenCommandPalette,
}) => {
  const [modelMenuOpen, setModelMenuOpen] = useState(false);
  const [permMenuOpen, setPermMenuOpen] = useState(false);
  const [plusMenuOpen, setPlusMenuOpen] = useState(false);
  const [slashIndex, setSlashIndex] = useState(0);
  const [confirmingFullAccess, setConfirmingFullAccess] = useState(false);
  const [probing, setProbing] = useState(false);

  const [voiceRecording, setVoiceRecording] = useState(false);
  const [voiceBusy, setVoiceBusy] = useState(false);
  const [voiceError, setVoiceError] = useState<string | null>(null);
  const recorderRef = useRef<WavRecorderSession | null>(null);

  useEffect(() => {
    return () => {
      recorderRef.current?.cancel();
      recorderRef.current = null;
    };
  }, []);

  const [mentionMatch, setMentionMatch] = useState<{ startIdx: number; query: string } | null>(null);
  const [mentionFiles, setMentionFiles] = useState<WorkspaceFileItem[]>([]);
  const [mentionHasRoot, setMentionHasRoot] = useState(hasWorkspace);
  const [mentionIndex, setMentionIndex] = useState(0);

  const [draggingFiles, setDraggingFiles] = useState(false);

  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const modelMenuRef = useRef<HTMLDivElement>(null);
  const permMenuRef = useRef<HTMLDivElement>(null);
  const plusMenuRef = useRef<HTMLDivElement>(null);
  const mentionTimerRef = useRef<number | null>(null);

  const resolveConnAndModel = (connId: string, mId: string) => {
    const conn = connections.find((c) => c.id === connId) ?? connections[0];
    const model = conn?.models.find((m) => m.id === mId) ?? conn?.models[0];
    return { conn, model };
  };

  const currentResolved = resolveConnAndModel(modelConfig.connectionId, modelConfig.modelId);
  const currentConnection = currentResolved.conn;
  const currentModel = currentModelMeta ?? currentResolved.model;
  const currentStatus = currentConnection ? modelStatuses[currentConnection.id] : undefined;

  const activeCombo =
    modelConfig.dualModelEnabled && modelConfig.comboId
      ? modelCombos.find((c) => c.id === modelConfig.comboId) ?? null
      : null;

  const effortTargetModel = activeCombo
    ? resolveConnAndModel(activeCombo.plannerConnectionId, activeCombo.plannerModelId).model
    : currentModel;
  const supportedEfforts = effortTargetModel?.supportedEfforts ?? ["low"];
  const rawEffortValue = activeCombo
    ? modelConfig.plannerReasoningEffort
    : modelConfig.reasoningEffort;
  const activeEffortValue = supportedEfforts.includes(rawEffortValue)
    ? rawEffortValue
    : supportedEfforts[0];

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
      if (plusMenuRef.current && !plusMenuRef.current.contains(e.target as Node)) {
        setPlusMenuOpen(false);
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

  const allSlashCommands: SlashCommandItem[] = [
    ...SLASH_COMMANDS,
    ...customSlashCommands.map((c) => ({
      command: `/${c.name}`,
      kind: "custom" as const,
      customCommand: c,
      title: `/${c.name}${c.argumentHint ? ` ${c.argumentHint}` : ""}`,
      description: `${c.description || "自定义指令模板"} (${c.scope === "workspace" ? "工作区" : "全局"})`,
    })),
  ];

  const slashTypedMatch = /^\s*\/([a-z0-9\u4e00-\u9fff_-]*)$/iu.exec(draftText);
  const slashQuery = slashTypedMatch ? slashTypedMatch[1].toLowerCase() : "";
  const filteredSlashCommands = slashTypedMatch
    ? allSlashCommands.filter(
        (c) =>
          c.command.slice(1).toLowerCase().startsWith(slashQuery) ||
          (c.kind === "mode"
            ? c.mode.startsWith(slashQuery)
            : c.kind === "action"
              ? c.action.startsWith(slashQuery)
              : false) ||
          c.title.toLowerCase().includes(slashQuery) ||
          c.description.toLowerCase().includes(slashQuery),
      )
    : allSlashCommands;
  const showSlashFromTyping = Boolean(slashTypedMatch && filteredSlashCommands.length > 0);

  useEffect(() => {
    setSlashIndex(0);
  }, [slashQuery]);

  const applySlashCommand = (item: SlashCommandItem) => {
    if (item.kind === "custom") {
      onDraftChange(`/${item.customCommand.name} `);
      window.requestAnimationFrame(() => textareaRef.current?.focus());
      return;
    }
    if (item.kind === "mode") {
      onChangeWorkflowMode(item.mode);
    } else if (item.action === "memory") {
      onOpenSettings("memory");
    } else if (item.action === "compact") {
      void onCompactSession?.();
    }
    if (/^\s*\/[a-z0-9\u4e00-\u9fff_-]*$/iu.test(draftText)) {
      onDraftChange("");
    }
    window.requestAnimationFrame(() => textareaRef.current?.focus());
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
    if (!trimmed && attachments.length === 0) return;
    const activeQuote = quotedText ?? undefined;
    const sendAttachments = [...attachments];
    onDraftChange("");
    onClearQuotedText();
    for (const a of sendAttachments) {
      onRemoveAttachment(a.id);
    }
    setMentionMatch(null);
    try {
      await onSend(trimmed, activeQuote, sendAttachments);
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
    if (!trimmed && attachments.length === 0) return;
    const activeQuote = quotedText ?? undefined;
    const steerAttachments = [...attachments];
    onDraftChange("");
    onClearQuotedText();
    for (const a of steerAttachments) {
      onRemoveAttachment(a.id);
    }
    setMentionMatch(null);
    try {
      await onSteer(trimmed, undefined, activeQuote, steerAttachments);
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

  const handleToggleVoice = async () => {
    if (voiceBusy || !onVoiceTranscribe) return;
    setVoiceError(null);
    if (!voiceRecording) {
      try {
        const session = await startWavRecording();
        recorderRef.current = session;
        setVoiceRecording(true);
      } catch (err) {
        setVoiceError(err instanceof Error ? err.message : String(err));
      }
      return;
    }

    setVoiceRecording(false);
    setVoiceBusy(true);
    try {
      const wavBase64 = await (recorderRef.current ? recorderRef.current.stop() : Promise.resolve(""));
      recorderRef.current = null;
      if (!wavBase64) return;
      const res = await onVoiceTranscribe(wavBase64);
      if (res.ok && res.transcript.trim()) {
        const prefix = draftText.trimEnd();
        onDraftChange(prefix ? `${prefix} ${res.transcript.trim()}` : res.transcript.trim());
        window.requestAnimationFrame(() => textareaRef.current?.focus());
      } else if (!res.ok) {
        setVoiceError(res.error || "离线语音识别未成功，请确认本机语音模型可用。");
      }
    } catch (err) {
      recorderRef.current = null;
      setVoiceError(err instanceof Error ? err.message : String(err));
    } finally {
      setVoiceBusy(false);
    }
  };

  const showOfflineBanner = Boolean(currentConnection?.isLocal && currentStatus && !currentStatus.online);

  return (
    <div className="v-composer-dock">
      <div
        className="v-composer-shell"
        data-drag={draggingFiles ? "true" : undefined}
        onDragOver={(e) => {
          if (e.dataTransfer?.types?.includes("Files")) {
            e.preventDefault();
            setDraggingFiles(true);
          }
        }}
        onDragLeave={() => setDraggingFiles(false)}
        onDrop={(e) => {
          setDraggingFiles(false);
          if (e.dataTransfer?.files && e.dataTransfer.files.length > 0) {
            e.preventDefault();
            void onAddAttachments(e.dataTransfer.files);
          }
        }}
      >
        <input
          ref={fileInputRef}
          type="file"
          multiple
          accept="image/*,.pdf,.docx,.tex,.md,.txt,.json,.csv"
          style={{ display: "none" }}
          onChange={(e) => {
            if (e.target.files && e.target.files.length > 0) {
              void onAddAttachments(e.target.files);
            }
            e.target.value = "";
          }}
        />
        {showSlashFromTyping ? (
          <div className="v-popover v-slash-popover" data-origin="bottom-left">
            {filteredSlashCommands.map((cmd, idx) => {
              const isSelected = cmd.kind === "mode" && workflowMode === cmd.mode;
              return (
                <button
                  key={cmd.command}
                  type="button"
                  className="v-popover-item"
                  data-active={idx === slashIndex ? "true" : undefined}
                  style={{ alignItems: "flex-start", padding: "8px 12px" }}
                  onMouseDown={(e) => {
                    e.preventDefault();
                    applySlashCommand(cmd);
                  }}
                >
                  <div style={{ display: "flex", flexDirection: "column", gap: 2 }}>
                    <span style={{ fontWeight: isSelected ? 600 : 500 }}>{cmd.title}</span>
                    <span style={{ fontSize: 11.5, color: "var(--text-secondary)", lineHeight: 1.45 }}>
                      {cmd.description}
                    </span>
                  </div>
                  {isSelected ? (
                    <span style={{ color: "var(--accent)", marginTop: 2 }}>
                      <CheckIcon size={14} />
                    </span>
                  ) : null}
                </button>
              );
            })}
          </div>
        ) : null}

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

        {attachments.length > 0 || attachmentBusy ? (
          <div className="v-attach-strip">
            {attachments.map((att) => (
              <div key={att.id} className="v-attach-chip" title={att.name}>
                {att.kind === "image" && att.previewDataUrl ? (
                  <img src={att.previewDataUrl} alt={att.name} className="v-attach-thumb" />
                ) : (
                  <span className="v-attach-badge v-tabular">
                    {att.kind === "pdf" ? "PDF" : att.kind === "docx" ? "DOCX" : "TEXT"}
                  </span>
                )}
                <div className="v-attach-meta">
                  <span className="v-attach-name">{att.name}</span>
                  <span className="v-attach-sub v-tabular">
                    {att.pageCount
                      ? `${att.pageCount} 页`
                      : att.formulaCount
                        ? `含 ${att.formulaCount} 式`
                        : `${Math.max(1, Math.round(att.sizeBytes / 1024))} KB`}
                  </span>
                </div>
                <button
                  type="button"
                  className="v-ghost-btn v-icon-btn"
                  style={{ width: 20, height: 20 }}
                  title="移除附件"
                  aria-label="移除附件"
                  onClick={() => onRemoveAttachment(att.id)}
                >
                  <CloseIcon size={11} />
                </button>
              </div>
            ))}
            {attachmentBusy ? (
              <div className="v-attach-chip is-loading">
                <AsymmetricInfinityMark size={13} active />
                <span style={{ fontSize: 12, color: "var(--text-muted)" }}>正在解析附件…</span>
              </div>
            ) : null}
          </div>
        ) : null}

        {workflowMode !== "default" ? (
          <div className="v-workflow-banner" data-mode={workflowMode}>
            <span style={{ display: "inline-flex", alignItems: "center", gap: 6, fontWeight: 500, color: "var(--accent)" }}>
              {workflowMode === "plan" ? (
                <CompassPlanIcon size={13} />
              ) : workflowMode === "goal" ? (
                <TargetGoalIcon size={13} />
              ) : (
                <GrillChatIcon size={13} />
              )}
              <span>{WORKFLOW_BANNER_META[workflowMode].label}</span>
            </span>
            <span className="v-workflow-banner-hint">{WORKFLOW_BANNER_META[workflowMode].hint}</span>
            <button
              type="button"
              className="v-ghost-btn v-icon-btn"
              style={{ width: 20, height: 20, marginLeft: "auto" }}
              title="退出当前工作流模式"
              aria-label="退出模式"
              onClick={() => onChangeWorkflowMode("default")}
            >
              <CloseIcon size={11} />
            </button>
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

        {voiceError ? (
          <div className="v-local-status-tip">
            <span>{voiceError}</span>
            <button
              type="button"
              className="v-ghost-btn v-icon-btn"
              style={{ width: 22, height: 22 }}
              aria-label="关闭语音提示"
              onClick={() => setVoiceError(null)}
            >
              <CloseIcon size={12} />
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
                ? "输入消息，输入 / 调用命令或 @ 引用文件…"
                : "输入消息或数学问题（输入 / 调用命令）…"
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
          onPaste={(e) => {
            const files = e.clipboardData?.files;
            if (files && files.length > 0) {
              e.preventDefault();
              void onAddAttachments(files);
            }
          }}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing) return;

            if (voiceRecording && e.key === "Escape") {
              e.preventDefault();
              recorderRef.current?.cancel();
              recorderRef.current = null;
              setVoiceRecording(false);
              return;
            }

            if (showSlashFromTyping && filteredSlashCommands.length > 0) {
              if (e.key === "ArrowDown") {
                e.preventDefault();
                setSlashIndex((i) => (i + 1) % filteredSlashCommands.length);
                return;
              }
              if (e.key === "ArrowUp") {
                e.preventDefault();
                setSlashIndex((i) => (i - 1 + filteredSlashCommands.length) % filteredSlashCommands.length);
                return;
              }
              if (e.key === "Tab" || (e.key === "Enter" && !e.shiftKey && !e.metaKey && !e.ctrlKey)) {
                e.preventDefault();
                applySlashCommand(filteredSlashCommands[slashIndex] ?? filteredSlashCommands[0]);
                return;
              }
              if (e.key === "Escape") {
                e.preventDefault();
                onDraftChange("");
                return;
              }
            }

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
              if (!draftText.trim() && attachments.length === 0) return;
              if (isRunning) void submitSteer();
              else void submitSend();
            } else if (e.key === "Enter" && !e.shiftKey) {
              e.preventDefault();
              if (!draftText.trim() && attachments.length === 0) return;
              if (isRunning) void submitEnqueue();
              else void submitSend();
            }
          }}
        />

        <div className="v-composer-bar">
          <div className="v-composer-left">
            <div ref={plusMenuRef} style={{ position: "relative" }}>
              <button
                type="button"
                className="v-ghost-btn v-icon-btn v-plus-trigger"
                data-open={plusMenuOpen ? "true" : "false"}
                data-mode-active={workflowMode !== "default" ? "true" : "false"}
                style={{ width: 28, height: 28, position: "relative" }}
                disabled={attachmentBusy}
                data-tip="添加文件、绑定目录或切换模式"
                data-kbd="/"
                aria-label="添加文件与模式菜单"
                onClick={() => {
                  setModelMenuOpen(false);
                  setPermMenuOpen(false);
                  setPlusMenuOpen((o) => !o);
                }}
              >
                <span className="v-plus-glyph">
                  <PlusIcon size={15} />
                </span>
                {workflowMode !== "default" ? (
                  <span className="v-plus-active-dot" aria-hidden="true" />
                ) : null}
              </button>

              {plusMenuOpen ? (
                <div
                  className="v-popover v-plus-popover"
                  data-origin="bottom-left"
                  style={{ bottom: 36, left: 0, width: 296 }}
                >
                  <button
                    type="button"
                    className="v-popover-item"
                    onClick={() => {
                      setPlusMenuOpen(false);
                      fileInputRef.current?.click();
                    }}
                  >
                    <span style={{ display: "inline-flex", alignItems: "center", gap: 8 }}>
                      <PaperclipIcon size={14} />
                      <span>添加图片与文件…</span>
                    </span>
                    <span className="v-plus-hotkey">支持 PDF/DOCX</span>
                  </button>

                  <button
                    type="button"
                    className="v-popover-item"
                    onClick={() => {
                      setPlusMenuOpen(false);
                      if (!hasWorkspace) {
                        void onBindDirectoryQuick();
                        return;
                      }
                      const el = textareaRef.current;
                      const cur = el?.selectionStart ?? draftText.length;
                      const prefix = cur > 0 && !/\s$/u.test(draftText.slice(0, cur)) ? " @" : "@";
                      const next = draftText.slice(0, cur) + prefix + draftText.slice(cur);
                      onDraftChange(next);
                      const nextPos = cur + prefix.length;
                      window.requestAnimationFrame(() => {
                        el?.focus();
                        el?.setSelectionRange(nextPos, nextPos);
                        detectMention(next, nextPos);
                      });
                    }}
                  >
                    <span style={{ display: "inline-flex", alignItems: "center", gap: 8 }}>
                      <FolderIcon size={14} />
                      <span>{hasWorkspace ? "引用工作区文件" : "绑定本地工作目录…"}</span>
                    </span>
                    <span className="v-plus-hotkey">@</span>
                  </button>

                  <div className="v-popover-divider" />
                  <div className="v-popover-group-label">对话模式</div>

                  {SLASH_WORKFLOWS.map((wf) => {
                    const isCurrent = workflowMode === wf.mode;
                    const shortTitle =
                      wf.mode === "plan" ? "规划模式" : wf.mode === "goal" ? "目标模式" : "问询模式";
                    return (
                      <button
                        key={wf.mode}
                        type="button"
                        className="v-popover-item"
                        data-active={isCurrent ? "true" : undefined}
                        style={{ alignItems: "flex-start", padding: "7px 10px" }}
                        onClick={() => {
                          setPlusMenuOpen(false);
                          onChangeWorkflowMode(isCurrent ? "default" : wf.mode);
                          window.requestAnimationFrame(() => textareaRef.current?.focus());
                        }}
                      >
                        <span style={{ display: "flex", flexDirection: "column", gap: 1, minWidth: 0 }}>
                          <span style={{ display: "inline-flex", alignItems: "center", gap: 7, fontWeight: isCurrent ? 600 : 500 }}>
                            {wf.mode === "plan" ? (
                              <CompassPlanIcon size={13} />
                            ) : wf.mode === "goal" ? (
                              <TargetGoalIcon size={13} />
                            ) : (
                              <GrillChatIcon size={13} />
                            )}
                            <span>{shortTitle}</span>
                          </span>
                          <span style={{ fontSize: 11, color: "var(--text-muted)", lineHeight: 1.35, paddingLeft: 20 }}>
                            {WORKFLOW_BANNER_META[wf.mode].hint}
                          </span>
                        </span>
                        {isCurrent ? (
                          <span style={{ color: "var(--accent)", flexShrink: 0, marginTop: 2 }}>
                            <CheckIcon size={14} />
                          </span>
                        ) : (
                          <span className="v-plus-hotkey" style={{ marginTop: 2 }}>{wf.command}</span>
                        )}
                      </button>
                    );
                  })}
                </div>
              ) : null}
            </div>

            {/* 模型与自定义规划执行组合选择器 */}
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
                    : "点击切换模型或深度思考档位"
                }
                onClick={() => {
                  setPermMenuOpen(false);
                  setPlusMenuOpen(false);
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
                <span>
                  {activeCombo
                    ? activeCombo.name
                    : currentModel?.label ?? currentModel?.id ?? "未选择模型"}
                </span>
                {activeCombo ? (
                  <span className="v-model-effort-tag">
                    {REASONING_EFFORT_LABELS[activeEffortValue]}→{REASONING_EFFORT_LABELS[modelConfig.executorReasoningEffort]}
                  </span>
                ) : activeEffortValue !== "off" ? (
                  <span className="v-model-effort-tag">{REASONING_EFFORT_LABELS[activeEffortValue]}</span>
                ) : (
                  <span className="v-model-effort-tag is-off">直答</span>
                )}
                <ChevronDownIcon size={12} />
              </button>

              {modelMenuOpen ? (
                <div
                  className="v-popover v-scroll"
                  data-origin="bottom-left"
                  style={{ bottom: 36, left: 0, width: 312, maxHeight: 440 }}
                >
                  <div style={{ padding: "4px 0 6px", borderBottom: "1px solid var(--border-hairline)", marginBottom: 4 }}>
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
                      <span style={{ display: "inline-flex", alignItems: "center", gap: 5 }}>
                        <SplitModelIcon size={11} />
                        <span>规划与执行组合</span>
                      </span>
                      <button
                        type="button"
                        className="v-ghost-btn"
                        style={{ padding: "1px 6px", fontSize: 11, color: "var(--accent)" }}
                        onClick={() => {
                          setModelMenuOpen(false);
                          onOpenSettings("combos");
                        }}
                      >
                        管理
                      </button>
                    </div>

                    {modelCombos.length === 0 ? (
                      <button
                        type="button"
                        className="v-popover-item"
                        style={{ fontSize: 12, color: "var(--text-muted)" }}
                        onClick={() => {
                          setModelMenuOpen(false);
                          onOpenSettings("combos");
                        }}
                      >
                        创建并命名规划 + 执行组合…
                      </button>
                    ) : (
                      modelCombos.map((combo) => {
                        const isComboSelected = Boolean(modelConfig.dualModelEnabled && activeCombo?.id === combo.id);
                        return (
                          <button
                            key={combo.id}
                            type="button"
                            className="v-popover-item"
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
                            <span style={{ display: "flex", flexDirection: "column", gap: 1, minWidth: 0 }}>
                              <span
                                style={{
                                  fontWeight: isComboSelected ? 600 : 500,
                                  overflow: "hidden",
                                  textOverflow: "ellipsis",
                                  whiteSpace: "nowrap",
                                }}
                              >
                                {combo.name}
                              </span>
                              <span
                                style={{
                                  fontSize: 11,
                                  color: "var(--text-muted)",
                                  overflow: "hidden",
                                  textOverflow: "ellipsis",
                                  whiteSpace: "nowrap",
                                }}
                              >
                                {combo.plannerModelId}({REASONING_EFFORT_LABELS[combo.plannerEffort]}) →{" "}
                                {combo.executorModelId}({REASONING_EFFORT_LABELS[combo.executorEffort]})
                              </span>
                            </span>
                            {isComboSelected ? (
                              <span style={{ color: "var(--accent)", flexShrink: 0 }}>
                                <CheckIcon size={14} />
                              </span>
                            ) : null}
                          </button>
                        );
                      })
                    )}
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
                          const isSelected =
                            !activeCombo &&
                            !modelConfig.dualModelEnabled &&
                            conn.id === modelConfig.connectionId &&
                            m.id === modelConfig.modelId;
                          return (
                            <button
                              key={`${conn.id}:${m.id}`}
                              type="button"
                              className="v-popover-item"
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

                  {/* 内置 Claude Code / Codex 式思考强度选择区 */}
                  <div className="v-model-effort-sec">
                    <div className="v-model-effort-head">
                      <span className="v-model-effort-title">
                        <AsymmetricInfinityMark size={13} active={activeEffortValue !== "off"} />
                        <span>{activeCombo ? "规划思考强度" : "思考强度"}</span>
                      </span>
                      <span className="v-model-effort-hint">{EFFORT_HINTS[activeEffortValue]}</span>
                    </div>
                    <div
                      className="v-segmented v-model-effort-seg"
                      role="group"
                      aria-label={activeCombo ? "规划思考强度" : "思考强度"}
                    >
                      {supportedEfforts.map((effort) => {
                        const active = activeEffortValue === effort;
                        return (
                          <button
                            key={effort}
                            type="button"
                            className="v-segmented-item"
                            data-active={active ? "true" : "false"}
                            title={`思考强度：${REASONING_EFFORT_LABELS[effort]}（${EFFORT_HINTS[effort]}）`}
                            onClick={() => {
                              const patch: Partial<DraftModelConfig> = { reasoningEffort: effort };
                              if (modelConfig.dualModelEnabled) {
                                patch.plannerReasoningEffort = effort;
                              }
                              onUpdateModelConfig(patch);
                            }}
                          >
                            {REASONING_EFFORT_LABELS[effort]}
                          </button>
                        );
                      })}
                    </div>
                  </div>

                  <div style={{ borderTop: "1px solid var(--border-hairline)", marginTop: 4, paddingTop: 4 }}>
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

            {/* 四档访问模式触发器（去掉“权限”前缀，完全访问常驻标红） */}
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
                  setPlusMenuOpen(false);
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
            {onOpenCommandPalette ? (
              <button
                type="button"
                className="v-ghost-btn v-icon-btn"
                style={{ width: 26, height: 26 }}
                data-tip="打开命令面板与历史检索"
                data-kbd="⌘K"
                aria-label="打开命令面板"
                onClick={onOpenCommandPalette}
              >
                <span style={{ fontSize: 11, fontWeight: 600 }}>⌘K</span>
              </button>
            ) : null}

            {onVoiceTranscribe ? (
              <button
                type="button"
                className="v-ghost-btn v-icon-btn v-voice-btn"
                data-recording={voiceRecording ? "true" : undefined}
                data-busy={voiceBusy ? "true" : undefined}
                style={{ width: 28, height: 28 }}
                disabled={voiceBusy}
                data-tip={
                  voiceBusy
                    ? "正在离线识别语音…"
                    : voiceRecording
                      ? "点击结束录音并转为文字 (Esc 取消)"
                      : "本机离线语音输入 (faster-whisper)"
                }
                aria-label={voiceRecording ? "停止语音输入" : "开始语音输入"}
                onClick={() => void handleToggleVoice()}
              >
                <MicIcon size={14} />
              </button>
            ) : null}

            <ContextTelemetry
              messages={branchMessages}
              model={currentModel}
              isRunning={isRunning}
              onOpenUsageAnalytics={() => onOpenSettings("usage")}
              onCompactContext={onCompactSession ? () => void onCompactSession() : undefined}
            />

            {isRunning ? (
              <>
                {draftText.trim() ? (
                  <>
                    <button
                      type="button"
                      className="v-ghost-btn v-mode-pill"
                      data-tip="待当前回答结束后自动发送"
                      data-kbd="↵"
                      onClick={() => void submitEnqueue()}
                    >
                      排队 ↵
                    </button>
                    <button
                      type="button"
                      className="v-primary-btn v-mode-pill"
                      data-tip="立即中断并转向此新指令"
                      data-kbd="⌘↵"
                      onClick={() => void submitSteer()}
                    >
                      引导 ⌘↵
                    </button>
                  </>
                ) : null}
                <button
                  type="button"
                  className="v-stop-btn"
                  data-tip="停止当前生成"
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
                disabled={!draftText.trim() && attachments.length === 0}
                data-tip="发送消息"
                data-kbd="↵"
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
