import React, { useEffect, useMemo, useRef, useState } from "react";
import type { BranchSiblingInfo } from "../../shared/branch-tree";
import type {
  ApprovalDecision,
  BlindVerificationRecord,
  ChatMessage,
  PendingToolApproval,
  PendingUserQuestion,
  PlanHandoffRecord,
  ThinkingSegment,
  ToolCallRecord,
  UserQuestionAnswer,
  WorkbenchArtifact,
  WorkspaceCheckpoint,
} from "../../shared/protocol";
import { renderMarkdownHtml } from "../lib/markdown";
import { AskUserQuestionCard, CompletedQuestionStrip } from "./AskUserQuestionCard";
import { DerivativeFieldCanvas, STARTER_DERIVATIVE_PROMPT } from "./DerivativeFieldCanvas";
import {
  ArrowRightMiniIcon,
  AsymmetricInfinityMark,
  BlindVerifyIcon,
  CheckIcon,
  ChevronIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  CompassPlanIcon,
  CopyIcon,
  EditPencilIcon,
  FileTextIcon,
  HistoryUndoIcon,
  MathCurveIcon,
  OpenInPanelIcon,
  QuoteAskIcon,
  RefreshIcon,
  ShieldIcon,
  SplitModelIcon,
  TerminalIcon,
  VatreMark,
} from "./Icons";

interface MessageListProps {
  messages: ChatMessage[];
  branchByMessageId: Record<string, BranchSiblingInfo>;
  checkpoints: WorkspaceCheckpoint[];
  artifacts: WorkbenchArtifact[];
  pendingApproval: PendingToolApproval | null;
  pendingQuestion: PendingUserQuestion | null;
  modelLabel?: string;
  isRunning: boolean;
  onRegenerate: (assistantMessageId: string) => Promise<void>;
  onBlindVerify: (assistantMessageId: string) => Promise<void>;
  onEditAndResend: (userMessageId: string, newContent: string) => Promise<void>;
  onSwitchBranch: (targetMessageId: string) => Promise<void>;
  onResumeInterrupted: (assistantMessageId: string) => Promise<void>;
  onRespondApproval: (approvalId: string, decision: ApprovalDecision) => Promise<void>;
  onRespondQuestion: (
    questionRequestId: string,
    answers: UserQuestionAnswer[],
    skipped?: boolean,
  ) => Promise<void>;
  onOpenArtifact: (artifact: WorkbenchArtifact) => void;
  onApprovePlan: (artifactId: string) => Promise<void>;
  onSaveCodeToWorkbench: (code: string, lang: string, messageId: string) => Promise<void>;
  onPreviewCheckpoint: (checkpointId: string) => Promise<void>;
  onRestoreCheckpoint: (checkpointId: string) => Promise<void>;
  onQuoteSelection: (quotedText: string) => void;
  onFillStarterPrompt?: (promptText: string) => void;
}

function formatDuration(ms: number): string {
  const sec = Math.max(0.1, ms / 1000);
  return `${sec.toFixed(1)}s`;
}

function useLiveElapsedMs(startedAt: number | null): number | null {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (startedAt === null) return;
    const id = window.setInterval(() => setNow(Date.now()), 120);
    return () => window.clearInterval(id);
  }, [startedAt]);
  if (startedAt === null) return null;
  return Math.max(0, now - startedAt);
}

// 从用户划选的 Range 中精准提取含 KaTeX 原始 LaTeX 的文本，避免双层 MathML 重复
function extractSelectionWithLatex(containerRoot: HTMLElement): { text: string; rect: DOMRect } | null {
  const sel = window.getSelection();
  if (!sel || sel.isCollapsed || sel.rangeCount === 0) return null;
  const range = sel.getRangeAt(0);
  const ancestor = range.commonAncestorContainer;
  const ancestorEl = ancestor.nodeType === Node.ELEMENT_NODE ? (ancestor as HTMLElement) : ancestor.parentElement;
  if (!ancestorEl || !containerRoot.contains(ancestorEl)) return null;
  const msgScope = ancestorEl.closest(".v-prose, .v-msg-user");
  if (!msgScope) return null;

  const holder = document.createElement("div");
  holder.appendChild(range.cloneContents());

  for (const displayEl of holder.querySelectorAll(".katex-display")) {
    const tex = displayEl.querySelector('annotation[encoding="application/x-tex"]')?.textContent?.trim();
    if (tex) {
      displayEl.replaceWith(document.createTextNode(`\n$$\n${tex}\n$$\n`));
    }
  }
  for (const inlineEl of holder.querySelectorAll(".katex")) {
    const tex = inlineEl.querySelector('annotation[encoding="application/x-tex"]')?.textContent?.trim();
    if (tex) {
      inlineEl.replaceWith(document.createTextNode(`$${tex}$`));
    }
  }

  const text = (holder.textContent ?? "").replace(/\n{3,}/gu, "\n\n").trim();
  if (text.length < 2) return null;

  const rect = range.getBoundingClientRect();
  if (rect.width === 0 && rect.height === 0) return null;
  return { text, rect };
}

const BranchSwitcher: React.FC<{
  info: BranchSiblingInfo;
  disabled?: boolean;
  onSwitch: (targetId: string) => void;
}> = ({ info, disabled, onSwitch }) => (
  <span className="v-branch-switcher v-tabular" aria-label="分支切换">
    <button
      type="button"
      className="v-ghost-btn v-branch-btn"
      disabled={disabled || !info.prevMessageId}
      title="上一分支"
      aria-label="上一分支"
      onClick={() => info.prevMessageId && onSwitch(info.prevMessageId)}
    >
      <ChevronLeftIcon size={12} />
    </button>
    <span className="v-branch-count">
      {info.index + 1} / {info.total}
    </span>
    <button
      type="button"
      className="v-ghost-btn v-branch-btn"
      disabled={disabled || !info.nextMessageId}
      title="下一分支"
      aria-label="下一分支"
      onClick={() => info.nextMessageId && onSwitch(info.nextMessageId)}
    >
      <ChevronRightIcon size={12} />
    </button>
  </span>
);

const LivePreviewBox: React.FC<{
  text: string;
  label?: string;
  markdown?: boolean;
}> = ({ text, label, markdown = true }) => {
  const viewportRef = useRef<HTMLDivElement>(null);
  const pinnedRef = useRef(true);
  const renderedHtml = useMemo(() => (markdown ? renderMarkdownHtml(text) : ""), [markdown, text]);

  useEffect(() => {
    const el = viewportRef.current;
    if (!el || !pinnedRef.current) return;
    el.scrollTop = el.scrollHeight;
  }, [text]);

  return (
    <div className="v-codex-live-preview">
      <span className="v-live-shimmer-bar" aria-hidden="true" />
      <div
        ref={viewportRef}
        className="v-codex-live-scroll v-scroll"
        onScroll={() => {
          const el = viewportRef.current;
          if (!el) return;
          pinnedRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 20;
        }}
      >
        {label ? <div className="v-codex-live-tag">{label}</div> : null}
        {markdown ? (
          <div
            className="v-prose v-codex-live-prose v-prose-streaming"
            dangerouslySetInnerHTML={{ __html: renderedHtml }}
          />
        ) : (
          <pre className="v-codex-live-text">
            {text}
            <span className="v-stream-cursor" aria-hidden="true" />
          </pre>
        )}
      </div>
    </div>
  );
};

const ThinkingBlock: React.FC<{
  segments: ThinkingSegment[];
  isStreaming: boolean;
}> = ({ segments, isStreaming }) => {
  const [expanded, setExpanded] = useState(false);

  const liveTickMs = useLiveElapsedMs(
    isStreaming && segments.some((s) => s.endedAt == null)
      ? segments.find((s) => s.endedAt == null)?.startedAt ?? null
      : null,
  );

  if (segments.length === 0) return null;

  const activeSeg = isStreaming ? segments.find((s) => s.endedAt == null) : undefined;
  const totalTokens = segments.reduce((sum, seg) => sum + seg.tokens, 0);
  const totalMs = segments.reduce((sum, seg) => {
    if (seg.endedAt != null) return sum + seg.durationMs;
    return sum + (liveTickMs ?? seg.durationMs);
  }, 0);

  const headText = activeSeg
    ? activeSeg.phase === "plan"
      ? "正在规划思考"
      : activeSeg.phase === "execute"
        ? "正在执行思考"
        : "正在思考"
    : segments.length === 1
      ? "思考了"
      : `思考了 ${segments.length} 段`;

  return (
    <div className="v-thinking-block">
      <button
        type="button"
        className="v-ghost-btn v-thinking-toggle v-tabular"
        onClick={() => setExpanded((prev) => !prev)}
      >
        <ChevronIcon size={12} rotated={expanded} />
        <AsymmetricInfinityMark size={16} active={Boolean(activeSeg)} />
        <span style={{ display: "inline-flex", alignItems: "center", gap: 8 }}>
          <span className={activeSeg ? "v-shimmer-text" : undefined}>{headText}</span>
          <span>{formatDuration(totalMs)}</span>
          <span>{totalTokens} tokens</span>
        </span>
      </button>

      {activeSeg && !expanded ? (
        <LivePreviewBox
          text={activeSeg.text || "正在推理推演中…"}
          label={activeSeg.modelLabel ? `${activeSeg.modelLabel}` : undefined}
        />
      ) : null}

      {expanded ? (
        <div className="v-thinking-body">
          {segments.map((seg) => {
            const segMs = seg.endedAt != null ? seg.durationMs : (liveTickMs ?? seg.durationMs);
            const phaseLabel =
              seg.phase === "plan" ? "规划思考" : seg.phase === "execute" ? "执行思考" : null;
            return (
              <div key={seg.index}>
                {segments.length > 1 || phaseLabel ? (
                  <div className="v-thinking-seg-tag v-tabular" style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                    {phaseLabel ? <span style={{ color: "var(--accent)", fontWeight: 500 }}>{phaseLabel}</span> : null}
                    {seg.modelLabel ? <span>{seg.modelLabel}</span> : null}
                    {segments.length > 1 ? <span>第 {seg.index + 1} 段</span> : null}
                    <span>{formatDuration(segMs)}</span>
                    <span>{seg.tokens} tokens</span>
                  </div>
                ) : null}
                <div className="v-thinking-seg-text">{seg.text}</div>
              </div>
            );
          })}
        </div>
      ) : null}
    </div>
  );
};

const PlanHandoffsBlock: React.FC<{
  handoffs: PlanHandoffRecord[];
  isStreaming: boolean;
}> = ({ handoffs, isStreaming }) => {
  const [expanded, setExpanded] = useState(false);
  if (handoffs.length === 0) return null;

  const latest = handoffs[handoffs.length - 1];
  const active = isStreaming && latest.status !== "completed";

  return (
    <div className="v-plan-block">
      <button
        type="button"
        className="v-ghost-btn v-thinking-toggle"
        onClick={() => setExpanded((o) => !o)}
      >
        <ChevronIcon size={12} rotated={expanded} />
        {active ? <AsymmetricInfinityMark size={15} active /> : <SplitModelIcon size={12} />}
        <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
          <span className={active ? "v-shimmer-text" : undefined}>
            {latest.status === "planning"
              ? "正在规划"
              : handoffs.length > 1
                ? `规划与重审 (${handoffs.length})`
                : "规划方案"}
          </span>
          <span style={{ display: "inline-flex", alignItems: "center", gap: 4, color: "var(--text-secondary)" }}>
            <span>{latest.plannerModelLabel}</span>
            <ArrowRightMiniIcon size={11} />
            <span>{latest.executorModelLabel}</span>
          </span>
        </span>
      </button>

      {active && !expanded && latest.plan ? (
        <LivePreviewBox text={latest.plan} label={`${latest.plannerModelLabel} 规划草案`} />
      ) : null}

      {expanded ? (
        <div className="v-plan-body">
          {handoffs.map((h) => (
            <div key={h.index} className="v-plan-item">
              <div className="v-plan-item-head">
                <span style={{ fontWeight: 500, color: "var(--text-primary)" }}>
                  {h.replanReason ? `第 ${h.index + 1} 轮重审` : "规划移交"}
                </span>
                <span style={{ display: "inline-flex", alignItems: "center", gap: 4, color: "var(--text-muted)" }}>
                  <span>{h.plannerModelLabel}</span>
                  <ArrowRightMiniIcon size={10} />
                  <span>{h.executorModelLabel}</span>
                </span>
              </div>
              {h.replanReason ? (
                <div className="v-plan-replan-reason">重审原因：{h.replanReason}</div>
              ) : null}
              {h.plan ? (
                <div
                  className="v-prose v-plan-prose"
                  dangerouslySetInnerHTML={{ __html: renderMarkdownHtml(h.plan) }}
                />
              ) : (
                <div style={{ fontSize: 12.5, color: "var(--text-muted)" }}>规划模型正在梳理步骤…</div>
              )}
            </div>
          ))}
        </div>
      ) : null}
    </div>
  );
};

const TOOL_STATUS_LABELS: Record<ToolCallRecord["status"], string> = {
  running: "执行中",
  awaiting_approval: "待确认",
  completed: "完成",
  denied: "已拒绝",
  error: "失败",
};

const ToolCallsBlock: React.FC<{ toolCalls: ToolCallRecord[] }> = ({ toolCalls }) => {
  const [expanded, setExpanded] = useState(false);
  if (toolCalls.length === 0) return null;

  const activeTool = toolCalls.find((tc) => tc.status === "running" || tc.status === "awaiting_approval");
  const summaryLabel = activeTool
    ? activeTool.title
    : `执行了 ${toolCalls.length} 项工作区操作`;

  return (
    <div className="v-tools-block">
      <button
        type="button"
        className="v-ghost-btn v-thinking-toggle"
        onClick={() => setExpanded((o) => !o)}
      >
        <ChevronIcon size={12} rotated={expanded} />
        {activeTool ? <AsymmetricInfinityMark size={15} active /> : null}
        <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
          <span className={activeTool ? "v-shimmer-text" : undefined}>{summaryLabel}</span>
        </span>
      </button>

      {activeTool && !expanded && activeTool.output ? (
        <LivePreviewBox text={activeTool.output} label={activeTool.title} markdown={false} />
      ) : null}

      {expanded ? (
        <div className="v-tools-body">
          {toolCalls.map((tc) => (
            <div key={tc.id} className="v-tool-item">
              <div className="v-tool-item-head">
                <span style={{ display: "inline-flex", alignItems: "center", gap: 6, minWidth: 0 }}>
                  {tc.name === "run_command" ? <TerminalIcon size={12} /> : <FileTextIcon size={12} />}
                  <span style={{ fontWeight: 500, color: "var(--text-primary)" }}>{tc.title}</span>
                </span>
                <span
                  className="v-tool-status"
                  data-status={tc.status}
                >
                  {TOOL_STATUS_LABELS[tc.status]}
                </span>
              </div>
              {tc.output ? (
                <pre className="v-tool-output v-scroll">{tc.output.slice(0, 1200)}</pre>
              ) : null}
            </div>
          ))}
        </div>
      ) : null}
    </div>
  );
};

const ApprovalCard: React.FC<{
  approval: PendingToolApproval;
  onRespond: (approvalId: string, decision: ApprovalDecision) => Promise<void>;
}> = ({ approval, onRespond }) => {
  const [submitting, setSubmitting] = useState(false);

  const act = async (decision: ApprovalDecision) => {
    setSubmitting(true);
    try {
      await onRespond(approval.id, decision);
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="v-approval-card">
      <div className="v-approval-head">
        <span style={{ display: "inline-flex", alignItems: "center", gap: 7, fontWeight: 600 }}>
          <ShieldIcon size={14} />
          <span>{approval.title}</span>
        </span>
        <span className="v-approval-risk" data-risk={approval.riskLevel}>
          {approval.riskLevel === "sensitive" ? "敏感路径/高风险" : approval.riskLevel === "command" ? "终端命令" : "文件修改"}
        </span>
      </div>
      <pre className="v-approval-preview v-scroll">{approval.preview}</pre>
      <div className="v-approval-actions">
        <button
          type="button"
          className="v-ghost-btn"
          style={{ padding: "5px 11px", fontSize: 12.5, color: "var(--danger)" }}
          disabled={submitting}
          onClick={() => void act("deny")}
        >
          拒绝
        </button>
        <button
          type="button"
          className="v-ghost-btn"
          style={{ padding: "5px 11px", fontSize: 12.5 }}
          disabled={submitting}
          onClick={() => void act("approve_session")}
        >
          本会话允许此类
        </button>
        <button
          type="button"
          className="v-primary-btn"
          style={{ padding: "5px 13px", fontSize: 12.5 }}
          disabled={submitting}
          onClick={() => void act("approve_once")}
        >
          允许一次
        </button>
      </div>
    </div>
  );
};

const CheckpointBar: React.FC<{
  checkpoint: WorkspaceCheckpoint;
  isRunning: boolean;
  onPreview: (checkpointId: string) => Promise<void>;
  onRestore: (checkpointId: string) => Promise<void>;
}> = ({ checkpoint, isRunning, onPreview, onRestore }) => {
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);

  const totalAdd = checkpoint.files.reduce((s, f) => s + f.addedLines, 0);
  const totalDel = checkpoint.files.reduce((s, f) => s + f.removedLines, 0);

  const handleRestore = async () => {
    if (!confirming) {
      setConfirming(true);
      return;
    }
    setBusy(true);
    try {
      await onRestore(checkpoint.id);
      setConfirming(false);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="v-checkpoint-bar" data-reverted={checkpoint.reverted ? "true" : "false"}>
      <div className="v-checkpoint-info">
        <HistoryUndoIcon size={13} />
        <span>{checkpoint.label}</span>
        <span className="v-tabular v-checkpoint-counts">
          <span style={{ color: "var(--success)" }}>+{totalAdd}</span>
          <span style={{ color: "var(--danger)" }}>-{totalDel}</span>
        </span>
      </div>

      <div className="v-checkpoint-actions">
        <button
          type="button"
          className="v-ghost-btn"
          style={{ padding: "2px 8px", fontSize: 12 }}
          onClick={() => void onPreview(checkpoint.id)}
        >
          查看改动
        </button>
        {checkpoint.reverted ? (
          <span style={{ fontSize: 11.5, color: "var(--text-muted)", padding: "0 6px" }}>已撤回</span>
        ) : (
          <button
            type="button"
            className="v-ghost-btn"
            style={{
              padding: "2px 8px",
              fontSize: 12,
              color: confirming ? "var(--danger)" : "var(--accent)",
            }}
            disabled={isRunning || busy}
            onClick={() => void handleRestore()}
          >
            {confirming ? "确认恢复" : "撤回修改"}
          </button>
        )}
      </div>
    </div>
  );
};

const UserMessageItem: React.FC<{
  message: ChatMessage;
  branchInfo?: BranchSiblingInfo;
  isRunning: boolean;
  onEditAndResend: (userMessageId: string, newContent: string) => Promise<void>;
  onSwitchBranch: (targetMessageId: string) => Promise<void>;
}> = ({ message, branchInfo, isRunning, onEditAndResend, onSwitchBranch }) => {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(message.content);
  const [copied, setCopied] = useState(false);
  const [submitting, setSubmitting] = useState(false);

  const handleCopy = async () => {
    await navigator.clipboard.writeText(message.content);
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1400);
  };

  const submitEdit = async () => {
    const trimmed = draft.trim();
    if (!trimmed || isRunning || submitting) return;
    setSubmitting(true);
    try {
      await onEditAndResend(message.id, trimmed);
      setEditing(false);
    } finally {
      setSubmitting(false);
    }
  };

  if (editing) {
    return (
      <div className="v-msg-user-wrap" style={{ flexDirection: "column", alignItems: "flex-end" }}>
        <div className="v-msg-user-edit">
          <textarea
            autoFocus
            rows={3}
            className="v-textarea v-scroll"
            style={{ fontSize: 14 }}
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape") {
                setEditing(false);
                setDraft(message.content);
              } else if (e.key === "Enter" && (e.metaKey || e.ctrlKey) && !e.nativeEvent.isComposing) {
                e.preventDefault();
                void submitEdit();
              }
            }}
          />
          <div className="v-msg-edit-foot">
            <button
              type="button"
              className="v-ghost-btn"
              style={{ padding: "4px 10px", fontSize: 12.5 }}
              onClick={() => {
                setEditing(false);
                setDraft(message.content);
              }}
            >
              取消
            </button>
            <button
              type="button"
              className="v-primary-btn"
              style={{ padding: "4px 12px", fontSize: 12.5 }}
              disabled={!draft.trim() || isRunning || submitting}
              onClick={() => void submitEdit()}
            >
              重新发送
            </button>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="v-msg-user-group" data-turn-anchor={message.id}>
      {message.quotedText ? (
        <div className="v-msg-quote" title={message.quotedText}>
          <QuoteAskIcon size={11} />
          <span>{message.quotedText.replace(/\s+/gu, " ")}</span>
        </div>
      ) : null}

      <div className="v-msg-user-wrap">
        <div className="v-msg-user-actions">
          <button
            type="button"
            className="v-ghost-btn v-icon-btn"
            style={{ width: 26, height: 26 }}
            title="复制提问"
            aria-label="复制提问"
            onClick={() => void handleCopy()}
          >
            {copied ? <CheckIcon size={12} /> : <CopyIcon size={12} />}
          </button>
          <button
            type="button"
            className="v-ghost-btn v-icon-btn"
            style={{ width: 26, height: 26 }}
            disabled={isRunning}
            title={isRunning ? "生成中暂不可编辑" : "编辑并创建新分支"}
            aria-label="编辑并重新发送"
            onClick={() => {
              setDraft(message.content);
              setEditing(true);
            }}
          >
            <EditPencilIcon size={12} />
          </button>
        </div>
        <div className="v-msg-user">{message.content}</div>
      </div>

      {message.attachments && message.attachments.length > 0 ? (
        <div className="v-msg-attach-row">
          {message.attachments.map((att) => (
            <div key={att.id} className="v-msg-attach-chip" title={att.name}>
              {att.kind === "image" && att.previewDataUrl ? (
                <img src={att.previewDataUrl} alt={att.name} className="v-msg-attach-img" />
              ) : null}
              <span className="v-msg-attach-name">{att.name}</span>
              {att.pageCount ? (
                <span className="v-msg-attach-meta v-tabular">{att.pageCount} 页</span>
              ) : att.formulaCount ? (
                <span className="v-msg-attach-meta v-tabular">{att.formulaCount} 式</span>
              ) : null}
            </div>
          ))}
        </div>
      ) : null}

      {message.referencedFiles && message.referencedFiles.length > 0 ? (
        <div className="v-msg-ref-row">
          {message.referencedFiles.map((file) => (
            <span key={file} className="v-msg-ref-chip">
              @{file}
            </span>
          ))}
        </div>
      ) : null}

      {branchInfo ? (
        <div style={{ display: "flex", justifyContent: "flex-end", marginTop: 4 }}>
          <BranchSwitcher
            info={branchInfo}
            disabled={isRunning}
            onSwitch={(id) => void onSwitchBranch(id)}
          />
        </div>
      ) : null}
    </div>
  );
};

const BlindVerificationsBlock: React.FC<{ records: BlindVerificationRecord[] }> = ({
  records,
}) => {
  const [expandedId, setExpandedId] = useState<string | null>(() => records.at(-1)?.id ?? null);
  const latestId = records.at(-1)?.id ?? null;

  useEffect(() => {
    if (latestId) setExpandedId(latestId);
  }, [latestId]);

  if (!records || records.length === 0) return null;

  return (
    <div className="v-blind-list">
      {records.map((rec) => {
        const isOpen = expandedId === rec.id;
        const badgeLabel =
          rec.status === "running"
            ? "独立盲算中"
            : rec.status === "matched"
              ? "盲算一致"
              : rec.status === "diverged"
                ? "发现分歧"
                : "复核异常";
        return (
          <div key={rec.id} className="v-blind-card" data-status={rec.status}>
            <button
              type="button"
              className="v-ghost-btn v-blind-head"
              onClick={() => setExpandedId(isOpen ? null : rec.id)}
            >
              <ChevronIcon size={12} rotated={isOpen} />
              {rec.status === "running" ? (
                <AsymmetricInfinityMark size={14} active />
              ) : (
                <BlindVerifyIcon size={13} />
              )}
              <span className="v-blind-badge" data-status={rec.status}>
                {badgeLabel}
              </span>
              <span className="v-blind-summary">{rec.comparisonSummary}</span>
              <span className="v-blind-model v-tabular">{rec.verifierModelLabel}</span>
            </button>

            {isOpen ? (
              <div className="v-blind-body">
                {rec.sympySummary ? (
                  <pre className="v-tool-output v-scroll" style={{ marginBottom: 8 }}>
                    SymPy 核验记录：{rec.sympySummary}
                  </pre>
                ) : null}
                {rec.blindAnswer ? (
                  <div
                    className="v-prose v-blind-prose"
                    dangerouslySetInnerHTML={{ __html: renderMarkdownHtml(rec.blindAnswer) }}
                  />
                ) : (
                  <div style={{ fontSize: 12.5, color: "var(--text-muted)" }}>
                    {rec.reasoning ? rec.reasoning.slice(-360) : "正在独立从零推演原题…"}
                  </div>
                )}
              </div>
            ) : null}
          </div>
        );
      })}
    </div>
  );
};

const AssistantMessageItem: React.FC<{
  message: ChatMessage;
  branchInfo?: BranchSiblingInfo;
  messageCheckpoints: WorkspaceCheckpoint[];
  messageArtifacts: WorkbenchArtifact[];
  pendingApproval: PendingToolApproval | null;
  pendingQuestion: PendingUserQuestion | null;
  isLastAssistant: boolean;
  isRunning: boolean;
  onRegenerate: (assistantMessageId: string) => Promise<void>;
  onBlindVerify: (assistantMessageId: string) => Promise<void>;
  onSwitchBranch: (targetMessageId: string) => Promise<void>;
  onResumeInterrupted: (assistantMessageId: string) => Promise<void>;
  onRespondApproval: (approvalId: string, decision: ApprovalDecision) => Promise<void>;
  onRespondQuestion: (
    questionRequestId: string,
    answers: UserQuestionAnswer[],
    skipped?: boolean,
  ) => Promise<void>;
  onOpenArtifact: (artifact: WorkbenchArtifact) => void;
  onApprovePlan: (artifactId: string) => Promise<void>;
  onSaveCodeToWorkbench: (code: string, lang: string, messageId: string) => Promise<void>;
  onPreviewCheckpoint: (checkpointId: string) => Promise<void>;
  onRestoreCheckpoint: (checkpointId: string) => Promise<void>;
}> = ({
  message,
  branchInfo,
  messageCheckpoints,
  messageArtifacts,
  pendingApproval,
  pendingQuestion,
  isLastAssistant,
  isRunning,
  onRegenerate,
  onBlindVerify,
  onSwitchBranch,
  onResumeInterrupted,
  onRespondApproval,
  onRespondQuestion,
  onOpenArtifact,
  onApprovePlan,
  onSaveCodeToWorkbench,
  onPreviewCheckpoint,
  onRestoreCheckpoint,
}) => {
  const [copiedReply, setCopiedReply] = useState(false);
  const [blindTriggering, setBlindTriggering] = useState(false);
  const proseRef = useRef<HTMLDivElement>(null);

  const renderedHtml = useMemo(() => renderMarkdownHtml(message.content), [message.content]);

  const handleCopyReply = async () => {
    await navigator.clipboard.writeText(message.content);
    setCopiedReply(true);
    window.setTimeout(() => setCopiedReply(false), 1500);
  };

  const handleProseClick = async (e: React.MouseEvent<HTMLDivElement>) => {
    const wbTarget = (e.target as HTMLElement | null)?.closest<HTMLButtonElement>("[data-open-workbench]");
    if (wbTarget) {
      const code = wbTarget.getAttribute("data-open-workbench") ?? "";
      const lang = wbTarget.getAttribute("data-code-lang") ?? "markdown";
      await onSaveCodeToWorkbench(code, lang, message.id);
      return;
    }
    const target = (e.target as HTMLElement | null)?.closest<HTMLButtonElement>("[data-copy-code]");
    if (!target) return;
    const code = target.getAttribute("data-copy-code") ?? "";
    await navigator.clipboard.writeText(code);
    const oldHtml = target.innerHTML;
    target.innerHTML =
      '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M5 13l4 4L19 7"/></svg>';
    window.setTimeout(() => {
      if (target.isConnected) target.innerHTML = oldHtml;
    }, 1500);
  };

  const usageParts: string[] = [];
  if (message.usage) {
    if (message.usage.outputTokens > 0) usageParts.push(`${message.usage.outputTokens} tokens`);
    if (message.usage.cacheHitRate !== null) {
      usageParts.push(`缓存 ${(message.usage.cacheHitRate * 100).toFixed(1)}%`);
    }
    if (message.usage.tokensPerSecond !== null) {
      usageParts.push(`${message.usage.tokensPerSecond} tok/s`);
    }
  }

  const alwaysShowFoot =
    message.status === "stopped" ||
    message.status === "interrupted" ||
    Boolean(branchInfo) ||
    Boolean(message.steered) ||
    Boolean(message.blindVerifications?.length);
  const hasRunningBlind =
    blindTriggering || Boolean(message.blindVerifications?.some((b) => b.status === "running"));

  const showApprovalHere = pendingApproval && pendingApproval.messageId === message.id;
  const showQuestionHere = pendingQuestion && pendingQuestion.messageId === message.id;

  return (
    <div className="v-msg-assistant">
      <PlanHandoffsBlock
        handoffs={message.planHandoffs ?? []}
        isStreaming={message.status === "streaming"}
      />

      <ThinkingBlock
        segments={message.thinkingSegments}
        isStreaming={message.status === "streaming"}
      />

      <ToolCallsBlock toolCalls={message.toolCalls ?? []} />

      <CompletedQuestionStrip records={message.questionRecords ?? []} />

      {showApprovalHere ? (
        <ApprovalCard approval={pendingApproval} onRespond={onRespondApproval} />
      ) : null}

      {showQuestionHere ? (
        <AskUserQuestionCard question={pendingQuestion} onRespond={onRespondQuestion} />
      ) : null}

      {message.content ? (
        message.status === "streaming" ? (
          <div className="v-streaming-output-frame">
            <span className="v-streaming-shimmer-bar" aria-hidden="true" />
            <div
              ref={proseRef}
              className="v-prose v-prose-streaming"
              onClick={(e) => void handleProseClick(e)}
              dangerouslySetInnerHTML={{ __html: renderedHtml }}
            />
            <span className="v-streaming-foot-indicator" aria-hidden="true">
              <AsymmetricInfinityMark size={14} active />
              <span className="v-shimmer-text" style={{ fontSize: 11.5 }}>正在实时输出</span>
            </span>
          </div>
        ) : (
          <div
            ref={proseRef}
            className="v-prose"
            onClick={(e) => void handleProseClick(e)}
            dangerouslySetInnerHTML={{ __html: renderedHtml }}
          />
        )
      ) : message.status === "streaming" &&
        (message.planHandoffs?.length ?? 0) === 0 &&
        message.thinkingSegments.length === 0 &&
        (message.toolCalls?.length ?? 0) === 0 &&
        !showApprovalHere &&
        !showQuestionHere ? (
        <div className="v-streaming-output-frame is-waiting">
          <span className="v-streaming-shimmer-bar" aria-hidden="true" />
          <div style={{ display: "flex", alignItems: "center", gap: 8, color: "var(--text-muted)", fontSize: 13 }}>
            <AsymmetricInfinityMark size={17} active />
            <span className="v-shimmer-text">正在组织回答</span>
          </div>
        </div>
      ) : null}

      {messageArtifacts.length > 0 ? (
        <div className="v-artifact-cards">
          {messageArtifacts.map((art) => (
            <div key={art.id} className="v-artifact-card">
              <button
                type="button"
                className="v-ghost-btn v-artifact-open-btn"
                onClick={() => onOpenArtifact(art)}
              >
                {art.kind === "plan" ? (
                  <CompassPlanIcon size={13} />
                ) : art.kind === "math-canvas" ? (
                  <MathCurveIcon size={13} />
                ) : (
                  <FileTextIcon size={13} />
                )}
                <span className="v-artifact-title">{art.title}</span>
                <span className="v-artifact-kind-tag">
                  {art.kind === "plan"
                    ? art.meta?.approvalStatus === "awaiting_approval"
                      ? "待批准执行"
                      : art.meta?.approvalStatus === "completed"
                        ? "已完成"
                        : "计划"
                    : art.kind === "math-canvas"
                      ? "导数画板"
                      : art.kind === "svg"
                        ? "矢量图形"
                        : art.kind === "latex"
                          ? "LaTeX"
                          : "工作台"}
                </span>
                <OpenInPanelIcon size={12} />
              </button>

              {art.kind === "plan" && art.meta?.approvalStatus === "awaiting_approval" ? (
                <button
                  type="button"
                  className="v-primary-btn"
                  style={{ padding: "4px 11px", fontSize: 12 }}
                  disabled={isRunning}
                  onClick={() => void onApprovePlan(art.id)}
                >
                  批准执行
                </button>
              ) : null}
            </div>
          ))}
        </div>
      ) : null}

      {messageCheckpoints.map((cp) => (
        <CheckpointBar
          key={cp.id}
          checkpoint={cp}
          isRunning={isRunning}
          onPreview={onPreviewCheckpoint}
          onRestore={onRestoreCheckpoint}
        />
      ))}

      {(message.blindVerifications?.length ?? 0) > 0 ? (
        <BlindVerificationsBlock records={message.blindVerifications!} />
      ) : null}

      {message.status === "error" && message.errorText ? (
        <div className="v-msg-error">{message.errorText}</div>
      ) : null}

      {message.status === "interrupted" ? (
        <div className="v-interrupted-bar">
          <span>上次退出前未完成生成</span>
          <button
            type="button"
            className="v-ghost-btn v-interrupted-btn"
            disabled={isRunning}
            onClick={() => void onResumeInterrupted(message.id)}
          >
            继续生成
          </button>
        </div>
      ) : null}

      {message.status !== "streaming" ? (
        <div className="v-msg-foot v-tabular" data-always={alwaysShowFoot ? "true" : "false"}>
          {message.content ? (
            <button
              type="button"
              className="v-ghost-btn v-icon-btn"
              style={{ width: 26, height: 26 }}
              title="复制回答"
              aria-label="复制回答"
              onClick={() => void handleCopyReply()}
            >
              {copiedReply ? <CheckIcon size={13} /> : <CopyIcon size={13} />}
            </button>
          ) : null}

          {message.content ? (
            <button
              type="button"
              className="v-ghost-btn v-blind-trigger"
              disabled={isRunning || hasRunningBlind}
              title="剥离原答案上下文独立盲算重解并比对结论"
              aria-label="盲算复核"
              onClick={async () => {
                setBlindTriggering(true);
                try {
                  await onBlindVerify(message.id);
                } finally {
                  setBlindTriggering(false);
                }
              }}
            >
              <BlindVerifyIcon size={13} />
              <span>{hasRunningBlind ? "盲算中…" : "盲算复核"}</span>
            </button>
          ) : null}

          {isLastAssistant && message.status !== "interrupted" ? (
            <button
              type="button"
              className="v-ghost-btn v-icon-btn"
              style={{ width: 26, height: 26 }}
              disabled={isRunning}
              title="重新生成回答"
              aria-label="重新生成"
              onClick={() => void onRegenerate(message.id)}
            >
              <RefreshIcon size={13} />
            </button>
          ) : null}

          {branchInfo ? (
            <BranchSwitcher
              info={branchInfo}
              disabled={isRunning}
              onSwitch={(id) => void onSwitchBranch(id)}
            />
          ) : null}

          {message.steered ? <span className="v-steered-tag">已按新指令转向</span> : null}
          {message.status === "stopped" && !message.steered ? <span>已停止生成</span> : null}

          {usageParts.map((part, idx) => (
            <span key={idx}>{part}</span>
          ))}
        </div>
      ) : null}
    </div>
  );
};

export const MessageList: React.FC<MessageListProps> = ({
  messages,
  branchByMessageId,
  checkpoints,
  artifacts,
  pendingApproval,
  pendingQuestion,
  modelLabel,
  isRunning,
  onRegenerate,
  onBlindVerify,
  onEditAndResend,
  onSwitchBranch,
  onResumeInterrupted,
  onRespondApproval,
  onRespondQuestion,
  onOpenArtifact,
  onApprovePlan,
  onSaveCodeToWorkbench,
  onPreviewCheckpoint,
  onRestoreCheckpoint,
  onQuoteSelection,
  onFillStarterPrompt,
}) => {
  const areaRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const levelSliderRef = useRef<HTMLInputElement>(null);
  const stickToBottomRef = useRef(true);
  const [activeTurnIdx, setActiveTurnIdx] = useState(0);
  const [selectionBubble, setSelectionBubble] = useState<{
    text: string;
    x: number;
    y: number;
  } | null>(null);

  const userTurns = useMemo(() => messages.filter((m) => m.role === "user"), [messages]);
  const lastAssistantId = useMemo(
    () => messages.filter((m) => m.role === "assistant").at(-1)?.id ?? null,
    [messages],
  );
  const standaloneCheckpoints = useMemo(
    () => checkpoints.filter((cp) => cp.messageId === null),
    [checkpoints],
  );

  const updateActiveTurnFromScroll = () => {
    const el = scrollRef.current;
    if (!el || userTurns.length < 3) return;
    const anchors = el.querySelectorAll<HTMLElement>("[data-turn-anchor]");
    const containerTop = el.getBoundingClientRect().top + 88;
    let bestIdx = 0;
    anchors.forEach((node, idx) => {
      if (node.getBoundingClientRect().top <= containerTop) {
        bestIdx = idx;
      }
    });
    setActiveTurnIdx(bestIdx);
  };

  const handleScroll = () => {
    setSelectionBubble(null);
    const el = scrollRef.current;
    if (!el) return;
    const distance = el.scrollHeight - el.scrollTop - el.clientHeight;
    stickToBottomRef.current = distance < 72;
    updateActiveTurnFromScroll();
  };

  useEffect(() => {
    const el = scrollRef.current;
    if (!el || !stickToBottomRef.current) return;
    el.scrollTop = el.scrollHeight;
    updateActiveTurnFromScroll();
  }, [messages, pendingApproval, pendingQuestion]);

  useEffect(() => {
    const el = scrollRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => {
      if (!stickToBottomRef.current) return;
      el.scrollTop = el.scrollHeight;
      updateActiveTurnFromScroll();
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [messages.length]);

  useEffect(() => {
    const checkSelection = () => {
      const root = areaRef.current;
      if (!root) return;
      const extracted = extractSelectionWithLatex(root);
      if (!extracted) {
        setSelectionBubble(null);
        return;
      }
      const rootRect = root.getBoundingClientRect();
      const x = Math.max(
        56,
        Math.min(rootRect.width - 70, extracted.rect.left - rootRect.left + extracted.rect.width * 0.5),
      );
      const y = Math.max(54, extracted.rect.top - rootRect.top - 36);
      setSelectionBubble({ text: extracted.text, x, y });
    };

    const onMouseUp = () => window.setTimeout(checkSelection, 10);
    const onSelectionChange = () => {
      const sel = window.getSelection();
      if (!sel || sel.isCollapsed) setSelectionBubble(null);
    };

    window.addEventListener("mouseup", onMouseUp);
    document.addEventListener("selectionchange", onSelectionChange);
    return () => {
      window.removeEventListener("mouseup", onMouseUp);
      document.removeEventListener("selectionchange", onSelectionChange);
    };
  }, []);

  const scrollToTurn = (messageId: string, idx: number) => {
    const el = scrollRef.current;
    if (!el) return;
    const target = el.querySelector<HTMLElement>(`[data-turn-anchor="${messageId}"]`);
    if (target) {
      stickToBottomRef.current = false;
      setActiveTurnIdx(idx);
      target.scrollIntoView({ behavior: "smooth", block: "start" });
    }
  };

  if (messages.length === 0) {
    return (
      <div className="v-empty-stage">
        <DerivativeFieldCanvas sliderRef={levelSliderRef} />
        <div className="v-empty-fg">
          <span style={{ color: "var(--accent)", opacity: 0.94 }}>
            <VatreMark size={44} />
          </span>
          <h1 className="v-empty-title">准备就绪</h1>
          <p className="v-empty-sub">
            {modelLabel ? `当前模型：${modelLabel}` : "选择一个模型，开始新的数学或工程对话"}
          </p>
          <div className="v-field-tools">
            <input
              ref={levelSliderRef}
              type="range"
              min="-1.9"
              max="1.9"
              step="0.05"
              defaultValue="-0.25"
              className="v-level-slider"
              aria-label="调节水平参数 k 查看交点实根"
              title="拖动调节水平线 y = k，查看函数图像实根交点"
            />
            {onFillStarterPrompt ? (
              <button
                type="button"
                className="v-ghost-btn v-starter-btn"
                onClick={() => onFillStarterPrompt(STARTER_DERIVATIVE_PROMPT)}
              >
                <span>试一道导数题</span>
                <ArrowRightMiniIcon size={12} />
              </button>
            ) : null}
          </div>
        </div>
      </div>
    );
  }

  return (
    <div ref={areaRef} className="v-messages-area">
      {selectionBubble ? (
        <button
          type="button"
          className="v-selection-pill"
          style={{ left: selectionBubble.x, top: selectionBubble.y }}
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => {
            onQuoteSelection(selectionBubble.text);
            setSelectionBubble(null);
            window.getSelection()?.removeAllRanges();
          }}
        >
          <QuoteAskIcon size={12} />
          <span>引用追问</span>
        </button>
      ) : null}

      {userTurns.length >= 3 ? (
        <nav className="v-turn-rail" aria-label="对话轮次导轨">
          {userTurns.map((turn, idx) => (
            <button
              key={turn.id}
              type="button"
              className="v-turn-tick"
              data-active={idx === activeTurnIdx ? "true" : "false"}
              title={turn.content.slice(0, 48)}
              aria-label={`跳至第 ${idx + 1} 轮提问`}
              onClick={() => scrollToTurn(turn.id, idx)}
            >
              <span className="v-turn-line" />
              <span className="v-turn-tooltip">
                {turn.content.replace(/\s+/gu, " ").slice(0, 32)}
              </span>
            </button>
          ))}
        </nav>
      ) : null}

      <div ref={scrollRef} className="v-messages-scroll v-scroll" onScroll={handleScroll}>
        <div className="v-messages-inner">
          {messages.map((msg) =>
            msg.role === "user" ? (
              <UserMessageItem
                key={msg.id}
                message={msg}
                branchInfo={branchByMessageId[msg.id]}
                isRunning={isRunning}
                onEditAndResend={onEditAndResend}
                onSwitchBranch={onSwitchBranch}
              />
            ) : (
                <AssistantMessageItem
                key={msg.id}
                message={msg}
                branchInfo={branchByMessageId[msg.id]}
                messageCheckpoints={checkpoints.filter((cp) => cp.messageId === msg.id)}
                messageArtifacts={artifacts.filter(
                  (a) => a.messageId === msg.id || (msg.artifactIds?.includes(a.id) ?? false),
                )}
                pendingApproval={pendingApproval}
                pendingQuestion={pendingQuestion}
                isLastAssistant={msg.id === lastAssistantId}
                isRunning={isRunning}
                onRegenerate={onRegenerate}
                onBlindVerify={onBlindVerify}
                onSwitchBranch={onSwitchBranch}
                onResumeInterrupted={onResumeInterrupted}
                onRespondApproval={onRespondApproval}
                onRespondQuestion={onRespondQuestion}
                onOpenArtifact={onOpenArtifact}
                onApprovePlan={onApprovePlan}
                onSaveCodeToWorkbench={onSaveCodeToWorkbench}
                onPreviewCheckpoint={onPreviewCheckpoint}
                onRestoreCheckpoint={onRestoreCheckpoint}
              />
            ),
          )}

          {standaloneCheckpoints.map((cp) => (
            <CheckpointBar
              key={cp.id}
              checkpoint={cp}
              isRunning={isRunning}
              onPreview={onPreviewCheckpoint}
              onRestore={onRestoreCheckpoint}
            />
          ))}
        </div>
      </div>
    </div>
  );
};
