import React from "react";
import { baseFileName } from "../../shared/path-utils";
import type {
  AppUpdateCheckResult,
  MainSurface,
  SandboxStatusDetail,
  SessionDetail,
  TaskStepItem,
  WorkbenchTab,
} from "../../shared/protocol";
import { HoverScrollLabel } from "./HoverScrollLabel";
import {
  ClaudeProgressListIcon,
  FolderIcon,
  GitBranchSandboxIcon,
  ComposeNewIcon,
  SidebarToggleIcon,
  WorkbenchToggleIcon,
} from "./Icons";
import { CodexUpdatePill } from "./UpdateControl";

interface TopbarWorkspaceControlProps {
  mainSurface: MainSurface;
  sidebarCollapsed: boolean;
  hasVisibleMessages: boolean;
  activeSession: SessionDetail | null;
  effectiveWorkspaceDir: string | null;
  effectiveGoalState: unknown;
  inSandbox: boolean;
  workspaceMenuOpen: boolean;
  workspaceMenuRef: React.RefObject<HTMLDivElement | null>;
  sandboxInfo: SandboxStatusDetail | null;
  sandboxBusy: boolean;
  sandboxError: string | null;
  updateInfo: AppUpdateCheckResult | null;
  progressOpen?: boolean;
  workbenchOpen: boolean;
  workbenchTab?: WorkbenchTab;
  workbenchBadgeCount: number;
  taskSteps?: TaskStepItem[];
  onToggleSidebar: () => Promise<void>;
  onNewSession: (projectId?: string | null) => void;
  onOpenWorkspaceMenu: () => Promise<void>;
  onQuickBindDirectory: () => Promise<void>;
  onClearSessionDirectory: () => Promise<void>;
  onEnableSandbox: () => Promise<void>;
  onResolveSandbox: (action: "apply" | "discard") => Promise<void>;
  onOpenUpdateModal: () => void;
  onOpenProgress?: () => void;
  onToggleWorkbench: () => void;
}

export const TopbarWorkspaceControl: React.FC<TopbarWorkspaceControlProps> = ({
  mainSurface,
  sidebarCollapsed,
  hasVisibleMessages,
  activeSession,
  effectiveWorkspaceDir,
  inSandbox,
  workspaceMenuOpen,
  workspaceMenuRef,
  sandboxInfo,
  sandboxBusy,
  sandboxError,
  updateInfo,
  progressOpen = false,
  workbenchOpen,
  workbenchTab: _workbenchTab = "diff",
  workbenchBadgeCount,
  taskSteps = [],
  onToggleSidebar,
  onNewSession,
  onOpenWorkspaceMenu,
  onQuickBindDirectory,
  onClearSessionDirectory,
  onEnableSandbox,
  onResolveSandbox,
  onOpenUpdateModal,
  onOpenProgress,
  onToggleWorkbench,
}) => {
  const stepDone = taskSteps.filter((s) => s.status === "done" || s.status === "skipped").length;
  const stepRunning = taskSteps.some((s) => s.status === "in_progress");
  const progressActive = Boolean(progressOpen);
  return (
<header
  className="v-topbar v-drag"
  data-sidebar-collapsed={sidebarCollapsed ? "true" : "false"}
  data-has-title={
    mainSurface === "chat" && activeSession && hasVisibleMessages ? "true" : "false"
  }
>
  <div className="v-topbar-left">
    {sidebarCollapsed ? (
      <div className="v-no-drag" style={{ display: "flex", alignItems: "center", gap: 4 }}>
        <button
          type="button"
          className="v-ghost-btn v-icon-btn"
          data-tip="展开侧栏"
          aria-label="展开侧栏"
          onClick={() => void onToggleSidebar()}
        >
          <SidebarToggleIcon size={16} />
        </button>
        <button
          type="button"
          className="v-ghost-btn v-icon-btn"
          data-tip="新建对话"
          data-kbd="⌘N"
          aria-label="新建对话"
          onClick={() => void onNewSession(null)}
        >
          <ComposeNewIcon size={16} />
        </button>
      </div>
    ) : null}

    {mainSurface === "chat" && activeSession && hasVisibleMessages ? (
      <span className="v-topbar-title">{activeSession.summary.title}</span>
    ) : null}
  </div>

  <div ref={workspaceMenuRef} className="v-topbar-right v-no-drag">
    {mainSurface === "chat" ? (
      <>
    <button
      type="button"
      className="v-ghost-btn v-workspace-pill"
      data-sandbox={inSandbox ? "true" : undefined}
      data-active={workspaceMenuOpen ? "true" : undefined}
      title={
        inSandbox
          ? `安全副本沙盒中（原目录：${activeSession?.summary.sandboxBaseDir ?? ""}）`
          : effectiveWorkspaceDir ?? "绑定工作文件夹以读写文件、使用 @ 引用与安全副本沙盒"
      }
      onClick={() => void onOpenWorkspaceMenu()}
    >
      {inSandbox ? <GitBranchSandboxIcon size={13} /> : <FolderIcon size={13} />}
      <HoverScrollLabel
        className="v-workspace-pill-label"
        text={
          inSandbox
            ? "安全副本沙盒中"
            : effectiveWorkspaceDir
              ? baseFileName(effectiveWorkspaceDir)
              : "绑定目录"
        }
      />
    </button>

    {workspaceMenuOpen && activeSession ? (
      <div
        className="v-popover v-workspace-popover"
        data-origin="top-right"
        style={{ top: 38, right: 0, width: 320 }}
      >
        <div className="v-workspace-head">
          <span style={{ fontWeight: 600, fontSize: 12.5 }}>工作目录</span>
          <div style={{ display: "flex", gap: 4 }}>
            {!inSandbox ? (
              <button
                type="button"
                className="v-ghost-btn"
                style={{ padding: "2px 7px", fontSize: 11.5, color: "var(--accent)" }}
                onClick={() => void onQuickBindDirectory()}
              >
                更换
              </button>
            ) : null}
            {activeSession.summary.workspaceDir && !inSandbox ? (
              <button
                type="button"
                className="v-ghost-btn"
                style={{ padding: "2px 7px", fontSize: 11.5, color: "var(--danger)" }}
                onClick={() => void onClearSessionDirectory()}
              >
                解除
              </button>
            ) : null}
          </div>
        </div>

        <div
          className="v-workspace-path"
          title={activeSession.summary.sandboxBaseDir ?? effectiveWorkspaceDir ?? ""}
        >
          {activeSession.summary.sandboxBaseDir ?? effectiveWorkspaceDir}
        </div>

        <div className="v-popover-sep" />

        {inSandbox ? (
          <div style={{ display: "flex", flexDirection: "column", gap: 8, paddingTop: 2 }}>
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", fontSize: 12 }}>
              <span className="v-sandbox-badge">安全副本隔离中</span>
              <span className="v-tabular" style={{ color: "var(--text-muted)" }}>
                {sandboxInfo ? `${sandboxInfo.changedFiles.length} 项改动` : "读取中…"}
              </span>
            </div>

            {sandboxInfo && sandboxInfo.changedFiles.length > 0 ? (
              <div className="v-sandbox-files v-scroll">
                {sandboxInfo.changedFiles.map((f) => (
                  <div key={f.relativePath} className="v-sandbox-file-row">
                    <span className="v-diff-action" data-action={f.status === "added" ? "created" : f.status}>
                      {f.status === "added" ? "新增" : f.status === "deleted" ? "删除" : "修改"}
                    </span>
                    <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                      {f.relativePath}
                    </span>
                  </div>
                ))}
              </div>
            ) : (
              <div style={{ fontSize: 12, color: "var(--text-muted)" }}>副本中暂未产生文件改动</div>
            )}

            <div style={{ display: "flex", justifyContent: "flex-end", gap: 6, paddingTop: 2 }}>
              <button
                type="button"
                className="v-ghost-btn"
                style={{ padding: "5px 10px", fontSize: 12, color: "var(--danger)" }}
                disabled={sandboxBusy || activeSession.summary.isRunning}
                onClick={() => void onResolveSandbox("discard")}
              >
                丢弃副本
              </button>
              <button
                type="button"
                className="v-primary-btn"
                style={{ padding: "5px 11px", fontSize: 12 }}
                disabled={sandboxBusy || activeSession.summary.isRunning}
                onClick={() => void onResolveSandbox("apply")}
              >
                {sandboxBusy ? "同步中…" : "同步回原文件夹"}
              </button>
            </div>
          </div>
        ) : (
          <div style={{ display: "flex", flexDirection: "column", gap: 8, paddingTop: 2 }}>
            <div style={{ fontSize: 12, color: "var(--text-muted)", lineHeight: 1.5 }}>
              在安全副本中读写文件与测试，原文件夹完全不受影响；确认无误后一键同步回原目录。
            </div>
            <button
              type="button"
              className="v-ghost-btn"
              style={{
                justifyContent: "center",
                padding: "6px 10px",
                fontSize: 12.5,
                color: "var(--accent)",
                background: "var(--accent-soft)",
              }}
              disabled={sandboxBusy || activeSession.summary.isRunning}
              onClick={() => void onEnableSandbox()}
            >
              <GitBranchSandboxIcon size={13} />
              <span>{sandboxBusy ? "正在创建副本…" : "开启安全副本沙盒"}</span>
            </button>
          </div>
        )}

        {sandboxError ? (
          <div style={{ fontSize: 11.5, color: "var(--danger)", marginTop: 6 }}>{sandboxError}</div>
        ) : null}
      </div>
    ) : null}
      </>
    ) : null}

    <CodexUpdatePill
      updateInfo={updateInfo}
      onOpenUpdateModal={onOpenUpdateModal}
    />

    {onOpenProgress ? (
      <button
        type="button"
        className="v-ghost-btn v-icon-btn v-topbar-progress-btn"
        data-active={progressActive ? "true" : "false"}
        data-live={stepRunning ? "true" : "false"}
        data-tip={taskSteps.length > 0 ? `进度（${stepDone}/${taskSteps.length}）` : "查看或切换右侧任务进度"}
        title="进度"
        aria-label="进度"
        onClick={onOpenProgress}
      >
        <ClaudeProgressListIcon size={15} />
        {stepRunning ? <span className="v-wb-live-dot v-topbar-prog-dot" aria-hidden="true" /> : null}
      </button>
    ) : null}

    <button
      type="button"
      className="v-ghost-btn v-icon-btn"
      data-active={workbenchOpen ? "true" : "false"}
      style={{ width: 30, height: 30, position: "relative" }}
      data-tip="切换右侧辅助工作台"
      data-kbd="⌘B"
      aria-label="切换右侧辅助工作台"
      onClick={onToggleWorkbench}
    >
      <WorkbenchToggleIcon size={16} />
      {workbenchBadgeCount > 0 ? (
        <span className="v-workbench-badge-dot" aria-hidden="true" />
      ) : null}
    </button>
  </div>
</header>
  );
};
