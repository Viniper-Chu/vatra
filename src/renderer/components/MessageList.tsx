import React, { useEffect, useMemo, useRef, useState } from "react";
import type { ChatMessage, ThinkingSegment } from "../../shared/protocol";
import { renderMarkdownHtml } from "../lib/markdown";
import { CheckIcon, ChevronIcon, CopyIcon, VatreMark } from "./Icons";

interface MessageListProps {
  messages: ChatMessage[];
  modelLabel?: string;
}

function formatDuration(ms: number): string {
  const sec = Math.max(0.1, ms / 1000);
  return `${sec.toFixed(1)}s`;
}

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

  const summaryLabel = activeSeg
    ? `正在思考 · ${formatDuration(totalMs)} · ${totalTokens} tokens`
    : segments.length === 1
      ? `思考了 ${formatDuration(totalMs)} · ${totalTokens} tokens`
      : `思考了 ${segments.length} 段 · 共 ${formatDuration(totalMs)} · ${totalTokens} tokens`;

  return (
    <div className="v-thinking-block">
      <button
        type="button"
        className="v-ghost-btn v-thinking-toggle v-tabular"
        onClick={() => setExpanded((prev) => !prev)}
      >
        <ChevronIcon size={12} rotated={expanded} />
        {activeSeg ? <span className="v-dot v-dot-pulse" /> : null}
        <span>{summaryLabel}</span>
      </button>

      {expanded ? (
        <div className="v-thinking-body">
          {segments.map((seg) => {
            const segMs = seg.endedAt != null ? seg.durationMs : (liveTickMs ?? seg.durationMs);
            return (
              <div key={seg.index}>
                {segments.length > 1 ? (
                  <div className="v-thinking-seg-tag v-tabular">
                    第 {seg.index + 1} 段 · {formatDuration(segMs)} · {seg.tokens} tokens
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

const AssistantMessageItem: React.FC<{ message: ChatMessage }> = ({ message }) => {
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

      {message.status !== "streaming" ? (
        <div className="v-msg-foot v-tabular" data-always={message.status === "stopped" ? "true" : "false"}>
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
          {message.status === "stopped" ? <span>已停止生成</span> : null}
          {usageParts.length > 0 ? <span>{usageParts.join(" · ")}</span> : null}
        </div>
      ) : null}
    </div>
  );
};

export const MessageList: React.FC<MessageListProps> = ({ messages, modelLabel }) => {
  const scrollRef = useRef<HTMLDivElement>(null);
  const stickToBottomRef = useRef(true);

  const handleScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    const distance = el.scrollHeight - el.scrollTop - el.clientHeight;
    stickToBottomRef.current = distance < 72;
  };

  useEffect(() => {
    const el = scrollRef.current;
    if (!el || !stickToBottomRef.current) return;
    el.scrollTop = el.scrollHeight;
  }, [messages]);

  if (messages.length === 0) {
    return (
      <div className="v-empty-stage">
        <span style={{ color: "var(--accent)", opacity: 0.92 }}>
          <VatreMark size={44} />
        </span>
        <h1 className="v-empty-title">准备就绪</h1>
        <p className="v-empty-sub">
          {modelLabel ? `当前模型：${modelLabel}` : "选择一个模型，开始新的数学或工程对话"}
        </p>
      </div>
    );
  }

  return (
    <div ref={scrollRef} className="v-messages-scroll v-scroll" onScroll={handleScroll}>
      <div className="v-messages-inner">
        {messages.map((msg) =>
          msg.role === "user" ? (
            <div key={msg.id} className="v-msg-user-wrap">
              <div className="v-msg-user">{msg.content}</div>
            </div>
          ) : (
            <AssistantMessageItem key={msg.id} message={msg} />
          ),
        )}
      </div>
    </div>
  );
};
