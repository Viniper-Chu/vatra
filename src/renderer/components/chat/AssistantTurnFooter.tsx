import React, { useEffect, useState } from "react";
import type { BranchSiblingInfo } from "../../../shared/branch-tree";
import type { ChatMessage, InteractionTelemetryInput } from "../../../shared/protocol";
import {
  BlindVerifyIcon,
  CheckIcon,
  ClockMiniIcon,
  CopyIcon,
  RefreshIcon,
  ThumbDownIcon,
  ThumbUpIcon,
} from "../Icons";
import { BranchSwitcher } from "./ToolCallsTimeline";

export interface AssistantTurnFooterProps {
  message: ChatMessage;
  branchInfo?: BranchSiblingInfo;
  hasFileModifications: boolean;
  lastModifiedAt: number | null;
  isLastAssistant: boolean;
  isRunning: boolean;
  copiedReply: boolean;
  hasRunningBlind: boolean;
  onCopyReply: () => Promise<void>;
  onBlindVerify: () => Promise<void>;
  onRegenerate: (assistantMessageId: string) => Promise<void>;
  onSwitchBranch: (targetMessageId: string) => Promise<void>;
  onFeedback: (vote: "up" | "down") => Promise<void>;
  onRecordTelemetry?: (input: InteractionTelemetryInput) => void;
}

export function formatAbsoluteTime(ts: number, nowTs = Date.now()): string {
  const d = new Date(ts);
  const now = new Date(nowTs);
  const sameDay =
    d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate();
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  if (sameDay) return `${hh}:${mm}`;
  const mo = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  return `${mo}-${dd} ${hh}:${mm}`;
}

export function formatRelativeModifiedAgo(modifiedAt: number, nowTs = Date.now()): string {
  const diffMs = Math.max(0, nowTs - modifiedAt);
  const mins = Math.floor(diffMs / 60_000);
  if (mins < 1) return "刚刚修改";
  if (mins < 60) return `${mins} 分钟前修改`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours} 小时前修改`;
  const days = Math.floor(hours / 24);
  return `${days} 天前修改`;
}

export const AssistantTurnFooter: React.FC<AssistantTurnFooterProps> = ({
  message,
  branchInfo,
  hasFileModifications,
  lastModifiedAt,
  isLastAssistant,
  isRunning,
  copiedReply,
  hasRunningBlind,
  onCopyReply,
  onBlindVerify,
  onRegenerate,
  onSwitchBranch,
  onFeedback,
}) => {
  const [nowTick, setNowTick] = useState(() => Date.now());
  const [submittingVote, setSubmittingVote] = useState(false);

  useEffect(() => {
    const id = window.setInterval(() => setNowTick(Date.now()), 30_000);
    return () => window.clearInterval(id);
  }, []);

  if (message.status === "streaming") return null;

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

  const completedTs = message.updatedAt || message.createdAt;
  const clockLabel = formatAbsoluteTime(completedTs, nowTick);
  const modifiedLabel =
    hasFileModifications && lastModifiedAt
      ? formatRelativeModifiedAgo(lastModifiedAt, nowTick)
      : null;

  return (
    <div className="v-msg-foot v-msg-foot-always v-tabular" data-always="true">
      <span className="v-msg-time-pill" title={new Date(completedTs).toLocaleString("zh-CN")}>
        <ClockMiniIcon size={11} />
        <span>{clockLabel}</span>
      </span>

      {modifiedLabel ? (
        <span className="v-msg-modified-pill" title={new Date(lastModifiedAt!).toLocaleString("zh-CN")}>
          <span>{modifiedLabel}</span>
        </span>
      ) : null}

      <div className="v-msg-foot-actions">
        {message.content ? (
          <button
            type="button"
            className="v-ghost-btn v-icon-btn"
            style={{ width: 26, height: 26 }}
            title="复制回答"
            aria-label="复制回答"
            onClick={() => void onCopyReply()}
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
            onClick={() => void onBlindVerify()}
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

        <div className="v-feedback-group" role="group" aria-label="输出体验评价">
          <button
            type="button"
            className="v-ghost-btn v-icon-btn v-feedback-btn"
            style={{ width: 25, height: 25 }}
            data-active={message.feedback === "up" ? "true" : "false"}
            disabled={submittingVote}
            title="本轮输出满意"
            aria-label="满意"
            onClick={async () => {
              setSubmittingVote(true);
              try {
                await onFeedback("up");
              } finally {
                setSubmittingVote(false);
              }
            }}
          >
            <ThumbUpIcon size={12} />
          </button>
          <button
            type="button"
            className="v-ghost-btn v-icon-btn v-feedback-btn"
            style={{ width: 25, height: 25 }}
            data-active={message.feedback === "down" ? "true" : "false"}
            disabled={submittingVote}
            title="本轮输出需改进"
            aria-label="需改进"
            onClick={async () => {
              setSubmittingVote(true);
              try {
                await onFeedback("down");
              } finally {
                setSubmittingVote(false);
              }
            }}
          >
            <ThumbDownIcon size={12} />
          </button>
        </div>
      </div>

      {message.steered ? <span className="v-steered-tag">已按新指令转向</span> : null}
      {message.status === "stopped" && !message.steered ? <span>已停止生成</span> : null}

      {usageParts.map((part, idx) => (
        <span key={idx} className="v-msg-usage-item">{part}</span>
      ))}
    </div>
  );
};
