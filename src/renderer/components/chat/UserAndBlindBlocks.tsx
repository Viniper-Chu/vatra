import React, { useEffect, useRef, useState } from "react";
import type { BranchSiblingInfo } from "../../../shared/branch-tree";
import type { BlindVerificationRecord, ChatMessage } from "../../../shared/protocol";
import { formatRelativeCompletedAgo } from "../../../shared/turn-stream-split";
import { useRelativeClockNow } from "../../lib/relative-clock";
import { useCopyFeedback } from "../../lib/use-copy-feedback";
import { MarkdownView } from "./MarkdownView";
import { openContextMenu, type ContextMenuItem } from "../ContextMenu";
import { HoverScrollLabel } from "../HoverScrollLabel";
import { AsymmetricInfinityMark, BlindVerifyIcon, CheckIcon, ChevronIcon, CopyIcon, EditPencilIcon, QuoteAskIcon } from "../Icons";
import { UserAvatar } from "../UserAvatar";
import { BranchSwitcher, extractSelectionWithLatex } from "./ToolCallsTimeline";

export const UserMessageItem: React.FC<{
  message: ChatMessage;
  branchInfo?: BranchSiblingInfo;
  userAvatarDataUrl?: string | null;
  isRunning: boolean;
  onEditAndResend: (userMessageId: string, newContent: string) => Promise<void>;
  onSwitchBranch: (targetMessageId: string) => Promise<void>;
  onQuoteSelection: (quotedText: string) => void;
}> = ({ message, branchInfo, userAvatarDataUrl, isRunning, onEditAndResend, onSwitchBranch, onQuoteSelection }) => {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(message.content);
  const { copied, copyText } = useCopyFeedback(1400);
  const nowTick = useRelativeClockNow();
  const [submitting, setSubmitting] = useState(false);
  const userGroupRef = useRef<HTMLDivElement>(null);

  const handleCopy = () => copyText(message.content);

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

  const handleUserContextMenu = (e: React.MouseEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.stopPropagation();
    const selExtracted = userGroupRef.current ? extractSelectionWithLatex(userGroupRef.current) : null;
    const rawSel = window.getSelection()?.toString().trim() ?? "";
    const selectedText = selExtracted?.text || rawSel;
    const items: ContextMenuItem[] = [];
    if (selectedText) {
      items.push(
        {
          id: "u-quote-sel",
          label: "引用选中内容追问",
          icon: <QuoteAskIcon size={13} />,
          onSelect: () => {
            onQuoteSelection(selectedText);
            window.getSelection()?.removeAllRanges();
          },
        },
        {
          id: "u-copy-sel",
          label: "复制选中内容",
          icon: <CopyIcon size={13} />,
          onSelect: () => navigator.clipboard.writeText(selectedText),
        },
        { id: "u-sep-sel", separator: true },
      );
    }
    items.push(
      {
        id: "u-copy-all",
        label: "复制提问全文",
        icon: <CopyIcon size={13} />,
        onSelect: () => navigator.clipboard.writeText(message.content),
      },
      {
        id: "u-edit-resend",
        label: "编辑并分叉重发",
        icon: <EditPencilIcon size={13} />,
        disabled: isRunning,
        onSelect: () => {
          setDraft(message.content);
          setEditing(true);
        },
      },
    );
    openContextMenu(e.clientX, e.clientY, items);
  };

  return (
    <div
      ref={userGroupRef}
      className="v-msg-user-group"
      data-turn-anchor={message.id}
      onContextMenu={handleUserContextMenu}
    >
      {message.quotedText ? (
        <div className="v-msg-quote" title={message.quotedText}>
          <QuoteAskIcon size={11} />
          <span>{message.quotedText.replace(/\s+/gu, " ")}</span>
        </div>
      ) : null}

      <div className={userAvatarDataUrl ? "v-msg-user-wrap has-avatar" : "v-msg-user-wrap"}>
        <div className="v-msg-user">{message.content}</div>
        {userAvatarDataUrl ? (
          <UserAvatar avatarDataUrl={userAvatarDataUrl} size={26} className="v-msg-user-avatar" />
        ) : null}
      </div>

      <div className="v-msg-user-meta">
        <span className="v-msg-user-time v-tabular">
          {formatRelativeCompletedAgo(message.createdAt, nowTick, "compact")}
        </span>
        <div className="v-msg-user-actions">
          <button
            type="button"
            className="v-ghost-btn v-icon-btn"
            style={{ width: 24, height: 24 }}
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
          <button
            type="button"
            className="v-ghost-btn v-icon-btn"
            style={{ width: 24, height: 24 }}
            title="复制提问"
            aria-label="复制提问"
            onClick={() => void handleCopy()}
          >
            {copied ? <CheckIcon size={12} /> : <CopyIcon size={12} />}
          </button>
        </div>
      </div>

      {message.attachments && message.attachments.length > 0 ? (
        <div className="v-msg-attach-row">
          {message.attachments.map((att) => (
            <div key={att.id} className="v-msg-attach-chip" title={att.name}>
              {att.kind === "image" && att.previewDataUrl ? (
                <img src={att.previewDataUrl} alt={att.name} className="v-msg-attach-img" />
              ) : null}
              <HoverScrollLabel className="v-msg-attach-name" text={att.name} />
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
            <HoverScrollLabel key={file} className="v-msg-ref-chip" text={`@${file}`} />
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

export const BlindVerificationsBlock: React.FC<{ records: BlindVerificationRecord[] }> = ({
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
                  <MarkdownView
                    className="v-prose v-blind-prose"
                    source={rec.blindAnswer}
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
