import React, { useEffect, useMemo, useRef, useState } from "react";
import type { ProjectSummary, SessionSummary, SidebarSortMode } from "../../shared/protocol";
import {
  CheckIcon,
  ChevronIcon,
  FolderIcon,
  FolderPlusIcon,
  MoreDotsIcon,
  PinIcon,
  PlusIcon,
  SettingsGearIcon,
  SidebarToggleIcon,
  SortModeIcon,
} from "./Icons";

interface SidebarProps {
  sessions: SessionSummary[];
  projects: ProjectSummary[];
  sortMode: SidebarSortMode;
  activeSessionId: string | null;
  onToggleCollapse: () => void;
  onChangeSortMode: (mode: SidebarSortMode) => void;
  onNewSession: (projectId?: string | null) => void;
  onSelectSession: (sessionId: string) => void;
  onRenameSession: (sessionId: string, title: string) => Promise<void>;
  onDeleteSession: (sessionId: string) => Promise<void>;
  onOrganizeSessions: (params: {
    sessionId?: string;
    pinned?: boolean;
    projectId?: string | null;
    orderedSessionIds?: string[];
  }) => Promise<void>;
  onCreateProject: (name: string, folderPath?: string | null) => Promise<void>;
  onUpdateProject: (
    projectId: string,
    patch: { name?: string; folderPath?: string | null; collapsed?: boolean },
  ) => Promise<void>;
  onDeleteProject: (projectId: string) => Promise<void>;
  onReorderProjects: (projectIds: string[]) => Promise<void>;
  onOpenProjectSettings: (project: ProjectSummary) => void;
  onPickDirectory: () => Promise<string | null>;
  onOpenSettings: () => void;
}

type DropTarget =
  | { kind: "session"; sessionId: string; position: "before" | "after"; projectId: string | null; pinned: boolean }
  | { kind: "project-drop"; projectId: string | null }
  | { kind: "pinned-zone" }
  | { kind: "project-reorder"; projectId: string; position: "before" | "after" };

interface ActiveDragVisual {
  kind: "session" | "project";
  id: string;
  label: string;
  clientX: number;
  clientY: number;
  dropTarget: DropTarget | null;
}

function folderBaseName(folderPath: string | null): string {
  if (!folderPath) return "";
  const trimmed = folderPath.replace(/[/\\]+$/u, "");
  const parts = trimmed.split(/[/\\]/u);
  return parts[parts.length - 1] || trimmed;
}

const SORT_LABELS: Array<{ id: SidebarSortMode; label: string }> = [
  { id: "project", label: "按项目分组" },
  { id: "time", label: "按最近时间" },
  { id: "manual", label: "按手动顺序" },
];

export const Sidebar: React.FC<SidebarProps> = ({
  sessions,
  projects,
  sortMode,
  activeSessionId,
  onToggleCollapse,
  onChangeSortMode,
  onNewSession,
  onSelectSession,
  onRenameSession,
  onDeleteSession,
  onOrganizeSessions,
  onCreateProject,
  onUpdateProject,
  onDeleteProject,
  onReorderProjects,
  onOpenProjectSettings,
  onPickDirectory,
  onOpenSettings,
}) => {
  const [sortMenuOpen, setSortMenuOpen] = useState(false);
  const [creatingProject, setCreatingProject] = useState(false);
  const [newProjectName, setNewProjectName] = useState("");
  const [newProjectFolder, setNewProjectFolder] = useState<string | null>(null);

  const [menuSessionId, setMenuSessionId] = useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editingTitle, setEditingTitle] = useState("");

  const [menuProjectId, setMenuProjectId] = useState<string | null>(null);
  const [confirmDeleteProjId, setConfirmDeleteProjId] = useState<string | null>(null);
  const [editingProjectId, setEditingProjectId] = useState<string | null>(null);
  const [editingProjectName, setEditingProjectName] = useState("");

  const [dragVisual, setDragVisual] = useState<ActiveDragVisual | null>(null);
  const justDraggedUntilRef = useRef(0);
  const sortMenuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const onGlobalClick = (e: MouseEvent) => {
      if (sortMenuRef.current && !sortMenuRef.current.contains(e.target as Node)) {
        setSortMenuOpen(false);
      }
      setMenuSessionId(null);
      setConfirmDeleteId(null);
      setMenuProjectId(null);
      setConfirmDeleteProjId(null);
    };
    window.addEventListener("click", onGlobalClick);
    return () => window.removeEventListener("click", onGlobalClick);
  }, []);

  const orderedProjects = useMemo(
    () => [...projects].sort((a, b) => a.sortOrder - b.sortOrder || a.createdAt - b.createdAt),
    [projects],
  );

  const pinnedSessions = useMemo(
    () =>
      sessions
        .filter((s) => s.pinned)
        .sort((a, b) => a.sortOrder - b.sortOrder || b.updatedAt - a.updatedAt),
    [sessions],
  );

  const nonPinnedSessions = useMemo(() => {
    const list = sessions.filter((s) => !s.pinned);
    if (sortMode === "time") {
      return [...list].sort((a, b) => b.updatedAt - a.updatedAt || a.sortOrder - b.sortOrder);
    }
    return [...list].sort((a, b) => a.sortOrder - b.sortOrder || b.updatedAt - a.updatedAt);
  }, [sessions, sortMode]);

  const commitCreateProject = async () => {
    const trimmed = newProjectName.trim();
    if (!trimmed) {
      setCreatingProject(false);
      setNewProjectFolder(null);
      return;
    }
    setCreatingProject(false);
    setNewProjectName("");
    const folder = newProjectFolder;
    setNewProjectFolder(null);
    await onCreateProject(trimmed, folder);
    if (sortMode !== "project") {
      onChangeSortMode("project");
    }
  };

  const commitSessionRename = async (s: SessionSummary) => {
    const trimmed = editingTitle.trim();
    setEditingId(null);
    if (trimmed && trimmed !== s.title) {
      await onRenameSession(s.id, trimmed);
    }
  };

  const commitProjectRename = async (p: ProjectSummary) => {
    const trimmed = editingProjectName.trim();
    setEditingProjectId(null);
    if (trimmed && trimmed !== p.name) {
      await onUpdateProject(p.id, { name: trimmed });
    }
  };

  const hitTestDropTarget = (
    kind: "session" | "project",
    dragId: string,
    clientX: number,
    clientY: number,
  ): DropTarget | null => {
    const elements = document.elementsFromPoint(clientX, clientY);
    if (kind === "project") {
      for (const el of elements) {
        const projEl = el.closest<HTMLElement>("[data-drop-project-head]");
        if (projEl) {
          const pid = projEl.dataset.dropProjectHead!;
          if (pid === dragId) return null;
          const rect = projEl.getBoundingClientRect();
          const position = clientY < rect.top + rect.height * 0.5 ? "before" : "after";
          return { kind: "project-reorder", projectId: pid, position };
        }
      }
      return null;
    }

    for (const el of elements) {
      const sessEl = el.closest<HTMLElement>("[data-drop-session]");
      if (sessEl) {
        const targetId = sessEl.dataset.dropSession!;
        if (targetId === dragId) return null;
        const rect = sessEl.getBoundingClientRect();
        const position = clientY < rect.top + rect.height * 0.5 ? "before" : "after";
        return {
          kind: "session",
          sessionId: targetId,
          position,
          projectId: sessEl.dataset.sessionProjectId || null,
          pinned: sessEl.dataset.sessionPinned === "true",
        };
      }
      const projDropEl = el.closest<HTMLElement>("[data-drop-project-target]");
      if (projDropEl) {
        const pid = projDropEl.dataset.dropProjectTarget;
        return { kind: "project-drop", projectId: pid && pid !== "__unassigned__" ? pid : null };
      }
      if (el.closest("[data-drop-pinned-zone]")) {
        return { kind: "pinned-zone" };
      }
    }
    return null;
  };

  const handleDragStart = (
    e: React.PointerEvent,
    kind: "session" | "project",
    id: string,
    label: string,
  ) => {
    if (e.button !== 0) return;
    const targetEl = e.target as HTMLElement;
    if (targetEl.closest("button, input, .v-popover")) return;

    const startX = e.clientX;
    const startY = e.clientY;
    let started = false;
    let latestTarget: DropTarget | null = null;

    const onMove = (ev: PointerEvent) => {
      if (!started && Math.hypot(ev.clientX - startX, ev.clientY - startY) < 6) {
        return;
      }
      started = true;
      latestTarget = hitTestDropTarget(kind, id, ev.clientX, ev.clientY);
      setDragVisual({
        kind,
        id,
        label,
        clientX: ev.clientX,
        clientY: ev.clientY,
        dropTarget: latestTarget,
      });
    };

    const onUp = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onUp);
      setDragVisual(null);

      if (!started) return;
      justDraggedUntilRef.current = Date.now() + 180;
      if (!latestTarget) return;

      if (kind === "project" && latestTarget.kind === "project-reorder") {
        const ids = orderedProjects.map((p) => p.id).filter((pid) => pid !== id);
        const idx = ids.indexOf(latestTarget.projectId);
        if (idx >= 0) {
          const insertIdx = latestTarget.position === "before" ? idx : idx + 1;
          ids.splice(insertIdx, 0, id);
          void onReorderProjects(ids);
        }
        return;
      }

      if (kind === "session") {
        const dragged = sessions.find((s) => s.id === id);
        if (!dragged) return;

        if (latestTarget.kind === "pinned-zone") {
          void onOrganizeSessions({ sessionId: id, pinned: true });
          return;
        }

        if (latestTarget.kind === "project-drop") {
          void onOrganizeSessions({
            sessionId: id,
            pinned: false,
            projectId: latestTarget.projectId,
          });
          return;
        }

        if (latestTarget.kind === "session") {
          if (sortMode === "time" && !latestTarget.pinned && !dragged.pinned) {
            onChangeSortMode("manual");
          }

          const pool = latestTarget.pinned
            ? pinnedSessions.map((s) => s.id)
            : nonPinnedSessions.map((s) => s.id);
          const nextPool = pool.filter((sid) => sid !== id);
          const targetIdx = nextPool.indexOf(latestTarget.sessionId);
          if (targetIdx < 0) return;
          const insertAt = latestTarget.position === "before" ? targetIdx : targetIdx + 1;
          nextPool.splice(insertAt, 0, id);

          const remainingIds = (latestTarget.pinned ? nonPinnedSessions : pinnedSessions).map((s) => s.id);
          const orderedSessionIds = latestTarget.pinned
            ? [...nextPool, ...remainingIds]
            : [...remainingIds, ...nextPool];

          void onOrganizeSessions({
            sessionId: id,
            pinned: latestTarget.pinned,
            projectId: latestTarget.pinned
              ? dragged.projectId
              : sortMode === "project"
                ? latestTarget.projectId
                : dragged.projectId,
            orderedSessionIds,
          });
        }
      }
    };

    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onUp);
  };

  const renderSessionRow = (s: SessionSummary) => {
    const isActive = s.id === activeSessionId;
    const isEditing = editingId === s.id;
    const isMenuOpen = menuSessionId === s.id;
    const dropHere =
      dragVisual?.kind === "session" &&
      dragVisual.dropTarget?.kind === "session" &&
      dragVisual.dropTarget.sessionId === s.id
        ? dragVisual.dropTarget.position
        : null;

    return (
      <div
        key={s.id}
        data-drop-session={s.id}
        data-session-project-id={s.projectId ?? ""}
        data-session-pinned={s.pinned ? "true" : "false"}
        data-drop-line={dropHere ?? undefined}
        data-dragging={dragVisual?.kind === "session" && dragVisual.id === s.id ? "true" : "false"}
        className="v-session-row"
        data-active={isActive ? "true" : "false"}
        onPointerDown={(e) => handleDragStart(e, "session", s.id, s.title)}
        onClick={() => {
          if (Date.now() < justDraggedUntilRef.current) return;
          if (!isEditing) onSelectSession(s.id);
        }}
      >
        {s.isRunning ? (
          <span className="v-dot v-dot-pulse" title="正在生成" />
        ) : s.hasInterrupted ? (
          <span className="v-dot v-dot-warn" title="上次中断未完成" />
        ) : null}

        {isEditing ? (
          <input
            autoFocus
            className="v-input"
            style={{ height: 24, padding: "2px 6px", fontSize: 13 }}
            value={editingTitle}
            onClick={(e) => e.stopPropagation()}
            onChange={(e) => setEditingTitle(e.target.value)}
            onBlur={() => void commitSessionRename(s)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                void commitSessionRename(s);
              } else if (e.key === "Escape") {
                setEditingId(null);
              }
            }}
          />
        ) : (
          <span className="v-session-title" title={s.title}>
            {s.title}
          </span>
        )}

        {!isEditing && s.queuedCount > 0 ? (
          <span className="v-session-badge v-tabular" title={`排队 ${s.queuedCount} 条`}>
            {s.queuedCount}
          </span>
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

  return (
    <aside className="v-sidebar">
      <div className="v-sidebar-top v-drag">
        <button
          type="button"
          className="v-ghost-btn v-icon-btn v-no-drag"
          title="收起侧栏"
          aria-label="收起侧栏"
          onClick={onToggleCollapse}
        >
          <SidebarToggleIcon size={16} />
        </button>

        <div ref={sortMenuRef} className="v-no-drag" style={{ position: "relative" }}>
          <button
            type="button"
            className="v-ghost-btn v-icon-btn"
            data-active={sortMenuOpen ? "true" : "false"}
            title="排列与项目分组"
            aria-label="排列与项目分组"
            onClick={(e) => {
              e.stopPropagation();
              setMenuSessionId(null);
              setMenuProjectId(null);
              setSortMenuOpen((o) => !o);
            }}
          >
            <SortModeIcon size={15} />
          </button>

          {sortMenuOpen ? (
            <div
              className="v-popover"
              data-origin="top-right"
              style={{ top: 34, right: 0, minWidth: 162 }}
              onClick={(e) => e.stopPropagation()}
            >
              {SORT_LABELS.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  className="v-popover-item"
                  onClick={() => {
                    onChangeSortMode(item.id);
                    setSortMenuOpen(false);
                  }}
                >
                  <span>{item.label}</span>
                  {sortMode === item.id ? (
                    <span style={{ color: "var(--accent)" }}>
                      <CheckIcon size={13} />
                    </span>
                  ) : null}
                </button>
              ))}
              <div className="v-popover-sep" />
              <button
                type="button"
                className="v-popover-item"
                style={{ color: "var(--accent)" }}
                onClick={() => {
                  setSortMenuOpen(false);
                  setCreatingProject(true);
                  setNewProjectName("");
                  setNewProjectFolder(null);
                }}
              >
                <span>新建项目分组…</span>
                <FolderPlusIcon size={14} />
              </button>
            </div>
          ) : null}
        </div>

        <button
          type="button"
          className="v-ghost-btn v-icon-btn v-no-drag"
          title="新建对话 (⌘N)"
          aria-label="新建对话"
          onClick={() => onNewSession(null)}
        >
          <PlusIcon size={16} />
        </button>
      </div>

      <div className="v-sidebar-list v-scroll">
        {creatingProject ? (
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
                  void commitCreateProject();
                } else if (e.key === "Escape") {
                  setCreatingProject(false);
                  setNewProjectFolder(null);
                }
              }}
            />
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
                  onClick={() => void commitCreateProject()}
                >
                  创建
                </button>
              </div>
            </div>
          </div>
        ) : null}

        {sessions.length === 0 && orderedProjects.length === 0 && !creatingProject ? (
          <div
            style={{
              padding: "20px 12px",
              fontSize: "12.5px",
              color: "var(--text-muted)",
              textAlign: "center",
            }}
          >
            暂无历史对话
          </div>
        ) : (
          <>
            {pinnedSessions.length > 0 ? (
              <div className="v-sidebar-section" data-drop-pinned-zone="true">
                <div className="v-section-label">
                  <PinIcon size={11} />
                  <span>置顶</span>
                </div>
                {pinnedSessions.map((s) => renderSessionRow(s))}
              </div>
            ) : null}

            {sortMode === "project" ? (
              <>
                {orderedProjects.map((proj) => {
                  const groupSessions = nonPinnedSessions.filter((s) => s.projectId === proj.id);
                  const isProjMenu = menuProjectId === proj.id;
                  const isEditingProj = editingProjectId === proj.id;
                  const dropProjReorder =
                    dragVisual?.kind === "project" &&
                    dragVisual.dropTarget?.kind === "project-reorder" &&
                    dragVisual.dropTarget.projectId === proj.id
                      ? dragVisual.dropTarget.position
                      : null;
                  const dropSessIntoProj =
                    dragVisual?.kind === "session" &&
                    dragVisual.dropTarget?.kind === "project-drop" &&
                    dragVisual.dropTarget.projectId === proj.id;

                  return (
                    <div
                      key={proj.id}
                      className="v-project-group"
                      data-drop-project-target={proj.id}
                      data-drop-target-active={dropSessIntoProj ? "true" : undefined}
                      data-drop-line={dropProjReorder ?? undefined}
                    >
                      <div
                        className="v-project-head"
                        data-drop-project-head={proj.id}
                        onPointerDown={(e) => handleDragStart(e, "project", proj.id, proj.name)}
                        onClick={() => {
                          if (Date.now() < justDraggedUntilRef.current || isEditingProj) return;
                          void onUpdateProject(proj.id, { collapsed: !proj.collapsed });
                        }}
                      >
                        <ChevronIcon size={11} rotated={!proj.collapsed} />
                        <span
                          className="v-project-folder-icon"
                          style={{ color: proj.folderPath ? "var(--accent)" : "var(--text-muted)" }}
                          title={proj.folderPath ?? undefined}
                        >
                          <FolderIcon size={13} />
                        </span>

                        {isEditingProj ? (
                          <input
                            autoFocus
                            className="v-input"
                            style={{ height: 22, padding: "1px 5px", fontSize: 12.5 }}
                            value={editingProjectName}
                            onClick={(e) => e.stopPropagation()}
                            onChange={(e) => setEditingProjectName(e.target.value)}
                            onBlur={() => void commitProjectRename(proj)}
                            onKeyDown={(e) => {
                              if (e.key === "Enter") {
                                e.preventDefault();
                                void commitProjectRename(proj);
                              } else if (e.key === "Escape") {
                                setEditingProjectId(null);
                              }
                            }}
                          />
                        ) : (
                          <span
                            className="v-project-name"
                            title={proj.folderPath ? `${proj.name} (${proj.folderPath})` : proj.name}
                          >
                            {proj.name}
                          </span>
                        )}

                        {!isEditingProj && proj.folderPath ? (
                          <span className="v-project-dir-hint">{folderBaseName(proj.folderPath)}</span>
                        ) : null}

                        <div className="v-project-actions" onClick={(e) => e.stopPropagation()}>
                          <button
                            type="button"
                            className="v-ghost-btn v-project-action-btn"
                            title="在此项目中新建对话"
                            aria-label="在项目中新建对话"
                            onClick={() => onNewSession(proj.id)}
                          >
                            <PlusIcon size={12} />
                          </button>
                          <button
                            type="button"
                            className="v-ghost-btn v-project-action-btn"
                            data-open={isProjMenu ? "true" : "false"}
                            title="项目操作"
                            aria-label="项目操作"
                            onClick={() => {
                              setMenuSessionId(null);
                              setConfirmDeleteProjId(null);
                              setMenuProjectId(isProjMenu ? null : proj.id);
                            }}
                          >
                            <MoreDotsIcon size={13} />
                          </button>
                        </div>

                        {isProjMenu ? (
                          <div
                            className="v-popover"
                            data-origin="top-right"
                            style={{ top: 28, right: 4, minWidth: 168 }}
                            onClick={(e) => e.stopPropagation()}
                          >
                            <button
                              type="button"
                              className="v-popover-item"
                              onClick={() => {
                                setMenuProjectId(null);
                                onOpenProjectSettings(proj);
                              }}
                            >
                              项目规范与目录设置…
                            </button>
                            <button
                              type="button"
                              className="v-popover-item"
                              onClick={() => {
                                setMenuProjectId(null);
                                setEditingProjectId(proj.id);
                                setEditingProjectName(proj.name);
                              }}
                            >
                              重命名项目
                            </button>
                            <button
                              type="button"
                              className="v-popover-item"
                              onClick={() => {
                                setMenuProjectId(null);
                                void onPickDirectory().then((dir) => {
                                  if (dir) return onUpdateProject(proj.id, { folderPath: dir });
                                });
                              }}
                            >
                              {proj.folderPath ? "更换绑定目录…" : "绑定本地目录…"}
                            </button>
                            {proj.folderPath ? (
                              <button
                                type="button"
                                className="v-popover-item"
                                onClick={() => {
                                  setMenuProjectId(null);
                                  void onUpdateProject(proj.id, { folderPath: null });
                                }}
                              >
                                解除目录绑定
                              </button>
                            ) : null}
                            <div className="v-popover-sep" />
                            <button
                              type="button"
                              className="v-popover-item"
                              data-danger="true"
                              onClick={() => {
                                if (confirmDeleteProjId !== proj.id) {
                                  setConfirmDeleteProjId(proj.id);
                                  return;
                                }
                                setMenuProjectId(null);
                                setConfirmDeleteProjId(null);
                                void onDeleteProject(proj.id);
                              }}
                            >
                              {confirmDeleteProjId === proj.id ? "确认删除（保留对话）" : "删除项目"}
                            </button>
                          </div>
                        ) : null}
                      </div>

                      {!proj.collapsed ? (
                        <div className="v-project-items">
                          {groupSessions.length === 0 ? (
                            <div className="v-project-empty">拖拽对话至此</div>
                          ) : (
                            groupSessions.map((s) => renderSessionRow(s))
                          )}
                        </div>
                      ) : null}
                    </div>
                  );
                })}

                {(() => {
                  const unassigned = nonPinnedSessions.filter(
                    (s) => !s.projectId || !orderedProjects.some((p) => p.id === s.projectId),
                  );
                  const dropUnassigned =
                    dragVisual?.kind === "session" &&
                    dragVisual.dropTarget?.kind === "project-drop" &&
                    dragVisual.dropTarget.projectId === null;
                  if (unassigned.length === 0 && orderedProjects.length > 0) {
                    return (
                      <div
                        className="v-sidebar-section"
                        data-drop-project-target="__unassigned__"
                        data-drop-target-active={dropUnassigned ? "true" : undefined}
                      >
                        {dragVisual?.kind === "session" ? (
                          <div className="v-section-label">拖至此处移出项目</div>
                        ) : null}
                      </div>
                    );
                  }
                  return (
                    <div
                      className="v-sidebar-section"
                      data-drop-project-target="__unassigned__"
                      data-drop-target-active={dropUnassigned ? "true" : undefined}
                    >
                      {orderedProjects.length > 0 ? <div className="v-section-label">未归类</div> : null}
                      {unassigned.map((s) => renderSessionRow(s))}
                    </div>
                  );
                })()}
              </>
            ) : (
              <div className="v-sidebar-section">
                {nonPinnedSessions.map((s) => renderSessionRow(s))}
              </div>
            )}
          </>
        )}
      </div>

      {dragVisual ? (
        <div
          className="v-drag-pill"
          style={{
            left: dragVisual.clientX + 12,
            top: dragVisual.clientY - 14,
          }}
        >
          {dragVisual.kind === "project" ? <FolderIcon size={12} /> : null}
          <span>{dragVisual.label}</span>
        </div>
      ) : null}

      <div className="v-sidebar-footer">
        <button
          type="button"
          className="v-ghost-btn v-icon-btn"
          title="设置 (⌘,)"
          aria-label="设置"
          onClick={onOpenSettings}
        >
          <SettingsGearIcon size={16} />
        </button>
      </div>
    </aside>
  );
};
