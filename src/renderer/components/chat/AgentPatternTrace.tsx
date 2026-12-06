import React, { useState } from "react";
import type {
  AgentStepRecord,
  MemoryTurnTrace,
  PromptChainStageRecord,
  QualityLoopTrace,
  TurnPatternTrace,
} from "../../../shared/protocol";
import { AsymmetricInfinityMark, ChevronIcon, CheckIcon, RefreshIcon, ShieldIcon } from "../Icons";

function clipText(raw: string | undefined, maxLen = 140): string {
  const s = (raw ?? "").replace(/\s+/gu, " ").trim();
  if (!s) return "";
  return s.length > maxLen ? `${s.slice(0, maxLen - 1)}…` : s;
}

export const AgentTopologyBar: React.FC<{
  trace?: TurnPatternTrace;
  agentSteps?: AgentStepRecord[];
  isStreaming: boolean;
  reactExpanded: boolean;
  onToggleReact: () => void;
}> = ({ trace, agentSteps, isStreaming, reactExpanded, onToggleReact }) => {
  const stepCount = agentSteps?.length ?? 0;
  const hasRoute = Boolean(trace?.route);
  const hasChain = Boolean(trace?.promptChain && trace.promptChain.length > 0);
  const hasQuality = Boolean(trace?.qualityLoop);
  const hasMulti = Boolean(trace?.multiAgent);
  const hasMemory = Boolean(
    trace?.memory && (trace.memory.recalled.length > 0 || trace.memory.saved.length > 0),
  );
  const hasPlanRev = Boolean(trace?.planRevisions && trace.planRevisions.length > 0);
  const hasHitl = Boolean(trace?.hitlDecisions && trace.hitlDecisions.length > 0);

  if (
    !hasRoute &&
    stepCount === 0 &&
    !hasChain &&
    !hasQuality &&
    !hasMulti &&
    !hasMemory &&
    !hasPlanRev &&
    !hasHitl
  ) {
    return null;
  }

  return (
    <div className="v-pattern-bar" aria-label="Agent 推理与执行拓扑">
      {trace?.route ? (
        <span
          className="v-pattern-pill"
          data-tone={trace.route.kind === "clarify_fallback" ? "warn" : "route"}
          title={`${trace.route.reason}（置信度 ${Math.round(trace.route.confidence * 100)}%）`}
        >
          <span>路由: {trace.route.label}</span>
          {trace.route.rerouted ? <span className="v-pattern-subtag">已重路由</span> : null}
        </span>
      ) : null}

      {stepCount > 0 ? (
        <button
          type="button"
          className="v-ghost-btn v-pattern-pill-btn v-tabular"
          data-active={reactExpanded ? "true" : "false"}
          onClick={onToggleReact}
          title={reactExpanded ? "收起 ReAct 分步推理与观察轨迹" : "展开查看 ReAct 思考 / 行动 / 观察全过程"}
        >
          <ChevronIcon size={10} rotated={reactExpanded} />
          <span>ReAct {stepCount} 步</span>
          {isStreaming ? <AsymmetricInfinityMark size={11} active /> : null}
        </button>
      ) : null}

      {hasPlanRev ? (
        <span className="v-pattern-pill" data-tone="neutral">
          计划调整 {trace!.planRevisions!.length} 次
        </span>
      ) : null}
      {hasChain ? (
        <span className="v-pattern-pill" data-tone="neutral">
          提示词链 {trace!.promptChain!.length} 阶段
        </span>
      ) : null}
      {hasQuality ? (
        <span
          className="v-pattern-pill"
          data-tone={trace!.qualityLoop!.status === "passed" ? "success" : "neutral"}
        >
          {trace!.qualityLoop!.mode === "reflection" ? "自我反思" : "评估优化"}
        </span>
      ) : null}
      {hasMulti ? (
        <span className="v-pattern-pill" data-tone="neutral">
          多智能体协同
        </span>
      ) : null}
      {hasMemory ? (
        <span className="v-pattern-pill" data-tone="neutral">
          记忆 {trace!.memory!.recalled.length > 0 ? `召回${trace!.memory!.recalled.length}` : ""}
          {trace!.memory!.recalled.length > 0 && trace!.memory!.saved.length > 0 ? "/" : ""}
          {trace!.memory!.saved.length > 0 ? `写入${trace!.memory!.saved.length}` : ""}
        </span>
      ) : null}
      {hasHitl ? (
        <span className="v-pattern-pill" data-tone="warn">
          <ShieldIcon size={10} />
          <span>人工审核 {trace!.hitlDecisions!.length} 次</span>
        </span>
      ) : null}
    </div>
  );
};

export const ReActTimelineView: React.FC<{
  steps: AgentStepRecord[];
  expanded: boolean;
}> = ({ steps, expanded }) => {
  if (!expanded || steps.length === 0) return null;

  return (
    <div className="v-react-timeline" aria-label="ReAct 交替推理轨迹">
      {steps.map((step) => (
        <div key={step.stepIndex} className="v-react-step">
          <div className="v-react-step-head v-tabular">
            <span className="v-react-step-index">第 {step.stepIndex + 1} 轮</span>
            <span className="v-react-phase-label">
              {step.toolCalls.length > 0 ? "思考 (Reason) -> 行动 (Act) -> 观察 (Observe)" : "思考与收口判断"}
            </span>
          </div>

          {step.reasoning ? (
            <div className="v-react-row" data-kind="reason">
              <span className="v-react-tag">思考</span>
              <span className="v-react-text">{clipText(step.reasoning, 200)}</span>
            </div>
          ) : null}

          {step.toolCalls.map((tc) => (
            <div key={tc.id} className="v-react-call-group">
              <div className="v-react-row" data-kind="act">
                <span className="v-react-tag">行动</span>
                <span className="v-react-text">
                  <code>{tc.name}</code> {clipText(tc.argsJson, 120)}
                </span>
              </div>
              <div className="v-react-row" data-kind={tc.isError ? "error" : "observe"}>
                <span className="v-react-tag">{tc.isError ? "异常" : "观察"}</span>
                <span className="v-react-text">{clipText(tc.output, 180) || "（无文本输出）"}</span>
              </div>
            </div>
          ))}
        </div>
      ))}
    </div>
  );
};

const CHAIN_STATUS_LABELS: Record<PromptChainStageRecord["status"], string> = {
  running: "执行中",
  retrying: "重试修正",
  passed: "校验通过",
  failed: "失败",
};

export const PromptChainBlock: React.FC<{
  stages?: PromptChainStageRecord[];
  isStreaming: boolean;
}> = ({ stages, isStreaming }) => {
  const hasRunning = Boolean(stages?.some((s) => s.status === "running" || s.status === "retrying"));
  const [expanded, setExpanded] = useState<boolean>(() => isStreaming && hasRunning);
  if (!stages || stages.length === 0) return null;

  const passedCount = stages.filter((s) => s.status === "passed").length;

  return (
    <div className="v-pattern-card">
      <button
        type="button"
        className="v-ghost-btn v-thinking-toggle"
        onClick={() => setExpanded((o) => !o)}
      >
        <ChevronIcon size={12} rotated={expanded} />
        {isStreaming && hasRunning ? <AsymmetricInfinityMark size={14} active /> : <CheckIcon size={12} />}
        <span className={isStreaming && hasRunning ? "v-shimmer-text" : undefined}>
          提示词链流水线 ({passedCount}/{stages.length} 阶段完成)
        </span>
      </button>

      {expanded ? (
        <div className="v-pattern-card-body">
          {stages.map((st) => (
            <div key={st.index} className="v-pattern-stage-row" data-status={st.status}>
              <div className="v-pattern-stage-head">
                <span className="v-pattern-stage-name">{st.name}</span>
                <span className="v-pattern-stage-badge v-tabular">
                  {CHAIN_STATUS_LABELS[st.status]}
                  {st.attempts > 1 ? ` (第${st.attempts}次)` : ""}
                </span>
              </div>
              {st.validationNote ? (
                <div className="v-pattern-stage-note">{st.validationNote}</div>
              ) : null}
              {st.outputSummary ? (
                <div className="v-pattern-stage-summary">{st.outputSummary}</div>
              ) : null}
            </div>
          ))}
        </div>
      ) : null}
    </div>
  );
};

export const QualityLoopBlock: React.FC<{
  loop?: QualityLoopTrace;
  isStreaming: boolean;
}> = ({ loop, isStreaming }) => {
  const [expanded, setExpanded] = useState<boolean>(() => loop?.status === "running");
  if (!loop) return null;

  const modeTitle = loop.mode === "reflection" ? "自我反思与修正" : "评估器-优化器闭环";
  const statusLabel =
    loop.status === "running"
      ? "迭代评估中"
      : loop.status === "passed"
        ? `已达标 (${loop.rounds.at(-1)?.score ?? "-"} 分)`
        : `达上限保留最优 (${loop.rounds.length} 轮)`;

  return (
    <div className="v-pattern-card">
      <button
        type="button"
        className="v-ghost-btn v-thinking-toggle"
        onClick={() => setExpanded((o) => !o)}
      >
        <ChevronIcon size={12} rotated={expanded} />
        {isStreaming && loop.status === "running" ? (
          <AsymmetricInfinityMark size={14} active />
        ) : (
          <RefreshIcon size={12} />
        )}
        <span className={isStreaming && loop.status === "running" ? "v-shimmer-text" : undefined}>
          {modeTitle} - {statusLabel}
        </span>
      </button>

      {expanded ? (
        <div className="v-pattern-card-body">
          {loop.criteria.length > 0 ? (
            <div className="v-pattern-criteria-row">
              {loop.criteria.map((c, idx) => (
                <span key={idx} className="v-mcp-tool-pill">
                  {c}
                </span>
              ))}
            </div>
          ) : null}

          {loop.rounds.map((r) => (
            <div key={r.round} className="v-pattern-stage-row" data-status={r.passed ? "passed" : "retrying"}>
              <div className="v-pattern-stage-head">
                <span className="v-pattern-stage-name">
                  第 {r.round} 轮 ({r.evaluatorLabel})
                </span>
                <span className="v-pattern-stage-badge v-tabular">
                  {r.score} 分 / {r.passed ? "通过" : "需优化"}
                </span>
              </div>
              {r.sympyNote ? (
                <div className="v-pattern-stage-note">SymPy 校验：{r.sympyNote}</div>
              ) : null}
              {r.issues.length > 0 ? (
                <ul className="v-pattern-issues">
                  {r.issues.map((iss, j) => (
                    <li key={j}>{iss}</li>
                  ))}
                </ul>
              ) : null}
              {r.revisionSummary ? (
                <div className="v-pattern-stage-summary">优化修订：{r.revisionSummary}</div>
              ) : null}
            </div>
          ))}

          {loop.unresolvedNote ? (
            <div className="v-pattern-stage-note">{loop.unresolvedNote}</div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
};

export const MemoryTraceStrip: React.FC<{
  memory?: MemoryTurnTrace;
}> = ({ memory }) => {
  const [open, setOpen] = useState(false);
  if (!memory || (memory.recalled.length === 0 && memory.saved.length === 0)) {
    return null;
  }

  return (
    <div className="v-memory-trace-strip">
      <button
        type="button"
        className="v-ghost-btn v-thinking-toggle"
        onClick={() => setOpen((v) => !v)}
      >
        <ChevronIcon size={11} rotated={open} />
        <span>
          长期记忆检索与沉淀（召回 {memory.recalled.length} / 更新 {memory.saved.length}）
        </span>
      </button>

      {open ? (
        <div className="v-pattern-card-body">
          {memory.recalled.length > 0 ? (
            <div className="v-pattern-stage-summary">
              已按任务相关性召回：
              {memory.recalled
                .map((m) => `${m.name}[${m.scope === "project" ? "项目" : "全局"}/${m.type}, 相关度 ${m.score}]`)
                .join("；")}
            </div>
          ) : null}
          {memory.saved.length > 0 ? (
            <div className="v-pattern-stage-summary">
              本次沉淀：
              {memory.saved
                .map((m) => `${m.name}(${m.deduplicated ? "已去重更新" : "新增保存"})`)
                .join("；")}
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
};
