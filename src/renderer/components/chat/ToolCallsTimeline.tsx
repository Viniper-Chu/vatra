import React, { useEffect, useMemo, useRef, useState } from "react";
import type { BranchSiblingInfo } from "../../../shared/branch-tree";
import { fileExtBadge, isImagePath } from "../../../shared/path-utils";
import type {
  ApprovalDecision,
  PendingToolApproval,
  PlanHandoffRecord,
  TaskStepItem,
  WorkspaceCheckpoint,
} from "../../../shared/protocol";
import { renderMarkdownHtml } from "../../lib/markdown";
import {
  ArrowRightMiniIcon,
  AsymmetricInfinityMark,
  ChevronIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  FileTextIcon,
  HistoryUndoIcon,
  ImageFileIcon,
  ShieldIcon,
  SplitModelIcon,
  StepCheckIcon,
  StepDashedCircleIcon,
  StepFailedCircleIcon,
} from "../Icons";
// 从用户划选的 Range 中精准提取含 KaTeX 原始 LaTeX 的文本，避免双层 MathML 重复
export function extractSelectionWithLatex(containerRoot: HTMLElement): { text: string; rect: DOMRect } | null {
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

export function formatDuration(ms: number): string {
  const sec = Math.max(0.1, ms / 1000);
  return `${sec.toFixed(1)}s`;
}

export function resolveDeliverableImageUrl(filePath: string, workspaceDir?: string | null): string {
  if (/^(data:|https?:|file:)/iu.test(filePath)) return filePath;
  const norm = filePath.replace(/\\/gu, "/");
  if (norm.startsWith("/")) return `file://${encodeURI(norm)}`;
  if (workspaceDir) {
    const base = workspaceDir.replace(/[/\\]+$/u, "");
    return `file://${encodeURI(`${base}/${norm.replace(/^\.\//u, "")}`)}`;
  }
  return filePath;
}

export function useLiveElapsedMs(startedAt: number | null): number | null {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (startedAt === null) return;
    const id = window.setInterval(() => setNow(Date.now()), 120);
    return () => window.clearInterval(id);
  }, [startedAt]);
  if (startedAt === null) return null;
  return Math.max(0, now - startedAt);
}

export const BranchSwitcher: React.FC<{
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

export const LivePreviewBox: React.FC<{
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

export const PlanHandoffsBlock: React.FC<{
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

export const FileTypeGlyph: React.FC<{ filePath: string }> = ({ filePath }) => {
  const ext = fileExtBadge(filePath).toLowerCase();
  if (ext === "tsx" || ext === "jsx") {
    return (
      <span className="v-trace-ext-pill" data-tone="react" aria-hidden="true">
        TSX
      </span>
    );
  }
  if (ext === "ts" || ext === "js" || ext === "mjs" || ext === "cjs") {
    return (
      <span className="v-trace-ext-pill" data-tone="ts" aria-hidden="true">
        {ext.toUpperCase()}
      </span>
    );
  }
  if (ext === "css" || ext === "scss") {
    return (
      <span className="v-trace-ext-pill" data-tone="css" aria-hidden="true">
        {ext.toUpperCase()}
      </span>
    );
  }
  if (ext === "tex") {
    return (
      <span className="v-trace-ext-pill" data-tone="tex" aria-hidden="true">
        TEX
      </span>
    );
  }
  if (ext === "py") {
    return (
      <span className="v-trace-ext-pill" data-tone="py" aria-hidden="true">
        PY
      </span>
    );
  }
  if (isImagePath(filePath)) {
    return <ImageFileIcon size={12} />;
  }
  return <FileTextIcon size={12} />;
};

function formatCrossStepDependencies(
  dependsOn: string[] | undefined,
  stepIdx: number,
  allSteps: TaskStepItem[],
): string | null {
  if (!dependsOn || dependsOn.length === 0) return null;
  const resolved = dependsOn.map((depId) => {
    const idx = allSteps.findIndex((s) => s.id === depId);
    if (idx >= 0) return { label: `#${idx + 1}`, targetNum: idx + 1 };
    const m = /(?:step_|s)(\d+)$/iu.exec(depId.trim());
    if (m) return { label: `#${m[1]}`, targetNum: Number(m[1]) };
    return { label: depId, targetNum: -1 };
  });
  if (resolved.length === 1 && resolved[0]!.targetNum === stepIdx) {
    return null;
  }
  return `前置 ${resolved.map((r) => r.label).join(", ")}`;
}

export const TaskStepsBlock: React.FC<{
  steps: TaskStepItem[];
  planRevisions?: Array<{ revision: number; reason: string; updatedAt: number }>;
  isStreaming: boolean;
  createdAt: number;
  updatedAt: number;
  hideElapsed?: boolean;
}> = ({ steps, isStreaming }) => {
  const [collapsed, setCollapsed] = useState(() => !isStreaming);
  if (!steps || steps.length === 0) return null;

  const doneCount = steps.filter((s) => s.status === "done" || s.status === "skipped").length;
  const failedCount = steps.filter((s) => s.status === "failed").length;
  const allDone = doneCount === steps.length && failedCount === 0;
  const activeStep = steps.find((s) => s.status === "in_progress") ?? steps.find((s) => s.status === "pending");
  const pct = Math.max(0, Math.min(100, Math.round((doneCount / steps.length) * 100)));

  return (
    <div className="v-steps-block v-steps-claude-list">
      <button
        type="button"
        className="v-steps-collapse-head"
        aria-expanded={!collapsed}
        data-running={isStreaming && !allDone ? "true" : "false"}
        data-done={allDone ? "true" : "false"}
        data-failed={failedCount > 0 ? "true" : "false"}
        onClick={() => setCollapsed((v) => !v)}
      >
        <span className="v-steps-icon" aria-hidden="true">
          {failedCount > 0 ? (
            <StepFailedCircleIcon size={13} />
          ) : allDone ? (
            <StepCheckIcon size={13} />
          ) : (
            <StepDashedCircleIcon
              size={13}
              className={isStreaming ? "v-step-dash-active" : undefined}
            />
          )}
        </span>
        <span className="v-steps-collapse-title">执行规划</span>
        <span className="v-steps-progress-pill v-tabular">
          {doneCount}/{steps.length}
        </span>
        <span className="v-steps-mini-bar" aria-hidden="true">
          <span className="v-steps-mini-fill" style={{ width: `${pct}%` }} />
        </span>
        {collapsed ? (
          <span className="v-steps-collapsed-current">
            {failedCount > 0
              ? "存在未通过步骤"
              : allDone
                ? "全部步骤已完成"
                : activeStep
                  ? `正在进行：${activeStep.title}`
                  : "待继续推进"}
          </span>
        ) : null}
        <span className="v-link-affordance">
          <ChevronIcon size={11} rotated={!collapsed} />
        </span>
      </button>

      {!collapsed ? (
        <div className="v-steps-panel">
          {steps.map((step, idx) => {
            const depsText = formatCrossStepDependencies(step.dependsOn, idx, steps);
            return (
              <div key={step.id} className="v-steps-claude-row" data-status={step.status}>
                <span className="v-steps-icon" aria-hidden="true">
                  {step.status === "done" ? (
                    <StepCheckIcon size={13} />
                  ) : step.status === "in_progress" ? (
                    <StepDashedCircleIcon
                      size={13}
                      className={isStreaming ? "v-step-dash-active" : undefined}
                    />
                  ) : step.status === "failed" ? (
                    <StepFailedCircleIcon size={13} />
                  ) : step.status === "skipped" ? (
                    <span className="v-step-skip-dot" />
                  ) : (
                    <StepDashedCircleIcon size={13} />
                  )}
                </span>
                <span className="v-steps-title-wrap">
                  <span className="v-steps-title">{step.title}</span>
                  {depsText ? <span className="v-steps-deps v-tabular">{depsText}</span> : null}
                  {step.note ? <span className="v-steps-note">{step.note}</span> : null}
                </span>
              </div>
            );
          })}
        </div>
      ) : null}
    </div>
  );
};

export const ApprovalCard: React.FC<{
  approval: PendingToolApproval;
  onRespond: (approvalId: string, decision: ApprovalDecision, feedback?: string) => Promise<void>;
}> = ({ approval, onRespond }) => {
  const [submitting, setSubmitting] = useState(false);
  const [revising, setRevising] = useState(false);
  const [feedbackDraft, setFeedbackDraft] = useState("");

  const act = async (decision: ApprovalDecision, feedback?: string) => {
    setSubmitting(true);
    try {
      await onRespond(approval.id, decision, feedback);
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

      {revising ? (
        <div className="v-approval-revise-box">
          <input
            type="text"
            className="v-row-input v-approval-revise-input"
            value={feedbackDraft}
            placeholder="输入修改要求或参数调整意见，发回 Vatra 调整后再审核…"
            disabled={submitting}
            onChange={(e) => setFeedbackDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && feedbackDraft.trim() && !submitting) {
                e.preventDefault();
                void act("revise", feedbackDraft);
              }
            }}
          />
          <button
            type="button"
            className="v-ghost-btn"
            style={{ padding: "5px 10px", fontSize: 12 }}
            disabled={submitting}
            onClick={() => setRevising(false)}
          >
            取消
          </button>
          <button
            type="button"
            className="v-primary-btn"
            style={{ padding: "5px 12px", fontSize: 12 }}
            disabled={submitting || !feedbackDraft.trim()}
            onClick={() => void act("revise", feedbackDraft)}
          >
            发回修改
          </button>
        </div>
      ) : null}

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
          onClick={() => setRevising((v) => !v)}
        >
          修改方案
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

export const CheckpointBar: React.FC<{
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
