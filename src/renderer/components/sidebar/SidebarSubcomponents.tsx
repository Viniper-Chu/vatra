import React from "react";
import { folderBaseName } from "../../../shared/path-utils";
import type { MainSurface, SidebarSortMode, ProjectIconKind, ProjectSummary, SessionSummary } from "../../../shared/protocol";
import { formatRelativeCompletedAgo } from "../../../shared/turn-stream-split";
import {
  BookClosedIcon,
  BookOpenIcon,
  CheckIcon,
  CodeClosedIcon,
  CodeOpenIcon,
  FolderClosedIcon,
  FolderIcon,
  FolderOpenIcon,
  MathDifferentialIcon,
  MathIntegralIcon,
  MoreDotsIcon,
  PinIcon,
} from "../Icons";

export interface DragVisualSummary {
  kind: "session" | "project";
  id: string;
  dropTarget:
    | { kind: "session"; sessionId: string; position: "before" | "after"; projectId: string | null; pinned: boolean }
    | { kind: "project-drop"; projectId: string | null }
    | { kind: "pinned-zone" }
    | { kind: "project-reorder"; projectId: string; position: "before" | "after" }
    | null;
}

export const SORT_LABELS: Array<{ id: SidebarSortMode; label: string }> = [
  { id: "project", label: "按项目分组" },
  { id: "time", label: "按最近时间" },
  { id: "manual", label: "按手动顺序" },
];

/** 按最近更新时间分组：今天 / 昨天 / 过去 7 天 / 过去 30 天 / 更早（输入需已按时间倒序）。 */
export function groupSessionsByRecency(
  sessions: SessionSummary[],
  now: number,
): Array<{ label: string; items: SessionSummary[] }> {
  const startOfToday = new Date(now);
  startOfToday.setHours(0, 0, 0, 0);
  const t0 = startOfToday.getTime();
  const DAY = 86_400_000;
  const bucket = (ts: number): string => {
    if (ts >= t0) return "今天";
    if (ts >= t0 - DAY) return "昨天";
    if (ts >= t0 - 7 * DAY) return "过去 7 天";
    if (ts >= t0 - 30 * DAY) return "过去 30 天";
    return "更早";
  };
  const groups: Array<{ label: string; items: SessionSummary[] }> = [];
  for (const s of sessions) {
    const label = bucket(s.updatedAt);
    const last = groups.at(-1);
    if (last && last.label === label) last.items.push(s);
    else groups.push({ label, items: [s] });
  }
  return groups;
}

export const PROJECT_ICON_OPTIONS: Array<{ id: ProjectIconKind; label: string }> = [
  { id: "folder", label: "文件夹（开合）" },
  { id: "math", label: "数学（微分/积分）" },
  { id: "code", label: "代码（折叠/展开）" },
  { id: "book", label: "讲义（合书/开卷）" },
];

export function renderProjectGlyph(kind: ProjectIconKind, collapsed: boolean): React.ReactNode {
  if (kind === "math") {
    return collapsed ? <MathDifferentialIcon size={13} /> : <MathIntegralIcon size={13} />;
  }
  if (kind === "code") {
    return collapsed ? <CodeClosedIcon size={13} /> : <CodeOpenIcon size={13} />;
  }
  if (kind === "book") {
    return collapsed ? <BookClosedIcon size={13} /> : <BookOpenIcon size={13} />;
  }
  return collapsed ? <FolderClosedIcon size={13} /> : <FolderOpenIcon size={13} />;
}


export interface SessionItemRowProps {
  session: SessionSummary;
  nowTick: number;
  mainSurface: MainSurface;
  activeSessionId: string | null;
  editingId: string | null;
  editingTitle: string;
  menuSessionId: string | null;
  confirmDeleteId: string | null;
  dragVisual: DragVisualSummary | null;
  orderedProjects: ProjectSummary[];
  justDraggedUntilRef: React.MutableRefObject<number>;
  onDragStart: (e: React.PointerEvent, kind: "session", id: string, title: string) => void;
  onOpenContextMenu: (e: React.MouseEvent, session: SessionSummary) => void;
  onChangeMainSurface: (surface: MainSurface) => void;
  onSelectSession: (sessionId: string) => void;
  setEditingId: (id: string | null) => void;
  setEditingTitle: (title: string) => void;
  onCommitRename: (session: SessionSummary) => Promise<void>;
  setMenuProjectId: (id: string | null) => void;
  setSortMenuOpen: (open: boolean) => void;
  setConfirmDeleteId: (id: string | null) => void;
  setMenuSessionId: (id: string | null) => void;
  onOrganizeSessions: (params: {
    sessionId: string;
    pinned?: boolean;
    projectId?: string | null;
    orderedIds?: string[];
  }) => Promise<void>;
  onDeleteSession: (sessionId: string) => Promise<void>;
}

export const SessionItemRow: React.FC<SessionItemRowProps> = ({
  session: s,
  nowTick,
  mainSurface,
  activeSessionId,
  editingId,
  editingTitle,
  menuSessionId,
  confirmDeleteId,
  dragVisual,
  orderedProjects,
  justDraggedUntilRef,
  onDragStart,
  onOpenContextMenu,
  onChangeMainSurface,
  onSelectSession,
  setEditingId,
  setEditingTitle,
  onCommitRename,
  setMenuProjectId,
  setSortMenuOpen,
  setConfirmDeleteId,
  setMenuSessionId,
  onOrganizeSessions,
  onDeleteSession,
}) => {
  const isActive = mainSurface === "chat" && s.id === activeSessionId;
  const isEditing = editingId === s.id;
  const isMenuOpen = menuSessionId === s.id;
  const dropHere =
    dragVisual?.kind === "session" &&
    dragVisual.dropTarget?.kind === "session" &&
    dragVisual.dropTarget.sessionId === s.id
      ? dragVisual.dropTarget.position
      : null;

  const doneAtText =
    !isEditing && !s.isRunning && s.lastCompletedAt
      ? formatRelativeCompletedAgo(s.lastCompletedAt, nowTick, "compact")
      : null;

  return (
    <div
      key={s.id}
      data-drop-session={s.id}
      data-session-project-id={s.projectId ?? ""}
      data-session-pinned={s.pinned ? "true" : "false"}
      data-drop-line={dropHere ?? undefined}
      data-dragging={dragVisual?.kind === "session" && dragVisual.id === s.id ? "true" : "false"}
      data-menu-open={isMenuOpen ? "true" : "false"}
      className="v-session-row"
      data-active={isActive ? "true" : "false"}
      onPointerDown={(e) => onDragStart(e, "session", s.id, s.title)}
      onContextMenu={(e) => onOpenContextMenu(e, s)}
      onClick={() => {
        if (Date.now() < justDraggedUntilRef.current) return;
        if (!isEditing) {
          onChangeMainSurface("chat");
          onSelectSession(s.id);
        }
      }}
    >
      {isEditing ? (
        <input
          autoFocus
          className="v-input"
          style={{ height: 24, padding: "2px 6px", fontSize: 13 }}
          value={editingTitle}
          onClick={(e) => e.stopPropagation()}
          onChange={(e) => setEditingTitle(e.target.value)}
          onBlur={() => void onCommitRename(s)}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              void onCommitRename(s);
            } else if (e.key === "Escape") {
              setEditingId(null);
            }
          }}
        />
      ) : (
        <span
          className="v-session-title"
          data-tip={s.title}
          data-tip-sub={[doneAtText ? `${doneAtText}更新` : null, s.effectiveWorkspaceDir].filter(Boolean).join("  ") || undefined}
        >
          {s.title}
        </span>
      )}

      {!isEditing && s.queuedCount > 0 ? (
        <span className="v-session-badge v-tabular" title={`排队 ${s.queuedCount} 条`}>
          {s.queuedCount}
        </span>
      ) : null}

      {/* 与 Claude 一致：列表不常驻时间戳（时间进入悬停提示与分组标题），右侧只保留运行/中断状态 */}
      {!isEditing && s.isRunning ? (
        <span className="v-session-status" data-kind="running" data-tip="正在思考与执行" aria-label="运行中" />
      ) : !isEditing && s.hasInterrupted ? (
        <span className="v-session-status" data-kind="interrupted" data-tip="上次中断未完成" aria-label="中断未完成" />
      ) : null}

      {!isEditing ? (
        <button
          type="button"
          className="v-ghost-btn v-session-more"
          data-open={isMenuOpen ? "true" : "false"}
          title="会话操作"
          aria-label="会话操作"
          onClick={(e) => {
            e.stopPropagation();
            setMenuProjectId(null);
            setSortMenuOpen(false);
            setConfirmDeleteId(null);
            setMenuSessionId(isMenuOpen ? null : s.id);
          }}
        >
          <MoreDotsIcon size={14} />
        </button>
      ) : null}

      {isMenuOpen ? (
        <div
          className="v-popover v-scroll"
          data-origin="top-right"
          style={{ top: 34, right: 4, minWidth: 164, maxHeight: 280 }}
          onClick={(e) => e.stopPropagation()}
        >
          <button
            type="button"
            className="v-popover-item"
            onClick={() => {
              setMenuSessionId(null);
              void onOrganizeSessions({ sessionId: s.id, pinned: !s.pinned });
            }}
          >
            <span>{s.pinned ? "取消置顶" : "置顶对话"}</span>
            {s.pinned ? <PinIcon size={12} /> : null}
          </button>

          <button
            type="button"
            className="v-popover-item"
            onClick={() => {
              setMenuSessionId(null);
              setEditingId(s.id);
              setEditingTitle(s.title);
            }}
          >
            重命名
          </button>

          {orderedProjects.length > 0 ? (
            <div className="v-popover-subsec">
              <div className="v-popover-subhead">归入项目</div>
              {orderedProjects.map((proj) => (
                <button
                  key={proj.id}
                  type="button"
                  className="v-popover-item"
                  onClick={() => {
                    setMenuSessionId(null);
                    void onOrganizeSessions({ sessionId: s.id, projectId: proj.id });
                  }}
                >
                  <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                    {proj.name}
                  </span>
                  {s.projectId === proj.id ? <CheckIcon size={13} /> : null}
                </button>
              ))}
              {s.projectId !== null ? (
                <button
                  type="button"
                  className="v-popover-item"
                  onClick={() => {
                    setMenuSessionId(null);
                    void onOrganizeSessions({ sessionId: s.id, projectId: null });
                  }}
                >
                  <span>移出项目（未归类）</span>
                </button>
              ) : null}
            </div>
          ) : null}

          <div className="v-popover-sep" />
          <button
            type="button"
            className="v-popover-item"
            data-danger="true"
            disabled={s.isRunning}
            title={s.isRunning ? "运行中的对话需先停止后再删除" : undefined}
            onClick={() => {
              if (s.isRunning) return;
              if (confirmDeleteId !== s.id) {
                setConfirmDeleteId(s.id);
                return;
              }
              setMenuSessionId(null);
              setConfirmDeleteId(null);
              void onDeleteSession(s.id);
            }}
          >
            {s.isRunning ? "生成中不可删" : confirmDeleteId === s.id ? "确认删除" : "删除对话"}
          </button>
        </div>
      ) : null}
    </div>
  );

};

export interface ProjectCreateFormProps {
  newProjectName: string;
  newProjectFolder: string | null;
  newProjectIconKind: ProjectIconKind;
  setNewProjectName: (val: string) => void;
  setNewProjectIconKind: (kind: ProjectIconKind) => void;
  setNewProjectFolder: (dir: string | null) => void;
  setCreatingProject: (open: boolean) => void;
  onPickDirectory: () => Promise<string | null>;
  onCommitCreate: () => Promise<void>;
}

export const ProjectCreateForm: React.FC<ProjectCreateFormProps> = ({
  newProjectName,
  newProjectFolder,
  newProjectIconKind,
  setNewProjectName,
  setNewProjectIconKind,
  setNewProjectFolder,
  setCreatingProject,
  onPickDirectory,
  onCommitCreate,
}) => (
<div className="v-project-creator">
  <input
    autoFocus
    className="v-input"
    style={{ height: 28, fontSize: 12.5 }}
    value={newProjectName}
    placeholder="输入项目名称，回车创建"
    onChange={(e) => setNewProjectName(e.target.value)}
    onKeyDown={(e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        void onCommitCreate();
      } else if (e.key === "Escape") {
        setCreatingProject(false);
        setNewProjectFolder(null);
      }
    }}
  />
  <div style={{ display: "flex", alignItems: "center", gap: 3 }}>
    {PROJECT_ICON_OPTIONS.map((opt) => (
      <button
        key={opt.id}
        type="button"
        className="v-ghost-btn"
        data-active={newProjectIconKind === opt.id ? "true" : "false"}
        title={opt.label}
        style={{ padding: "3px 6px", fontSize: 11, borderRadius: 6 }}
        onClick={() => setNewProjectIconKind(opt.id)}
      >
        {renderProjectGlyph(opt.id, false)}
      </button>
    ))}
  </div>
  <div className="v-project-creator-foot">
    <button
      type="button"
      className="v-ghost-btn"
      style={{ fontSize: 11.5, padding: "2px 6px", color: newProjectFolder ? "var(--accent)" : undefined }}
      title={newProjectFolder || "绑定本地项目目录（可选）"}
      onClick={() => {
        void onPickDirectory().then((dir) => {
          if (dir) setNewProjectFolder(dir);
        });
      }}
    >
      <FolderIcon size={12} />
      <span>{newProjectFolder ? folderBaseName(newProjectFolder) : "绑定目录"}</span>
    </button>
    <div style={{ display: "flex", gap: 4 }}>
      <button
        type="button"
        className="v-ghost-btn"
        style={{ fontSize: 11.5, padding: "2px 7px" }}
        onClick={() => {
          setCreatingProject(false);
          setNewProjectFolder(null);
        }}
      >
        取消
      </button>
      <button
        type="button"
        className="v-ghost-btn"
        style={{ fontSize: 11.5, padding: "2px 7px", color: "var(--accent)" }}
        onClick={() => void onCommitCreate()}
      >
        创建
      </button>
    </div>
  </div>
</div>
);
