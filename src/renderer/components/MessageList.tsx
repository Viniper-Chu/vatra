import React, { useEffect, useMemo, useRef, useState } from "react";
import type { BranchSiblingInfo } from "../../shared/branch-tree";
import type { ChatMessage, ThinkingSegment } from "../../shared/protocol";
import { renderMarkdownHtml } from "../lib/markdown";
import { DerivativeFieldCanvas } from "./DerivativeFieldCanvas";
import {
  CheckIcon,
  ChevronIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  CopyIcon,
  EditPencilIcon,
  RefreshIcon,
  VatreMark,
} from "./Icons";

interface MessageListProps {
  messages: ChatMessage[];
  branchByMessageId: Record<string, BranchSiblingInfo>;
  modelLabel?: string;
  isRunning: boolean;
  onRegenerate: (assistantMessageId: string) => Promise<void>;
  onEditAndResend: (userMessageId: string, newContent: string) => Promise<void>;
  onSwitchBranch: (targetMessageId: string) => Promise<void>;
  onResumeInterrupted: (assistantMessageId: string) => Promise<void>;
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

  const activeSeg = segments.find((s) => s.endedAt == null);
  const totalTokens = segments.reduce((sum, seg) => sum + seg.tokens, 0);
  const totalMs = segments.reduce((sum, seg) => {
    if (seg.endedAt != null) return sum + seg.durationMs;
    return sum + (liveTickMs ?? seg.durationMs);
  }, 0);

  const headText = activeSeg
    ? "正在思考"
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
        {activeSeg ? <span className="v-dot v-dot-pulse" /> : null}
        <span style={{ display: "inline-flex", alignItems: "center", gap: 8 }}>
          <span>{headText}</span>
          <span>{formatDuration(totalMs)}</span>
          <span>{totalTokens} tokens</span>
        </span>
      </button>

      {expanded ? (
        <div className="v-thinking-body">
          {segments.map((seg) => {
            const segMs = seg.endedAt != null ? seg.durationMs : (liveTickMs ?? seg.durationMs);
            return (
              <div key={seg.index}>
                {segments.length > 1 ? (
                  <div className="v-thinking-seg-tag v-tabular" style={{ display: "flex", gap: 8 }}>
                    <span>第 {seg.index + 1} 段</span>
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

const AssistantMessageItem: React.FC<{
  message: ChatMessage;
  branchInfo?: BranchSiblingInfo;
  isLastAssistant: boolean;
  isRunning: boolean;
  onRegenerate: (assistantMessageId: string) => Promise<void>;
  onSwitchBranch: (targetMessageId: string) => Promise<void>;
  onResumeInterrupted: (assistantMessageId: string) => Promise<void>;
}> = ({
  message,
  branchInfo,
  isLastAssistant,
  isRunning,
  onRegenerate,
  onSwitchBranch,
  onResumeInterrupted,
}) => {
  const [copiedReply, setCopiedReply] = useState(false);
  const proseRef = useRef<HTMLDivElement>(null);

  const renderedHtml = useMemo(() => renderMarkdownHtml(message.content), [message.content]);

  const handleCopyReply = async () => {
    await navigator.clipboard.writeText(message.content);
    setCopiedReply(true);
    window.setTimeout(() => setCopiedReply(false), 1500);
  };

  const handleProseClick = async (e: React.MouseEvent<HTMLDivElement>) => {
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
    Boolean(message.steered);

  return (
    <div className="v-msg-assistant">
      <ThinkingBlock
        segments={message.thinkingSegments}
        isStreaming={message.status === "streaming"}
      />

      {message.content ? (
        <div
          ref={proseRef}
          className="v-prose"
          onClick={(e) => void handleProseClick(e)}
          dangerouslySetInnerHTML={{ __html: renderedHtml }}
        />
      ) : message.status === "streaming" && message.thinkingSegments.length === 0 ? (
        <div style={{ display: "flex", alignItems: "center", gap: 6, color: "var(--text-muted)", fontSize: 13 }}>
          <span className="v-dot v-dot-pulse" />
        </div>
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
  modelLabel,
  isRunning,
  onRegenerate,
  onEditAndResend,
  onSwitchBranch,
  onResumeInterrupted,
}) => {
  const scrollRef = useRef<HTMLDivElement>(null);
  const stickToBottomRef = useRef(true);
  const [activeTurnIdx, setActiveTurnIdx] = useState(0);

  const userTurns = useMemo(() => messages.filter((m) => m.role === "user"), [messages]);
  const lastAssistantId = useMemo(
    () => messages.filter((m) => m.role === "assistant").at(-1)?.id ?? null,
    [messages],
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
  }, [messages]);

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
        <DerivativeFieldCanvas />
        <div className="v-empty-fg">
          <span style={{ color: "var(--accent)", opacity: 0.92 }}>
            <VatreMark size={44} />
          </span>
          <h1 className="v-empty-title">准备就绪</h1>
          <p className="v-empty-sub">
            {modelLabel ? `当前模型：${modelLabel}` : "选择一个模型，开始新的数学或工程对话"}
          </p>
        </div>
      </div>
    );
  }

  return (
    <div className="v-messages-area">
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
                isLastAssistant={msg.id === lastAssistantId}
                isRunning={isRunning}
                onRegenerate={onRegenerate}
                onSwitchBranch={onSwitchBranch}
                onResumeInterrupted={onResumeInterrupted}
              />
            ),
          )}
        </div>
      </div>
    </div>
  );
};
