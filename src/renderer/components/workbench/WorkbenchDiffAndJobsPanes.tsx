import React, { useEffect, useMemo, useRef, useState } from "react";
import { baseFileName, safeJsonParseObj } from "../../../shared/path-utils";
import type {
  BackgroundJobItem,
  ChatMessage,
  CheckpointDetail,
  GitWorkspaceStatus,
  SandboxStatusDetail,
  WorkspaceCheckpoint,
} from "../../../shared/protocol";
import { countUnifiedDiffStats, parseUnifiedDiffPatch } from "../../../shared/unified-diff";
import { HoverScrollLabel } from "../HoverScrollLabel";
import {
  AsymmetricInfinityMark,
  CopyIcon,
  DiffSplitIcon,
  ExternalOpenIcon,
  FolderOpenIcon,
  GitBranchSandboxIcon,
  GitCommitIcon,
  HistoryUndoIcon,
  RefreshIcon,
  TerminalIcon,
} from "../Icons";
import { UnifiedDiffView } from "../chat/UnifiedDiffView";
import { errorMessage } from "../../../shared/errors";

type DiffScope = "git" | "checkpoints" | "sandbox";

function splitDirAndName(relPath: string): { dir: string; name: string } {
  const clean = relPath.replace(/[/\\]+$/u, "");
  const idx = clean.lastIndexOf("/");
  if (idx <= 0) return { dir: "", name: baseFileName(clean) };
  return { dir: clean.slice(0, idx), name: clean.slice(idx + 1) };
}

interface ToolCallDiffEntry {
  id: string;
  path: string;
  action: "created" | "modified";
  added: number;
  removed: number;
  diffPatch?: string;
}

export interface WorkbenchDiffPaneProps {
  isRunning: boolean;
  messages?: ChatMessage[];
  checkpoints: WorkspaceCheckpoint[];
  diffDetail: CheckpointDetail | null;
  sandboxInfo: SandboxStatusDetail | null;
  workspaceDir?: string | null;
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
  onFileAction?: (filePath: string, action: "preview" | "open" | "reveal") => Promise<void>;
}

export const WorkbenchDiffPane: React.FC<WorkbenchDiffPaneProps> = ({
  isRunning,
  messages = [],
  checkpoints,
  diffDetail,
  sandboxInfo,
  gitStatus,
  gitDiffText = "",
  gitSelectedPath,
  onRefreshGitStatus,
  onSelectGitFileDiff,
  onCommitGitChanges,
  onPreviewCheckpoint,
  onRestoreCheckpoint,
  onFileAction,
}) => {
  const toolCallDiffs = useMemo(() => {
    const covered = new Set(checkpoints.flatMap((c) => c.files.map((f) => f.relativePath)));
    const byPath = new Map<string, ToolCallDiffEntry>();
    for (const m of messages) {
      for (const tc of m.toolCalls ?? []) {
        if (tc.status !== "completed") continue;
        if (tc.name !== "write_file" && tc.name !== "edit_file") continue;
        const args = safeJsonParseObj(tc.argsJson);
        const rawPath = (tc.filePath || (typeof args.path === "string" ? args.path : "")).trim();
        if (!rawPath || covered.has(rawPath)) continue;
        const prev = byPath.get(rawPath);
        const added = tc.diffStat?.added ?? (tc.diffPatch ? countUnifiedDiffStats(tc.diffPatch).added : 0);
        const removed = tc.diffStat?.removed ?? (tc.diffPatch ? countUnifiedDiffStats(tc.diffPatch).removed : 0);
        byPath.set(rawPath, {
          id: tc.id,
          path: rawPath,
          action: prev?.action === "created" ? "created" : (tc.fileActionKind ?? (tc.name === "write_file" ? "created" : "modified")),
          added: (prev?.added ?? 0) + added,
          removed: (prev?.removed ?? 0) + removed,
          diffPatch: tc.diffPatch || prev?.diffPatch,
        });
      }
    }
    return [...byPath.values()].reverse();
  }, [checkpoints, messages]);

  const hasSessionDiffs = checkpoints.length > 0 || toolCallDiffs.length > 0;
  const userPickedScopeRef = useRef(false);
  const [scope, setScope] = useState<DiffScope>(() =>
    gitStatus?.isGitRepo || !hasSessionDiffs ? "git" : "checkpoints",
  );
  const [confirmRestoreCpId, setConfirmRestoreCpId] = useState<string | null>(null);
  const [expandedToolDiffIds, setExpandedToolDiffIds] = useState<Record<string, boolean>>({});
  const [gitSelectedPaths, setGitSelectedPaths] = useState<string[]>([]);
  const [gitCommitMsg, setGitCommitMsg] = useState("");
  const [gitCommitBusy, setGitCommitBusy] = useState(false);
  const [gitNotice, setGitNotice] = useState<{ text: string; isError?: boolean } | null>(null);
  const autoPickedFirstRef = useRef<string | null>(null);

  useEffect(() => {
    if (diffDetail?.checkpoint.id) {
      setScope("checkpoints");
    }
  }, [diffDetail?.checkpoint.id]);

  useEffect(() => {
    if (!userPickedScopeRef.current && !gitStatus?.isGitRepo && hasSessionDiffs && scope === "git") {
      setScope("checkpoints");
    }
  }, [gitStatus?.isGitRepo, hasSessionDiffs, scope]);

  useEffect(() => {
    if (!sandboxInfo?.active && scope === "sandbox") {
      setScope(gitStatus?.isGitRepo ? "git" : "checkpoints");
    }
  }, [sandboxInfo?.active, scope, gitStatus?.isGitRepo]);

  useEffect(() => {
    if (scope !== "git" || !gitStatus?.isGitRepo || !onSelectGitFileDiff) return;
    if (gitStatus.files.length === 0) {
      autoPickedFirstRef.current = null;
      return;
    }
    const firstPath = gitStatus.files[0]!.relativePath;
    if (!gitSelectedPath && autoPickedFirstRef.current !== firstPath) {
      autoPickedFirstRef.current = firstPath;
      void onSelectGitFileDiff(firstPath).catch(() => undefined);
    }
  }, [scope, gitStatus, gitSelectedPath, onSelectGitFileDiff]);

  const gitFiles = gitStatus?.files ?? [];
  const allGitChecked =
    gitFiles.length > 0 && gitFiles.every((f) => gitSelectedPaths.includes(f.relativePath));
  const parsedGitLines = useMemo(() => parseUnifiedDiffPatch(gitDiffText), [gitDiffText]);
  const gitStats = useMemo(() => countUnifiedDiffStats(gitDiffText), [gitDiffText]);

  const cpTotals = useMemo(() => {
    let added = 0;
    let removed = 0;
    for (const cp of checkpoints) {
      for (const f of cp.files) {
        added += f.addedLines;
        removed += f.removedLines;
      }
    }
    for (const td of toolCallDiffs) {
      added += td.added;
      removed += td.removed;
    }
    return { added, removed };
  }, [checkpoints, toolCallDiffs]);

  const submitGitCommit = async () => {
    if (!onCommitGitChanges || gitCommitBusy || !gitCommitMsg.trim()) return;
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
        text: errorMessage(err),
        isError: true,
      });
    } finally {
      setGitCommitBusy(false);
    }
  };

  return (
    <div className="v-workbench-sec">
      <div className="v-codex-scope-bar">
        <div className="v-codex-scope-pills" role="tablist" aria-label="改动检视范围">
          <button
            type="button"
            role="tab"
            aria-selected={scope === "git"}
            className="v-codex-scope-btn"
            data-active={scope === "git" ? "true" : "false"}
            onClick={() => {
              userPickedScopeRef.current = true;
              setScope("git");
            }}
          >
            <span>未提交改动</span>
            {gitStatus?.isGitRepo && gitFiles.length > 0 ? (
              <span className="v-codex-scope-count v-tabular">{gitFiles.length}</span>
            ) : null}
          </button>

          <button
            type="button"
            role="tab"
            aria-selected={scope === "checkpoints"}
            className="v-codex-scope-btn"
            data-active={scope === "checkpoints" ? "true" : "false"}
            onClick={() => {
              userPickedScopeRef.current = true;
              setScope("checkpoints");
            }}
          >
            <span>回合快照</span>
            {checkpoints.length + toolCallDiffs.length > 0 ? (
              <span className="v-codex-scope-count v-tabular">
                {checkpoints.length + toolCallDiffs.length}
              </span>
            ) : null}
          </button>

          {sandboxInfo?.active ? (
            <button
              type="button"
              role="tab"
              aria-selected={scope === "sandbox"}
              className="v-codex-scope-btn"
              data-active={scope === "sandbox" ? "true" : "false"}
              onClick={() => {
                userPickedScopeRef.current = true;
                setScope("sandbox");
              }}
            >
              <span>安全沙盒</span>
              <span className="v-codex-scope-count v-tabular">
                {sandboxInfo.changedFiles.length}
              </span>
            </button>
          ) : null}
        </div>

        <div className="v-codex-scope-meta">
          {scope === "git" ? (
            <>
              {gitStatus?.isGitRepo && gitStatus.branch ? (
                <span className="v-codex-branch-pill" title={`当前分支：${gitStatus.branch}`}>
                  <GitBranchSandboxIcon size={11} />
                  <span>{gitStatus.branch}</span>
                </span>
              ) : null}
              {onRefreshGitStatus ? (
                <button
                  type="button"
                  className="v-ghost-btn v-icon-btn v-codex-icon-sm"
                  title="刷新 Git 工作区状态"
                  aria-label="刷新 Git 状态"
                  onClick={() => void onRefreshGitStatus()}
                >
                  <RefreshIcon size={12} />
                </button>
              ) : null}
            </>
          ) : scope === "checkpoints" && hasSessionDiffs ? (
            <span className="v-codex-diff-stats v-tabular">
              <span className="v-codex-stat-add">+{cpTotals.added}</span>
              <span className="v-codex-stat-del">-{cpTotals.removed}</span>
            </span>
          ) : null}
        </div>
      </div>

      {scope === "git" ? (
        !gitStatus || !gitStatus.isGitRepo ? (
          <div className="v-codex-empty">
            <GitCommitIcon size={20} />
            <div className="v-codex-empty-title">未连接 Git 仓库</div>
            <div className="v-codex-empty-sub">
              {checkpoints.length > 0
                ? "当前目录未初始化 Git 仓库；可点击上方「回合快照」查看助手编辑历史。"
                : "绑定已初始化 Git 的工作目录后，可在此实时检视未提交改动与提交。"}
            </div>
          </div>
        ) : gitFiles.length === 0 ? (
          <div className="v-codex-empty">
            <GitCommitIcon size={20} />
            <div className="v-codex-empty-title">工作区干净</div>
            <div className="v-codex-empty-sub">
              当前分支 {gitStatus.branch || "HEAD"} 暂无未提交的文件修改。
            </div>
          </div>
        ) : (
          <>
            <div className="v-codex-files-box">
              <div className="v-codex-files-head">
                <label className="v-codex-check-all">
                  <input
                    type="checkbox"
                    checked={allGitChecked}
                    aria-label="全选所有改动文件"
                    onChange={(e) =>
                      setGitSelectedPaths(
                        e.target.checked ? gitFiles.map((f) => f.relativePath) : [],
                      )
                    }
                  />
                  <span>{gitFiles.length} 个已改动文件</span>
                </label>
                {gitSelectedPaths.length > 0 ? (
                  <span className="v-codex-sel-hint v-tabular">已选 {gitSelectedPaths.length}</span>
                ) : null}
              </div>

              <div className="v-codex-files-list v-scroll">
                {gitFiles.map((f) => {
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
                  const { dir, name } = splitDirAndName(f.relativePath);
                  return (
                    <div
                      key={f.relativePath}
                      className="v-codex-file-row"
                      data-selected={gitSelectedPath === f.relativePath ? "true" : undefined}
                    >
                      <input
                        type="checkbox"
                        checked={checked}
                        aria-label={`选择提交 ${f.relativePath}`}
                        onChange={(e) =>
                          setGitSelectedPaths((prev) =>
                            e.target.checked
                              ? [...prev, f.relativePath]
                              : prev.filter((p) => p !== f.relativePath),
                          )
                        }
                      />
                      <span className="v-git-badge" data-status={f.status}>
                        {badgeText}
                      </span>
                      <button
                        type="button"
                        className="v-codex-file-main"
                        title={f.relativePath}
                        onClick={() => void onSelectGitFileDiff?.(f.relativePath)}
                      >
                        <HoverScrollLabel className="v-codex-file-name" text={name} title={f.relativePath} />
                        {dir ? (
                          <HoverScrollLabel className="v-codex-file-dir" text={dir} title={f.relativePath} />
                        ) : null}
                      </button>
                      {f.staged ? <span className="v-codex-staged-tag">已暂存</span> : null}
                    </div>
                  );
                })}
              </div>
            </div>

            {gitSelectedPath ? (
              <div className="v-codex-diff-box">
                <div className="v-codex-diff-head">
                  <HoverScrollLabel
                    className="v-codex-diff-path"
                    text={gitSelectedPath}
                    title={gitSelectedPath}
                  />
                  <div className="v-codex-diff-tools">
                    {gitStats.added > 0 || gitStats.removed > 0 ? (
                      <span className="v-codex-diff-stats v-tabular">
                        {gitStats.added > 0 ? (
                          <span className="v-codex-stat-add">+{gitStats.added}</span>
                        ) : null}
                        {gitStats.removed > 0 ? (
                          <span className="v-codex-stat-del">-{gitStats.removed}</span>
                        ) : null}
                      </span>
                    ) : null}
                    <button
                      type="button"
                      className="v-ghost-btn v-icon-btn v-codex-icon-sm"
                      title="复制相对路径"
                      aria-label="复制文件路径"
                      onClick={() => void navigator.clipboard.writeText(gitSelectedPath)}
                    >
                      <CopyIcon size={12} />
                    </button>
                    {onFileAction ? (
                      <>
                        <button
                          type="button"
                          className="v-ghost-btn v-icon-btn v-codex-icon-sm"
                          title="在访达中显示"
                          aria-label="在访达中显示"
                          onClick={() => void onFileAction(gitSelectedPath, "reveal")}
                        >
                          <FolderOpenIcon size={12} />
                        </button>
                        <button
                          type="button"
                          className="v-ghost-btn v-icon-btn v-codex-icon-sm"
                          title="用系统默认应用打开"
                          aria-label="打开文件"
                          onClick={() => void onFileAction(gitSelectedPath, "open")}
                        >
                          <ExternalOpenIcon size={12} />
                        </button>
                      </>
                    ) : null}
                  </div>
                </div>

                {parsedGitLines.length > 0 ? (
                  <UnifiedDiffView
                    diffPatch={gitDiffText}
                    filePath={gitSelectedPath}
                    maxHeight={340}
                  />
                ) : (
                  <pre className="v-codex-diff-fallback v-scroll">
                    {gitDiffText.trim() || "（该文件当前无文本行差异，可能是新建空文件或二进制文件）"}
                  </pre>
                )}
              </div>
            ) : null}

            {onCommitGitChanges ? (
              <div className="v-codex-commit-bar">
                <input
                  type="text"
                  className="v-codex-commit-input"
                  value={gitCommitMsg}
                  placeholder="输入 Commit 说明，回车直接提交…"
                  onChange={(e) => setGitCommitMsg(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && !e.shiftKey) {
                      e.preventDefault();
                      void submitGitCommit();
                    }
                  }}
                />
                <button
                  type="button"
                  className="v-primary-btn v-codex-commit-btn"
                  disabled={gitCommitBusy || !gitCommitMsg.trim()}
                  onClick={() => void submitGitCommit()}
                >
                  {gitCommitBusy
                    ? "提交中…"
                    : gitSelectedPaths.length > 0
                      ? `提交 (${gitSelectedPaths.length})`
                      : "提交"}
                </button>
              </div>
            ) : null}

            {gitNotice ? (
              <div className="v-codex-notice" data-error={gitNotice.isError ? "true" : undefined}>
                {gitNotice.text}
              </div>
            ) : null}
          </>
        )
      ) : scope === "sandbox" && sandboxInfo?.active ? (
        sandboxInfo.changedFiles.length === 0 ? (
          <div className="v-codex-empty">
            <GitBranchSandboxIcon size={20} />
            <div className="v-codex-empty-title">沙盒副本暂无变更</div>
            <div className="v-codex-empty-sub">在安全副本中编辑文件后，改动会实时列在此处。</div>
          </div>
        ) : (
          <div className="v-codex-files-box">
            <div className="v-codex-files-head">
              <span>安全副本沙盒改动</span>
              <span className="v-tabular">{sandboxInfo.changedFiles.length} 项</span>
            </div>
            <div className="v-codex-sandbox-list" style={{ padding: 6 }}>
              {sandboxInfo.changedFiles.map((f) => (
                <div key={f.relativePath} className="v-sandbox-file-row">
                  <span
                    className="v-diff-action"
                    data-action={f.status === "added" ? "created" : f.status}
                  >
                    {f.status === "added" ? "新增" : f.status === "deleted" ? "删除" : "修改"}
                  </span>
                  <HoverScrollLabel
                    className="v-codex-file-name"
                    text={f.relativePath}
                    title={f.relativePath}
                  />
                </div>
              ))}
            </div>
          </div>
        )
      ) : !hasSessionDiffs ? (
        <div className="v-codex-empty">
          <DiffSplitIcon size={20} />
          <div className="v-codex-empty-title">暂无回合检查点</div>
          <div className="v-codex-empty-sub">
            智能体在工作目录创建或修改文件时，会自动保存可审阅与撤回的快照。
          </div>
        </div>
      ) : (
        <div className="v-codex-cp-list">
          {checkpoints.map((cp) => {
            const totalAdd = cp.files.reduce((s, f) => s + f.addedLines, 0);
            const totalDel = cp.files.reduce((s, f) => s + f.removedLines, 0);
            const isActiveDiff = diffDetail?.checkpoint.id === cp.id;
            return (
              <div
                key={cp.id}
                className="v-codex-cp-card"
                data-expanded={isActiveDiff ? "true" : "false"}
              >
                <div className="v-codex-cp-head">
                  <button
                    type="button"
                    className="v-ghost-btn v-codex-cp-title-btn"
                    title={cp.label}
                    onClick={() => void onPreviewCheckpoint(cp.id)}
                  >
                    <HistoryUndoIcon size={12} />
                    <HoverScrollLabel text={cp.label} title={cp.label} />
                  </button>
                  <div className="v-codex-cp-actions">
                    <span className="v-codex-diff-stats v-tabular">
                      <span className="v-codex-stat-add">+{totalAdd}</span>
                      <span className="v-codex-stat-del">-{totalDel}</span>
                    </span>
                    {cp.reverted ? (
                      <span style={{ fontSize: 11, color: "var(--text-muted)" }}>已撤回</span>
                    ) : (
                      <button
                        type="button"
                        className="v-ghost-btn v-codex-revert-btn"
                        data-confirm={confirmRestoreCpId === cp.id ? "true" : undefined}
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
                </div>

                {isActiveDiff && diffDetail ? (
                  <div className="v-codex-cp-diffs">
                    {diffDetail.diffs.map((d) => (
                      <div key={d.relativePath} className="v-codex-diff-box">
                        <div className="v-codex-diff-head">
                          <HoverScrollLabel
                            className="v-codex-diff-path"
                            text={d.relativePath}
                            title={d.relativePath}
                          />
                          <span className="v-codex-diff-stats v-tabular">
                            <span className="v-codex-stat-add">+{d.addedLines}</span>
                            <span className="v-codex-stat-del">-{d.removedLines}</span>
                          </span>
                        </div>
                        <UnifiedDiffView
                          beforeText={d.beforeText}
                          afterText={d.afterText}
                          filePath={d.relativePath}
                          maxHeight={320}
                        />
                      </div>
                    ))}
                  </div>
                ) : null}
              </div>
            );
          })}

          {toolCallDiffs.map((item, idx) => {
            const firstWithPatch = toolCallDiffs.findIndex((x) => Boolean(x.diffPatch));
            const isOpen =
              expandedToolDiffIds[item.id] ?? (Boolean(item.diffPatch) && idx === firstWithPatch);
            const { name } = splitDirAndName(item.path);
            return (
              <div
                key={item.id}
                className="v-codex-cp-card"
                data-expanded={isOpen ? "true" : "false"}
              >
                <div className="v-codex-cp-head">
                  <button
                    type="button"
                    className="v-ghost-btn v-codex-cp-title-btn"
                    title={item.path}
                    onClick={() =>
                      setExpandedToolDiffIds((prev) => ({ ...prev, [item.id]: !isOpen }))
                    }
                  >
                    <span className="v-codex-tool-diff-label" data-action={item.action}>
                      {item.action === "created" ? "新建" : "修改"}
                    </span>
                    <HoverScrollLabel text={name} title={item.path} />
                  </button>
                  <div className="v-codex-cp-actions">
                    {(item.added > 0 || item.removed > 0) ? (
                      <span className="v-codex-diff-stats v-tabular">
                        {item.added > 0 ? <span className="v-codex-stat-add">+{item.added}</span> : null}
                        {item.removed > 0 ? <span className="v-codex-stat-del">-{item.removed}</span> : null}
                      </span>
                    ) : null}
                    {onFileAction ? (
                      <button
                        type="button"
                        className="v-ghost-btn v-icon-btn v-codex-icon-sm"
                        title="在工作台预览文件"
                        aria-label={`预览 ${name}`}
                        onClick={() => void onFileAction(item.path, "preview")}
                      >
                        <ExternalOpenIcon size={12} />
                      </button>
                    ) : null}
                  </div>
                </div>

                {isOpen ? (
                  <div className="v-codex-cp-diffs">
                    <div className="v-codex-diff-box">
                      <div className="v-codex-diff-head">
                        <HoverScrollLabel className="v-codex-diff-path" text={item.path} title={item.path} />
                      </div>
                      {item.diffPatch ? (
                        <UnifiedDiffView diffPatch={item.diffPatch} filePath={item.path} maxHeight={300} />
                      ) : (
                        <pre className="v-codex-diff-fallback">
                          该次工具调用未记录行级补丁内容，可点击右上打开或预览原文件。
                        </pre>
                      )}
                    </div>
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
  const runningCount = backgroundJobs.filter((j) => j.status === "running").length;
  return (
    <div className="v-workbench-sec">
      <div className="v-codex-pane-bar">
        <div className="v-codex-pane-title">
          <TerminalIcon size={13} />
          <span>后台托管进程</span>
          {runningCount > 0 ? (
            <span className="v-codex-tab-badge v-tabular">{runningCount} 运行中</span>
          ) : null}
        </div>
        {onRefreshJobs ? (
          <button
            type="button"
            className="v-ghost-btn v-icon-btn v-codex-icon-sm"
            title="刷新后台进程"
            aria-label="刷新后台进程"
            onClick={() => void onRefreshJobs()}
          >
            <RefreshIcon size={12} />
          </button>
        ) : null}
      </div>

      {backgroundJobs.length === 0 ? (
        <div className="v-codex-empty">
          <TerminalIcon size={20} />
          <div className="v-codex-empty-title">暂无后台托管进程</div>
          <div className="v-codex-empty-sub">
            通过 job_start 启动开发服务器或后台脚本时，可在此查看日志尾部与终止进程组。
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
              <div key={job.id} className="v-codex-job-card" data-status={job.status}>
                <div className="v-job-head">
                  <div style={{ display: "flex", alignItems: "center", gap: 6, minWidth: 0, flex: 1 }}>
                    {job.status === "running" ? <AsymmetricInfinityMark size={13} active /> : null}
                    <HoverScrollLabel className="v-job-cmd" text={job.command} title={job.command} />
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
                  <div className="v-codex-job-foot">
                    <button
                      type="button"
                      className="v-ghost-btn v-codex-job-kill-btn"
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
