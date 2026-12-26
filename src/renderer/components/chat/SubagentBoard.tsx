import React, { useState } from "react";
import { formatSeconds } from "../../../shared/display-units";
import { PERMISSION_MODE_LABELS, type MultiAgentCollaborationTrace, type SubagentRunRecord, type ToolCallRecord } from "../../../shared/protocol";
import { callRpc } from "../../lib/desktop-api";
import { MarkdownView } from "./MarkdownView";
import { AsymmetricInfinityMark, ChevronIcon, SplitModelIcon, StopSquareIcon } from "../Icons";

const STATUS = { queued: "排队中", running: "执行中", completed: "已完成", error: "未完成", stopped: "已停止" };
const REASON = { phase: "规划或问询阶段", task: "主任务指定", settings: "设置限制" };

const ChildRow: React.FC<{
  run: SubagentRunRecord;
  sessionId: string;
  operations: ToolCallRecord[];
  live: boolean;
}> = ({ run, sessionId, operations, live }) => {
  const [open, setOpen] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [notice, setNotice] = useState("");
  const active = live && (run.status === "running" || run.status === "queued");
  const waiting = active && operations.some(t => t.status === "awaiting_approval");
  const status = !active && (run.status === "running" || run.status === "queued") ? "stopped" : run.status;
  const access = run.readOnly ? "只读" : run.permissionMode ? PERMISSION_MODE_LABELS[run.permissionMode] : "执行";
  const reason = run.readOnlyReason ? REASON[run.readOnlyReason] : run.permissionMode ? "跟随主会话" : "历史任务";
  const latest = operations.at(-1);
  const stop = async () => {
    setStopping(true);
    try {
      const result = await callRpc("chat.stopSubagent", { sessionId, subagentId: run.id });
      if (!result.stopped) setNotice("该任务已结束");
    } catch {
      setNotice("停止失败，请重试");
    } finally { setStopping(false); }
  };
  return (
    <div className="v-child-row">
      <div className="v-child-line">
        <button type="button" className="v-ghost-btn v-child-open" aria-expanded={open} onClick={() => setOpen(!open)}>
          <ChevronIcon size={11} rotated={open} />
          <span className="v-child-title" title={run.title}>{run.title}</span>
          <span className="v-child-access" data-full={!run.readOnly && run.permissionMode === "full"}>{access}</span>
          <span className="v-child-state v-tabular" data-status={status}>{waiting ? "待审批" : STATUS[status]}</span>
        </button>
        {active && <button type="button" className="v-ghost-btn v-icon-btn v-child-stop"
          aria-label={"停止子任务 " + run.title} title="仅停止此子任务" disabled={stopping}
          onClick={() => void stop()}><StopSquareIcon size={11} /></button>}
      </div>
      {notice && <div className="v-child-detail" role="status">{notice}</div>}
      {!open && active && latest && <div className="v-child-now">{latest.title.replace("[" + run.title + "] ", "")}</div>}
      {open && (
        <div className="v-child-detail">
          <div className="v-child-meta v-tabular">
            <span>{run.roleLabel}</span><span>{run.modelLabel}</span><span>{reason}</span>
            <span>{run.toolCallCount} 次调用</span>
            {run.completedAt && <span>{formatSeconds(Math.max(0, run.completedAt - run.startedAt))}</span>}
            {run.retried && <span>已重试</span>}
          </div>
          <div className="v-child-task">{run.task}</div>
          {run.toolSummaries.map((summary, i) => {
            const tool = run.toolResults?.[i];
            const record = operations.find(t => t.id === tool?.id);
            const state = record?.status ?? tool?.status;
            const label = state === "denied" ? "已拦截" : state === "awaiting_approval" ? "待审批" :
              state === "error" ? "失败" : state === "completed" ? "成功" : state === "running" ? active ? "执行中" : "已中止" : "调用";
            const body = record?.output || tool?.detail || record?.target;
            return (
              <details className="v-child-operation" key={tool?.id ?? i}>
                <summary><span data-status={state}>{label}</span> {record?.title.replace("[" + run.title + "] ", "") || summary}</summary>
                <pre className="v-scroll">{body || summary}</pre>
              </details>
            );
          })}
          {run.outputSummary && <MarkdownView className="v-prose v-child-result" source={run.outputSummary} />}
        </div>
      )}
    </div>
  );
};

export const SubagentBoard: React.FC<{
  runs: SubagentRunRecord[];
  sessionId: string;
  calls: ToolCallRecord[];
  multiAgent?: MultiAgentCollaborationTrace;
  isStreaming: boolean;
}> = ({ runs, sessionId, calls, multiAgent, isStreaming }) => {
  const [open, setOpen] = useState(true);
  if (!runs.length) return null;
  const done = runs.filter(r => r.status === "completed").length;
  const active = isStreaming && runs.some(r => r.status === "running" || r.status === "queued");
  return (
    <section className="v-subagent-board">
      <button type="button" className="v-ghost-btn v-child-header v-tabular" aria-expanded={open} onClick={() => setOpen(!open)}>
        {active ? <AsymmetricInfinityMark size={14} active /> : <SplitModelIcon size={14} />}
        <span>子智能体</span>
        <span>{done}/{runs.length} 完成</span>
        <ChevronIcon size={11} rotated={open} />
      </button>
      {open && <div className="v-child-group">
        {runs.map(run => <ChildRow key={run.id} sessionId={sessionId} run={run}
          operations={calls.filter(c => c.subagentId === run.id)} live={isStreaming} />)}
        {multiAgent?.partialFailureNote && <div className="v-child-detail">{multiAgent.partialFailureNote}</div>}
        {multiAgent && (multiAgent.sharedBlackboard.length > 0 || multiAgent.crossReviewSummary) && (
          <details className="v-child-operation">
            <summary>共享信息与交叉审查</summary>
            {multiAgent.sharedBlackboard.map((b,i) => <p key={i}>{b.roleLabel} / {b.title}　{b.summary}</p>)}
            {multiAgent.crossReviewSummary && <p>{multiAgent.crossReviewSummary}</p>}
          </details>
        )}
      </div>}
    </section>
  );
};
