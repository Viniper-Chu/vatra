import React, { useState } from "react";
import type { SessionGoalState } from "../../shared/protocol";
import { CheckIcon, ChevronDownIcon, CloseIcon, TargetGoalIcon } from "./Icons";

interface GoalBannerProps {
  goalState: SessionGoalState;
  onDismiss: () => Promise<void>;
}

const GOAL_STATUS_LABELS: Record<SessionGoalState["status"], string> = {
  active: "推进中",
  verifying: "自动核验中",
  achieved: "已达成",
  paused: "已暂停",
  failed: "未达标",
};

export const GoalBanner: React.FC<GoalBannerProps> = ({ goalState, onDismiss }) => {
  const [expanded, setExpanded] = useState(false);

  const total = goalState.criteria.length;
  const passed = goalState.criteria.filter((c) => c.status === "passed").length;
  const hasFiniteCap = goalState.maxIterations > 0 && Number.isFinite(goalState.maxIterations);
  const ratio =
    goalState.status === "achieved"
      ? 100
      : total > 0
        ? Math.round((passed / total) * 100)
        : hasFiniteCap
          ? Math.min(92, Math.round((goalState.currentIteration / Math.max(1, goalState.maxIterations)) * 80))
          : Math.min(92, 16 + goalState.currentIteration * 12);

  return (
    <div className="v-goal-banner-wrap">
      <div className="v-goal-banner" data-status={goalState.status}>
        <div
          className="v-goal-progress-line"
          style={{ width: `${ratio}%` }}
          aria-hidden="true"
        />
        <button
          type="button"
          className="v-ghost-btn v-goal-main-btn"
          onClick={() => setExpanded((o) => !o)}
          title="展开或收起目标验收标准"
        >
          <span style={{ color: goalState.status === "achieved" ? "var(--success)" : "var(--accent)", display: "inline-flex" }}>
            {goalState.status === "achieved" ? <CheckIcon size={13} /> : <TargetGoalIcon size={13} />}
          </span>
          <span className="v-goal-objective">{goalState.objective}</span>
          <span className="v-goal-status-pill" data-status={goalState.status}>
            {GOAL_STATUS_LABELS[goalState.status]}
          </span>
          <span className="v-tabular v-goal-metrics">
            {total > 0
              ? `${passed}/${total} 项达标`
              : hasFiniteCap
                ? `第 ${goalState.currentIteration}/${goalState.maxIterations} 轮`
                : `第 ${goalState.currentIteration} 轮`}
          </span>
          <span className="v-goal-chevron" data-expanded={expanded ? "true" : "false"}>
            <ChevronDownIcon size={11} />
          </span>
        </button>

        <button
          type="button"
          className="v-ghost-btn v-icon-btn"
          style={{ width: 24, height: 24, flexShrink: 0 }}
          title="结束并清除当前目标横幅"
          aria-label="结束目标"
          onClick={() => void onDismiss()}
        >
          <CloseIcon size={12} />
        </button>
      </div>

      {expanded ? (
        <div className="v-goal-popover v-scroll">
          {goalState.summary ? (
            <div className="v-goal-summary">{goalState.summary}</div>
          ) : null}
          {goalState.criteria.length === 0 ? (
            <div className="v-goal-empty">模型正在拆解可验证验收标准…</div>
          ) : (
            <div className="v-goal-criteria-list">
              {goalState.criteria.map((c) => (
                <div key={c.id} className="v-goal-criterion" data-status={c.status}>
                  <span className="v-goal-criterion-dot" />
                  <div style={{ minWidth: 0, flex: 1 }}>
                    <div className="v-goal-criterion-title">{c.title}</div>
                    {c.evidence ? (
                      <div className="v-goal-criterion-evidence">{c.evidence}</div>
                    ) : null}
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      ) : null}
    </div>
  );
};
