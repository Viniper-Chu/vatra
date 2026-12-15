import React, { useMemo, useState } from "react";
import { folderBaseName } from "../../../shared/path-utils";
import type {
  BackgroundJobItem,
  CheckpointDetail,
  GitWorkspaceStatus,
  PlanHandoffRecord,
  SandboxStatusDetail,
  TaskStepItem,
  WorkbenchArtifact,
  WorkbenchTab,
  WorkspaceCheckpoint,
} from "../../../shared/protocol";
import { renderMarkdownHtml } from "../../lib/markdown";
import {
  AsymmetricInfinityMark,
  CheckIcon,
  CompassPlanIcon,
  DiffSplitIcon,
  FolderIcon,
  GitCommitIcon,
  HistoryUndoIcon,
  QuoteAskIcon,
  RefreshIcon,
  TerminalIcon,
} from "../Icons";
import { UnifiedDiffView } from "../chat/UnifiedDiffView";

const PLAN_APPROVAL_LABELS: Record<string, string> = {
  draft: "草稿方案",
  awaiting_approval: "待确认执行",
  approved: "正在执行",
  incomplete: "未确认完成，请先核对执行记录",
  completed: "已落地完成",
};

export interface WorkbenchDiffPaneProps {
  isRunning: boolean;
  checkpoints: WorkspaceCheckpoint[];
  diffDetail: CheckpointDetail | null;
  sandboxInfo: SandboxStatusDetail | null;
  gitStatus?: GitWorkspaceStatus | null;
  gitDiffText?: string;
  gitSelectedPath?: string | null;
  onRefreshGitStatus?: () => Promise<void>;
  onSelectGitFileDiff?: (relativePath: string) => Promise<void>;
  onCommitGitChanges?: (
    message: string,
    paths?: string[],
  ) => Promise<{ ok: boolean; commitHash: string; summary: string }>;
  onPreviewCheckpoint: (checkpointId: string) => Promise<void>;
  onRestoreCheckpoint: (checkpointId: string) => Promise<void>;
}

export const WorkbenchDiffPane: React.FC<WorkbenchDiffPaneProps> = ({
  isRunning,
  checkpoints,
  diffDetail,
  sandboxInfo,
  gitStatus,
  gitDiffText,
  gitSelectedPath,
  onRefreshGitStatus,
  onSelectGitFileDiff,
  onCommitGitChanges,
  onPreviewCheckpoint,
  onRestoreCheckpoint,
}) => {
  const [confirmRestoreCpId, setConfirmRestoreCpId] = useState<string | null>(null);
  const [gitSelectedPaths, setGitSelectedPaths] = useState<string[]>([]);
  const [gitCommitMsg, setGitCommitMsg] = useState("");
  const [gitCommitBusy, setGitCommitBusy] = useState(false);
  const [gitNotice, setGitNotice] = useState<{ text: string; isError?: boolean } | null>(null);

  return (
<div className="v-workbench-sec">
  {onRefreshGitStatus ? (
    <div className="v-grouped-panel" style={{ padding: "10px 11px", marginBottom: 10 }}>
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, marginBottom: 6 }}>
        <div style={{ display: "inline-flex", alignItems: "center", gap: 6, fontSize: 12.5, fontWeight: 600 }}>
          <GitCommitIcon size={13} />
          <span>Git 工作区改动</span>
          {gitStatus?.isGitRepo && gitStatus.branch ? (
            <span className="v-usage-conn-tag">{gitStatus.branch}</span>
          ) : null}
        </div>
        <button
          type="button"
          className="v-ghost-btn v-icon-btn"
          style={{ width: 24, height: 24 }}
          title="刷新 Git 状态"
          aria-label="刷新 Git 状态"
          onClick={() => void onRefreshGitStatus()}
        >
          <RefreshIcon size={12} />
        </button>
      </div>

      {!gitStatus || !gitStatus.isGitRepo ? (
        <div style={{ fontSize: 12, color: "var(--text-muted)" }}>
          当前绑定目录尚未初始化 Git 仓库。
        </div>
      ) : gitStatus.files.length === 0 ? (
        <div style={{ fontSize: 12, color: "var(--text-muted)" }}>
          工作区干净，暂无未提交的文件改动。
        </div>
      ) : (
        <div style={{ display: "flex", flexDirection: "column", gap: 7 }}>
          <div className="v-git-file-list v-scroll">
            {gitStatus.files.map((f) => {
              const checked = gitSelectedPaths.includes(f.relativePath);
              const badgeText =
                f.status === "added"
                  ? "A"
                  : f.status === "deleted"
                    ? "D"
                    : f.status === "renamed"
                      ? "R"
                      : f.status === "untracked"
                        ? "?"
                        : "M";
              return (
                <div
                  key={f.relativePath}
                  className="v-git-file-row"
                  data-selected={gitSelectedPath === f.relativePath ? "true" : undefined}
                >
                  <input
                    type="checkbox"
                    checked={checked}
                    aria-label={`选择提交 ${f.relativePath}`}
                    onChange={(e) => {
                      setGitSelectedPaths((prev) =>
                        e.target.checked
                          ? [...prev, f.relativePath]
                          : prev.filter((p) => p !== f.relativePath),
                      );
                    }}
                  />
                  <span className="v-git-badge" data-status={f.status}>
                    {badgeText}
                  </span>
                  <button
                    type="button"
                    className="v-git-path-btn"
                    title={f.relativePath}
                    onClick={() => void onSelectGitFileDiff?.(f.relativePath)}
                  >
                    {f.relativePath}
                  </button>
                </div>
              );
            })}
          </div>

          {gitSelectedPath ? (
            <div className="v-diff-file">
              <div className="v-diff-file-head">
                <span>{gitSelectedPath}</span>
              </div>
              <pre className="v-diff-code v-scroll">
                {gitDiffText?.trim() ? gitDiffText : "（该文件当前无文本行差异，可能是新建未跟踪或二进制文件）"}
              </pre>
            </div>
          ) : null}

          {onCommitGitChanges ? (
            <div style={{ display: "flex", gap: 6, marginTop: 2 }}>
              <input
                type="text"
                className="v-input"
                style={{ flex: 1, fontSize: 12, padding: "5px 8px" }}
                value={gitCommitMsg}
                placeholder="输入本地 Git Commit 摘要…"
                onChange={(e) => setGitCommitMsg(e.target.value)}
              />
              <button
                type="button"
                className="v-primary-btn"
                style={{ padding: "5px 10px", fontSize: 12, whiteSpace: "nowrap" }}
                disabled={gitCommitBusy || !gitCommitMsg.trim()}
                onClick={async () => {
                  if (!gitCommitMsg.trim()) return;
                  setGitCommitBusy(true);
                  setGitNotice(null);
                  try {
                    const chosen = gitSelectedPaths.length > 0 ? gitSelectedPaths : undefined;
                    const res = await onCommitGitChanges(gitCommitMsg.trim(), chosen);
                    setGitCommitMsg("");
                    setGitSelectedPaths([]);
                    setGitNotice({ text: `已提交 ${res.commitHash.slice(0, 7)}: ${res.summary}` });
                  } catch (err) {
                    setGitNotice({
                      text: err instanceof Error ? err.message : String(err),
                      isError: true,
                    });
                  } finally {
                    setGitCommitBusy(false);
                  }
                }}
              >
                {gitCommitBusy
                  ? "提交中…"
                  : gitSelectedPaths.length > 0
                    ? `提交 (${gitSelectedPaths.length})`
                    : "提交全部"}
              </button>
            </div>
          ) : null}

          {gitNotice ? (
            <div
              style={{
                fontSize: 11.5,
                color: gitNotice.isError ? "var(--danger)" : "var(--success)",
              }}
            >
              {gitNotice.text}
            </div>
          ) : null}
        </div>
      )}
    </div>
  ) : null}

  {sandboxInfo?.active ? (
    <div className="v-grouped-panel" style={{ padding: "8px 10px", marginBottom: 10 }}>
      <div style={{ display: "flex", justifyContent: "space-between", fontSize: 12, fontWeight: 500, marginBottom: 6 }}>
        <span>安全副本沙盒改动</span>
        <span className="v-tabular" style={{ color: "var(--text-muted)" }}>
          {sandboxInfo.changedFiles.length} 项
        </span>
      </div>
      {sandboxInfo.changedFiles.length === 0 ? (
        <div style={{ fontSize: 12, color: "var(--text-muted)" }}>副本中尚无文件修改</div>
      ) : (
        sandboxInfo.changedFiles.map((f) => (
          <div key={f.relativePath} className="v-sandbox-file-row">
            <span className="v-diff-action" data-action={f.status === "added" ? "created" : f.status}>
              {f.status === "added" ? "新增" : f.status === "deleted" ? "删除" : "修改"}
            </span>
            <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
              {f.relativePath}
            </span>
          </div>
        ))
      )}
    </div>
  ) : null}

  {checkpoints.length === 0 ? (
    <div className="v-workbench-empty">
      <DiffSplitIcon size={20} />
      <div className="v-workbench-empty-title">暂无文件检查点</div>
      <div className="v-workbench-empty-sub">
        智能体在绑定目录内创建或编辑文件时，会自动记录可审阅与撤回的改动快照。
      </div>
    </div>
  ) : (
    <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
      {checkpoints.map((cp) => {
        const totalAdd = cp.files.reduce((s, f) => s + f.addedLines, 0);
        const totalDel = cp.files.reduce((s, f) => s + f.removedLines, 0);
        const isActiveDiff = diffDetail?.checkpoint.id === cp.id;
        return (
          <div key={cp.id} className="v-grouped-panel" style={{ padding: "8px 10px" }}>
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
              <button
                type="button"
                className="v-ghost-btn"
                style={{ padding: "2px 6px", fontSize: 12.5, fontWeight: 500, flex: 1, justifyContent: "flex-start" }}
                onClick={() => void onPreviewCheckpoint(cp.id)}
              >
                <HistoryUndoIcon size={12} />
                <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                  {cp.label}
                </span>
              </button>
              <span className="v-tabular" style={{ fontSize: 11.5 }}>
                <span style={{ color: "var(--success)" }}>+{totalAdd}</span>{" "}
                <span style={{ color: "var(--danger)" }}>-{totalDel}</span>
              </span>
              {cp.reverted ? (
                <span style={{ fontSize: 11, color: "var(--text-muted)" }}>已撤回</span>
              ) : (
                <button
                  type="button"
                  className="v-ghost-btn"
                  style={{
                    padding: "2px 7px",
                    fontSize: 11.5,
                    color: confirmRestoreCpId === cp.id ? "var(--danger)" : "var(--accent)",
                  }}
                  disabled={isRunning}
                  onClick={async () => {
                    if (confirmRestoreCpId !== cp.id) {
                      setConfirmRestoreCpId(cp.id);
                      return;
                    }
                    setConfirmRestoreCpId(null);
                    await onRestoreCheckpoint(cp.id);
                  }}
                >
                  {confirmRestoreCpId === cp.id ? "确认恢复" : "撤回"}
                </button>
              )}
            </div>

            {isActiveDiff && diffDetail ? (
              <div className="v-workbench-diff-list">
                {diffDetail.diffs.map((d) => (
                  <div key={d.relativePath} className="v-diff-file" style={{ marginTop: 8 }}>
                    <div className="v-diff-file-head">
                      <span>{d.relativePath}</span>
                      <span className="v-tabular">
                        <span style={{ color: "var(--success)" }}>+{d.addedLines}</span>{" "}
                        <span style={{ color: "var(--danger)" }}>-{d.removedLines}</span>
                      </span>
                    </div>
                    <UnifiedDiffView
                      beforeText={d.beforeText}
                      afterText={d.afterText}
                      filePath={d.relativePath}
                      maxHeight={340}
                    />
                  </div>
                ))}
              </div>
            ) : null}
          </div>
        );
      })}
    </div>
  )}
</div>
  );
};

export interface WorkbenchPlanPaneProps {
  isRunning: boolean;
  planArtifacts: WorkbenchArtifact[];
  activePlan: WorkbenchArtifact | null;
  planHandoffs: PlanHandoffRecord[];
  taskSteps?: TaskStepItem[];
  workspaceDir?: string | null;
  artifactsCount?: number;
  checkpointsCount?: number;
  onJumpTab?: (tab: WorkbenchTab) => void;
  onRevealWorkspace?: () => void;
  onSelectArtifact: (id: string | null) => void;
  onApprovePlan: (artifactId: string, note?: string) => Promise<void>;
  onQuotePlanToComposer: (text: string) => void;
}

export const WorkbenchPlanPane: React.FC<WorkbenchPlanPaneProps> = ({
  isRunning,
  planArtifacts,
  activePlan,
  planHandoffs,
  taskSteps = [],
  workspaceDir = null,
  artifactsCount = 0,
  checkpointsCount = 0,
  onJumpTab,
  onRevealWorkspace,
  onSelectArtifact,
  onApprovePlan,
  onQuotePlanToComposer,
}) => {
  const [planNote, setPlanNote] = useState("");
  const [approvingPlan, setApprovingPlan] = useState(false);

  const activePlanHtml = useMemo(
    () => (activePlan ? renderMarkdownHtml(activePlan.content) : ""),
    [activePlan],
  );

  const doneStepCount = taskSteps.filter((s) => s.status === "done" || s.status === "skipped").length;
  const hasSessionTelemetry =
    taskSteps.length > 0 || Boolean(workspaceDir) || artifactsCount > 0 || checkpointsCount > 0;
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
      {taskSteps.length > 0 || workspaceDir ? (
        <div className="v-wb-claude-card">
          <div className="v-wb-claude-card-head">
            <span>进度</span>
            {taskSteps.length > 0 ? (
              <span className="v-wb-claude-count v-tabular">
                {doneStepCount}/{taskSteps.length}
              </span>
            ) : null}
          </div>
          {taskSteps.length > 0 ? (
            <div className="v-wb-progress-list">
              {taskSteps.map((step, idx) => (
                <div key={`${idx}-${step.title}`} className="v-wb-progress-item" data-status={step.status}>
                  <span className="v-wb-step-dot" data-status={step.status} aria-hidden="true">
                    {step.status === "done" ? <CheckIcon size={10} /> : null}
                  </span>
                  <div className="v-wb-progress-text">
                    <div className="v-wb-progress-title">{step.title}</div>
                    {step.note ? <div className="v-wb-progress-note">{step.note}</div> : null}
                  </div>
                </div>
              ))}
            </div>
          ) : (
            <div className="v-wb-progress-empty">当前回合暂无拆分的执行步骤</div>
          )}
        </div>
      ) : null}

      {workspaceDir || artifactsCount > 0 || checkpointsCount > 0 ? (
        <div className="v-wb-claude-card">
          <div className="v-wb-claude-card-head">
            <span>本次会话中已使用</span>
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
                <span className="v-wb-used-right">.../{folderBaseName(workspaceDir)}</span>
              </button>
            ) : null}
            {artifactsCount > 0 ? (
              <button
                type="button"
                className="v-wb-used-row"
                onClick={() => onJumpTab?.("preview")}
              >
                <span className="v-wb-used-left">
                  <CompassPlanIcon size={13} />
                  <span>会话产出工件</span>
                </span>
                <span className="v-wb-used-right v-tabular">{artifactsCount} 份</span>
              </button>
            ) : null}
            {checkpointsCount > 0 ? (
              <button
                type="button"
                className="v-wb-used-row"
                onClick={() => onJumpTab?.("diff")}
              >
                <span className="v-wb-used-left">
                  <DiffSplitIcon size={13} />
                  <span>文件变更快照</span>
                </span>
                <span className="v-wb-used-right v-tabular">{checkpointsCount} 次</span>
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
              {art.title}
            </button>
          ))}
        </div>
      ) : null}

      {activePlan ? (
        <div className="v-workbench-plan-card">
          <div className="v-workbench-toolbar">
            <div className="v-workbench-art-title">{activePlan.title}</div>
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

export interface WorkbenchJobsPaneProps {
  backgroundJobs: BackgroundJobItem[];
  currentSessionId: string | null;
  onRefreshJobs?: () => Promise<void>;
  onKillJob?: (jobId: string) => Promise<void>;
}

export const WorkbenchJobsPane: React.FC<WorkbenchJobsPaneProps> = ({
  backgroundJobs,
  currentSessionId,
  onRefreshJobs,
  onKillJob,
}) => {
  return (
<div className="v-workbench-sec">
  <div className="v-workbench-toolbar">
    <div className="v-workbench-art-title">
      <TerminalIcon size={14} />
      <span className="v-workbench-art-title-text">后台托管进程</span>
    </div>
    {onRefreshJobs ? (
      <button
        type="button"
        className="v-ghost-btn"
        style={{ padding: "4px 9px", fontSize: 12 }}
        onClick={() => void onRefreshJobs()}
      >
        <RefreshIcon size={12} />
        <span>刷新</span>
      </button>
    ) : null}
  </div>

  {backgroundJobs.length === 0 ? (
    <div className="v-workbench-empty">
      <TerminalIcon size={24} />
      <div>暂无后台运行中的托管进程</div>
      <div style={{ fontSize: 11.5 }}>
        当 Agent 通过 `job_start` 启动开发服务器或长时脚本时，此处可实时查看日志尾部与终止进程组
      </div>
    </div>
  ) : (
    <div className="v-jobs-list">
      {[...backgroundJobs]
        .sort((a, b) => {
          const aCur = currentSessionId && a.sessionId === currentSessionId ? 0 : 1;
          const bCur = currentSessionId && b.sessionId === currentSessionId ? 0 : 1;
          if (aCur !== bCur) return aCur - bCur;
          return b.startedAt - a.startedAt;
        })
        .map((job) => (
          <div key={job.id} className="v-job-card" data-status={job.status}>
            <div className="v-job-head">
              <div style={{ display: "flex", alignItems: "center", gap: 6, minWidth: 0, flex: 1 }}>
                {job.status === "running" ? <AsymmetricInfinityMark size={13} active /> : null}
                <span className="v-job-cmd" title={job.command}>
                  {job.command}
                </span>
              </div>
              <span className="v-job-status-pill" data-status={job.status}>
                {job.status === "running"
                  ? "运行中"
                  : job.status === "killed"
                    ? "已终止"
                    : job.status === "failed"
                      ? "异常退出"
                      : "已退出"}
              </span>
            </div>
            <div className="v-job-meta v-tabular">
              <span>{job.id}</span>
              {job.pid ? <span>PID {job.pid}</span> : null}
              <span>
                {job.totalBytes < 1024
                  ? `${job.totalBytes} B`
                  : `${(job.totalBytes / 1024).toFixed(1)} KB`}
              </span>
            </div>
            <pre className="v-job-output v-scroll">{job.outputTail || "（尚无标准输出）"}</pre>
            {job.status === "running" && onKillJob ? (
              <div style={{ display: "flex", justifyContent: "flex-end" }}>
                <button
                  type="button"
                  className="v-ghost-btn"
                  style={{ padding: "4px 10px", fontSize: 12, color: "var(--danger)" }}
                  onClick={() => void onKillJob(job.id)}
                >
                  终止进程组
                </button>
              </div>
            ) : null}
          </div>
        ))}
    </div>
  )}
</div>
  );
};
