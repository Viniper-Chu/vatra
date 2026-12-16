import React, { useMemo, useState } from "react";
import {
  baseFileName,
  folderBaseName,
  HIDDEN_ORCHESTRATION_TOOLS,
  safeJsonParseObj,
} from "../../../shared/path-utils";
import type {
  ChatMessage,
  PlanHandoffRecord,
  SessionGoalState,
  TaskStepItem,
  WorkbenchArtifact,
  WorkbenchTab,
  WorkspaceCheckpoint,
} from "../../../shared/protocol";
import { renderMarkdownHtml } from "../../lib/markdown";
import { HoverScrollLabel } from "../HoverScrollLabel";
import {
  AsymmetricInfinityMark,
  CheckIcon,
  CompassPlanIcon,
  DiffSplitIcon,
  FolderIcon,
  QuoteAskIcon,
} from "../Icons";

const PLAN_APPROVAL_LABELS: Record<string, string> = {
  draft: "草稿方案",
  awaiting_approval: "待确认执行",
  approved: "正在执行",
  incomplete: "未确认完成，请先核对执行记录",
  completed: "已落地完成",
};

interface SessionChangedFileSummary {
  path: string;
  action: "created" | "modified" | "deleted";
  added: number;
  removed: number;
}

export interface WorkbenchProgressPaneProps {
  isRunning: boolean;
  messages?: ChatMessage[];
  checkpoints?: WorkspaceCheckpoint[];
  artifacts?: WorkbenchArtifact[];
  goalState?: SessionGoalState | null;
  planArtifacts: WorkbenchArtifact[];
  activePlan: WorkbenchArtifact | null;
  planHandoffs: PlanHandoffRecord[];
  taskSteps?: TaskStepItem[];
  workspaceDir?: string | null;
  onJumpTab?: (tab: WorkbenchTab) => void;
  onRevealWorkspace?: () => void;
  onPreviewFile?: (filePath: string) => void;
  onSelectArtifact: (id: string | null) => void;
  onApprovePlan: (artifactId: string, note?: string) => Promise<void>;
  onQuotePlanToComposer: (text: string) => void;
}

function deriveToolActivitySteps(messages: ChatMessage[], isRunning: boolean): TaskStepItem[] {
  const latestAssistant = [...messages].reverse().find((m) => m.role === "assistant");
  if (!latestAssistant) return [];
  const visibleCalls = (latestAssistant.toolCalls ?? []).filter(
    (tc) => !HIDDEN_ORCHESTRATION_TOOLS.has(tc.name),
  );
  if (visibleCalls.length === 0) return [];

  const stages: TaskStepItem[] = [];
  const readCalls = visibleCalls.filter((tc) =>
    ["read_file", "list_files", "search_text", "search_question_bank", "web_search", "web_fetch"].includes(tc.name),
  );
  const editCalls = visibleCalls.filter((tc) => ["write_file", "edit_file"].includes(tc.name));
  const execCalls = visibleCalls.filter((tc) =>
    !["read_file", "list_files", "search_text", "search_question_bank", "web_search", "web_fetch", "write_file", "edit_file"].includes(tc.name),
  );

  const stageStatus = (items: typeof visibleCalls): TaskStepItem["status"] => {
    if (items.some((i) => i.status === "running")) return "in_progress";
    if (items.every((i) => i.status === "error" || i.isError)) return "failed";
    return "done";
  };

  if (readCalls.length > 0) {
    stages.push({
      id: "derived-read",
      title: "勘察工作区与检索资料",
      status: stageStatus(readCalls),
      note: `共查阅 ${readCalls.length} 项文件或检索请求`,
    });
  }
  if (editCalls.length > 0) {
    stages.push({
      id: "derived-edit",
      title: "编写与修改工作区文件",
      status: stageStatus(editCalls),
      note: `涉及 ${editCalls.length} 次文件创建或修订`,
    });
  }
  if (execCalls.length > 0) {
    stages.push({
      id: "derived-exec",
      title: "执行工具或验证命令",
      status: stageStatus(execCalls),
      note: `共运行 ${execCalls.length} 项任务调用`,
    });
  }
  stages.push({
    id: "derived-final",
    title: "整理结果并交付回复",
    status: isRunning ? (stages.every((s) => s.status === "done") ? "in_progress" : "pending") : "done",
  });
  return stages;
}

export const WorkbenchProgressPane: React.FC<WorkbenchProgressPaneProps> = ({
  isRunning,
  messages = [],
  checkpoints = [],
  artifacts = [],
  goalState = null,
  planArtifacts,
  activePlan,
  planHandoffs,
  taskSteps = [],
  workspaceDir = null,
  onJumpTab,
  onRevealWorkspace,
  onPreviewFile,
  onSelectArtifact,
  onApprovePlan,
  onQuotePlanToComposer,
}) => {
  const [planNote, setPlanNote] = useState("");
  const [approvingPlan, setApprovingPlan] = useState(false);
  const [showAllFiles, setShowAllFiles] = useState(false);
  const [expandedNotes, setExpandedNotes] = useState<Record<string, boolean>>({});

  const activePlanHtml = useMemo(
    () => (activePlan ? renderMarkdownHtml(activePlan.content) : ""),
    [activePlan],
  );

  const resolvedProgress = useMemo(() => {
    if (taskSteps.length > 0) {
      return { steps: taskSteps, source: "steps" as const };
    }
    const fromMsgs = [...messages].reverse().find((m) => (m.taskSteps?.length ?? 0) > 0)?.taskSteps ?? [];
    if (fromMsgs.length > 0) {
      return { steps: fromMsgs, source: "steps" as const };
    }
    if (goalState && goalState.criteria.length > 0) {
      return {
        steps: goalState.criteria.map((c) => ({
          id: c.id,
          title: c.title,
          status: (c.status === "passed"
            ? "done"
            : c.status === "failed"
              ? "failed"
              : c.status === "in_progress"
                ? "in_progress"
                : "pending") as TaskStepItem["status"],
          ...(c.evidence ? { note: c.evidence } : {}),
        })),
        source: "goal" as const,
      };
    }
    const derived = deriveToolActivitySteps(messages, isRunning);
    if (derived.length > 0) {
      return { steps: derived, source: "derived" as const };
    }
    return { steps: [] as TaskStepItem[], source: "empty" as const };
  }, [taskSteps, messages, goalState, isRunning]);

  const changedFiles = useMemo(() => {
    const byPath = new Map<string, SessionChangedFileSummary>();
    for (const cp of checkpoints) {
      for (const f of cp.files) {
        const prev = byPath.get(f.relativePath);
        byPath.set(f.relativePath, {
          path: f.relativePath,
          action: prev?.action === "created" ? "created" : f.action,
          added: (prev?.added ?? 0) + f.addedLines,
          removed: (prev?.removed ?? 0) + f.removedLines,
        });
      }
    }
    for (const m of messages) {
      for (const tc of m.toolCalls ?? []) {
        if (tc.status !== "completed") continue;
        if (tc.name !== "write_file" && tc.name !== "edit_file") continue;
        const args = safeJsonParseObj(tc.argsJson);
        const rawPath = tc.filePath || (typeof args.path === "string" ? args.path : "");
        if (!rawPath) continue;
        if (!byPath.has(rawPath)) {
          byPath.set(rawPath, {
            path: rawPath,
            action: tc.fileActionKind ?? (tc.name === "write_file" ? "created" : "modified"),
            added: tc.diffStat?.added ?? 0,
            removed: tc.diffStat?.removed ?? 0,
          });
        }
      }
    }
    return [...byPath.values()];
  }, [checkpoints, messages]);

  const effectiveSteps = resolvedProgress.steps;
  const doneStepCount = effectiveSteps.filter((s) => s.status === "done" || s.status === "skipped").length;
  const progressPct = effectiveSteps.length > 0 ? Math.round((doneStepCount / effectiveSteps.length) * 100) : 0;
  const allStepsDone = effectiveSteps.length > 0 && doneStepCount === effectiveSteps.length && !isRunning;
  const visibleChangedFiles = showAllFiles ? changedFiles : changedFiles.slice(0, 6);

  const hasSessionTelemetry =
    effectiveSteps.length > 0 ||
    Boolean(workspaceDir) ||
    changedFiles.length > 0 ||
    artifacts.length > 0 ||
    checkpoints.length > 0;
  const hasAnything = hasSessionTelemetry || planArtifacts.length > 0 || planHandoffs.length > 0;

  return (
    <div className="v-workbench-sec">
      {!hasAnything ? (
        <div className="v-workbench-empty">
          <CompassPlanIcon size={20} />
          <div className="v-workbench-empty-title">暂无执行进度与计划</div>
          <div className="v-workbench-empty-sub">
            发起多步任务或开启「规划模式」（左下角 + 菜单或 /plan）后，步骤进度、工作区与方案将固定在此处。
          </div>
        </div>
      ) : (
        <>
          {effectiveSteps.length > 0 || workspaceDir ? (
            <div className="v-wb-claude-card">
              <div className="v-wb-claude-card-head">
                <span className="v-wb-progress-head-left">
                  <span>进度</span>
                  {isRunning ? (
                    <span className="v-wb-status-pill" data-tone="running">
                      <AsymmetricInfinityMark size={12} active />
                      <span>进行中</span>
                    </span>
                  ) : allStepsDone ? (
                    <span className="v-wb-status-pill" data-tone="done">已完成</span>
                  ) : null}
                </span>
                {effectiveSteps.length > 0 ? (
                  <span className="v-wb-claude-count v-tabular">
                    {doneStepCount}/{effectiveSteps.length}
                  </span>
                ) : null}
              </div>

              {effectiveSteps.length > 0 ? (
                <>
                  <div className="v-wb-progress-track" aria-hidden="true">
                    <div
                      className="v-wb-progress-fill"
                      data-done={allStepsDone ? "true" : "false"}
                      style={{ width: `${progressPct}%` }}
                    />
                  </div>
                  <div className="v-wb-progress-list">
                    {effectiveSteps.map((step, idx) => {
                      const stepKey = step.id || `${idx}-${step.title}`;
                      const noteExpanded = Boolean(expandedNotes[stepKey]);
                      return (
                        <div key={stepKey} className="v-wb-progress-item" data-status={step.status}>
                          <span className="v-wb-step-dot" data-status={step.status} aria-hidden="true">
                            {step.status === "done" ? <CheckIcon size={10} /> : null}
                          </span>
                          <div className="v-wb-progress-text">
                            <div className="v-wb-progress-title">{step.title}</div>
                            {step.note ? (
                              <button
                                type="button"
                                className="v-wb-progress-note-btn"
                                data-expanded={noteExpanded ? "true" : "false"}
                                onClick={() =>
                                  setExpandedNotes((prev) => ({ ...prev, [stepKey]: !prev[stepKey] }))
                                }
                              >
                                {step.note}
                              </button>
                            ) : null}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </>
              ) : (
                <div className="v-wb-progress-empty">当前回合暂无拆分的执行步骤</div>
              )}
            </div>
          ) : null}

          {workspaceDir || changedFiles.length > 0 || artifacts.length > 0 || checkpoints.length > 0 ? (
            <div className="v-wb-claude-card">
              <div className="v-wb-claude-card-head">
                <span>本次会话中已使用</span>
                <span className="v-wb-claude-count v-tabular">
                  {changedFiles.length + artifacts.length + (workspaceDir ? 1 : 0)} 项
                </span>
              </div>
              <div className="v-wb-used-list">
                {workspaceDir ? (
                  <button
                    type="button"
                    className="v-wb-used-row"
                    title={workspaceDir}
                    onClick={() => onRevealWorkspace?.()}
                  >
                    <span className="v-wb-used-left">
                      <FolderIcon size={13} />
                      <span>本地工作区</span>
                    </span>
                    <HoverScrollLabel
                      className="v-wb-used-right"
                      text={`.../${folderBaseName(workspaceDir)}`}
                      title={workspaceDir}
                    />
                  </button>
                ) : null}

                {visibleChangedFiles.map((file) => (
                  <button
                    key={file.path}
                    type="button"
                    className="v-wb-file-row"
                    title={file.path}
                    onClick={() => {
                      if (onPreviewFile) onPreviewFile(file.path);
                      else onJumpTab?.("diff");
                    }}
                  >
                    <span className="v-wb-file-action" data-action={file.action}>
                      {file.action === "created" ? "新增" : file.action === "deleted" ? "删除" : "修改"}
                    </span>
                    <HoverScrollLabel
                      className="v-wb-file-name"
                      text={baseFileName(file.path)}
                      title={file.path}
                    />
                    <span className="v-wb-file-stats v-tabular">
                      {file.added > 0 ? <span className="v-diff-add">+{file.added}</span> : null}
                      {file.removed > 0 ? <span className="v-diff-del">-{file.removed}</span> : null}
                    </span>
                  </button>
                ))}

                {changedFiles.length > 6 ? (
                  <button
                    type="button"
                    className="v-ghost-btn v-wb-expand-btn"
                    onClick={() => setShowAllFiles((v) => !v)}
                  >
                    {showAllFiles ? "收起文件清单" : `展开全部 ${changedFiles.length} 个文件`}
                  </button>
                ) : null}

                {artifacts.length > 0 ? (
                  <button
                    type="button"
                    className="v-wb-used-row"
                    onClick={() => onJumpTab?.("preview")}
                  >
                    <span className="v-wb-used-left">
                      <CompassPlanIcon size={13} />
                      <span>会话产出工件</span>
                    </span>
                    <span className="v-wb-used-right v-tabular">{artifacts.length} 份</span>
                  </button>
                ) : null}

                {checkpoints.length > 0 ? (
                  <button
                    type="button"
                    className="v-wb-used-row"
                    onClick={() => onJumpTab?.("diff")}
                  >
                    <span className="v-wb-used-left">
                      <DiffSplitIcon size={13} />
                      <span>文件变更快照</span>
                    </span>
                    <span className="v-wb-used-right v-tabular">{checkpoints.length} 次</span>
                  </button>
                ) : null}
              </div>
            </div>
          ) : null}

          {planArtifacts.length > 1 ? (
            <div className="v-workbench-chip-row v-scroll">
              {planArtifacts.map((art) => (
                <button
                  key={art.id}
                  type="button"
                  className="v-ghost-btn v-workbench-chip"
                  data-active={activePlan?.id === art.id ? "true" : "false"}
                  onClick={() => onSelectArtifact(art.id)}
                >
                  <HoverScrollLabel text={art.title} />
                </button>
              ))}
            </div>
          ) : null}

          {activePlan ? (
            <div className="v-workbench-plan-card">
              <div className="v-workbench-toolbar">
                <div className="v-workbench-art-title">
                  <HoverScrollLabel className="v-workbench-art-title-text" text={activePlan.title} />
                </div>
                <span
                  className="v-plan-status-badge"
                  data-status={activePlan.meta?.approvalStatus ?? "draft"}
                >
                  {PLAN_APPROVAL_LABELS[activePlan.meta?.approvalStatus ?? "draft"] ?? "规划方案"}
                </span>
              </div>

              <div
                className="v-prose v-workbench-prose"
                dangerouslySetInnerHTML={{ __html: activePlanHtml }}
              />

              {(activePlan.meta?.approvalStatus === "awaiting_approval" ||
                activePlan.meta?.approvalStatus === "draft") ? (
                <div className="v-plan-approve-bar">
                  <input
                    type="text"
                    className="v-question-custom-input"
                    value={planNote}
                    placeholder="附带调整意见或直接批准执行（可选）"
                    onChange={(e) => setPlanNote(e.target.value)}
                  />
                  <div style={{ display: "flex", alignItems: "center", justifyContent: "flex-end", gap: 8 }}>
                    <button
                      type="button"
                      className="v-ghost-btn"
                      style={{ padding: "5px 10px", fontSize: 12 }}
                      onClick={() => onQuotePlanToComposer(`针对方案「${activePlan.title}」修改：`)}
                    >
                      <QuoteAskIcon size={12} />
                      <span>引用调整</span>
                    </button>
                    <button
                      type="button"
                      className="v-primary-btn"
                      style={{ padding: "5px 14px", fontSize: 12.5 }}
                      disabled={isRunning || approvingPlan}
                      onClick={async () => {
                        setApprovingPlan(true);
                        try {
                          await onApprovePlan(activePlan.id, planNote);
                          setPlanNote("");
                        } finally {
                          setApprovingPlan(false);
                        }
                      }}
                    >
                      {approvingPlan ? "正在移交执行…" : "批准并开始执行"}
                    </button>
                  </div>
                </div>
              ) : null}
            </div>
          ) : null}

          {planHandoffs.length > 0 ? (
            <div style={{ marginTop: 12, display: "flex", flexDirection: "column", gap: 6 }}>
              <div style={{ fontSize: 11.5, color: "var(--text-muted)", fontWeight: 500 }}>
                双模协同交接历史（{planHandoffs.length}）
              </div>
              {planHandoffs.map((h) => (
                <div key={h.index} className="v-grouped-panel" style={{ padding: "8px 10px", fontSize: 12 }}>
                  <div style={{ display: "flex", justifyContent: "space-between", fontWeight: 500 }}>
                    <span>
                      {h.plannerModelLabel} → {h.executorModelLabel}
                    </span>
                    <span style={{ color: "var(--text-muted)" }}>
                      {h.status === "completed" ? "已完成" : h.status === "handed_off" ? "已移交" : "规划中"}
                    </span>
                  </div>
                  {h.plan ? (
                    <div style={{ color: "var(--text-secondary)", marginTop: 4, whiteSpace: "pre-wrap" }}>
                      {h.plan}
                    </div>
                  ) : null}
                </div>
              ))}
            </div>
          ) : null}
        </>
      )}
    </div>
  );
};
