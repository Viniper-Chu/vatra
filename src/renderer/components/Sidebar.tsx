import React, { useEffect, useMemo, useRef, useState } from "react";
import { folderBaseName } from "../../shared/path-utils";
import type { MainSurface, ProjectIconKind, ProjectSummary, SessionSummary, SidebarSortMode } from "../../shared/protocol";
import {
  AutomationClockIcon,
  CheckIcon,
  ChevronIcon,
  ComposeNewIcon,
  CopyIcon,
  DownloadExportIcon,
  EditPencilIcon,
  ExtensionsPuzzleIcon,
  FilePdfIcon,
  FolderIcon,
  FolderOpenIcon,
  FolderPlusIcon,
  MoreDotsIcon,
  PinIcon,
  PlusIcon,
  SearchGlassIcon,
  SettingsGearIcon,
  SidebarToggleIcon,
  SlidersIcon,
  SortModeIcon,
  TrashDeleteIcon,
} from "./Icons";
import { openContextMenu, type ContextMenuItem } from "./ContextMenu";
import { UserAvatar } from "./UserAvatar";
import {
  groupSessionsByRecency,
  PROJECT_ICON_OPTIONS,
  ProjectCreateForm,
  renderProjectGlyph,
  SessionItemRow,
  SORT_LABELS,
} from "./sidebar/SidebarSubcomponents";


interface SidebarProps {
  width: number;
  userAvatarDataUrl?: string | null;
  sessions: SessionSummary[];
  projects: ProjectSummary[];
  sortMode: SidebarSortMode;
  activeSessionId: string | null;
  mainSurface: MainSurface;
  enabledAutomationsCount: number;
  unreadAutomationCount?: number;
  onChangeMainSurface: (surface: MainSurface) => void;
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
  onCreateProject: (name: string, folderPath?: string | null, iconKind?: ProjectIconKind) => Promise<void>;
  onUpdateProject: (
    projectId: string,
    patch: { name?: string; folderPath?: string | null; collapsed?: boolean; iconKind?: ProjectIconKind },
  ) => Promise<void>;
  onDeleteProject: (projectId: string) => Promise<void>;
  onReorderProjects: (projectIds: string[]) => Promise<void>;
  onOpenProjectSettings: (project: ProjectSummary) => void;
  onPickDirectory: () => Promise<string | null>;
  onOpenSearch?: () => void;
  onOpenSettings: () => void;
  onExportSessionMarkdown?: (sessionId: string) => Promise<void>;
  onExportSessionPdf?: (sessionId: string) => Promise<void>;
  onRevealDirectory?: (dirPath: string) => Promise<void>;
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

export const Sidebar: React.FC<SidebarProps> = ({
  width,
  userAvatarDataUrl,
  sessions,
  projects,
  sortMode,
  activeSessionId,
  mainSurface,
  enabledAutomationsCount,
  unreadAutomationCount = 0,
  onChangeMainSurface,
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
  onOpenSearch,
  onOpenSettings,
  onExportSessionMarkdown,
  onExportSessionPdf,
  onRevealDirectory,
}) => {
  const [sortMenuOpen, setSortMenuOpen] = useState(false);
  const [creatingProject, setCreatingProject] = useState(false);
  const [newProjectName, setNewProjectName] = useState("");
  const [newProjectFolder, setNewProjectFolder] = useState<string | null>(null);
  const [newProjectIconKind, setNewProjectIconKind] = useState<ProjectIconKind>("folder");

  const [menuSessionId, setMenuSessionId] = useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editingTitle, setEditingTitle] = useState("");

  const [menuProjectId, setMenuProjectId] = useState<string | null>(null);
  const [confirmDeleteProjId, setConfirmDeleteProjId] = useState<string | null>(null);
  const [editingProjectId, setEditingProjectId] = useState<string | null>(null);
  const [editingProjectName, setEditingProjectName] = useState("");

  const [dragVisual, setDragVisual] = useState<ActiveDragVisual | null>(null);
  const [nowTick, setNowTick] = useState(() => Date.now());
  const justDraggedUntilRef = useRef(0);
  const sortMenuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const id = window.setInterval(() => setNowTick(Date.now()), 30_000);
    return () => window.clearInterval(id);
  }, []);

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
      setNewProjectIconKind("folder");
      return;
    }
    setCreatingProject(false);
    setNewProjectName("");
    const folder = newProjectFolder;
    const iconKind = newProjectIconKind;
    setNewProjectFolder(null);
    setNewProjectIconKind("folder");
    await onCreateProject(trimmed, folder, iconKind);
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

  const openSessionContextMenu = (e: React.MouseEvent, s: SessionSummary) => {
    e.preventDefault();
    e.stopPropagation();
    setMenuSessionId(null);
    setMenuProjectId(null);
    setSortMenuOpen(false);
    const projectSubmenu: ContextMenuItem[] = [
      ...orderedProjects.map((proj) => ({
        id: `ctx-move-${proj.id}`,
        label: proj.name,
        checked: s.projectId === proj.id,
        onSelect: () => onOrganizeSessions({ sessionId: s.id, projectId: proj.id }),
      })),
      ...(s.projectId !== null
        ? [
            { id: "ctx-move-sep", separator: true },
            {
              id: "ctx-move-none",
              label: "移出项目（未归类）",
              onSelect: () => onOrganizeSessions({ sessionId: s.id, projectId: null }),
            },
          ]
        : []),
    ];

    const items: ContextMenuItem[] = [
      {
        id: "pin",
        label: s.pinned ? "取消置顶" : "置顶对话",
        icon: <PinIcon size={13} />,
        onSelect: () => onOrganizeSessions({ sessionId: s.id, pinned: !s.pinned }),
      },
      {
        id: "rename",
        label: "重命名对话",
        icon: <EditPencilIcon size={13} />,
        onSelect: () => {
          setEditingId(s.id);
          setEditingTitle(s.title);
        },
      },
      ...(orderedProjects.length > 0
        ? [
            {
              id: "move-project",
              label: "归入项目",
              icon: <FolderIcon size={13} />,
              submenu: projectSubmenu,
            },
          ]
        : []),
      { id: "sep-1", separator: true },
      {
        id: "copy-title",
        label: "复制对话标题",
        icon: <CopyIcon size={13} />,
        onSelect: () => navigator.clipboard.writeText(s.title),
      },
      ...(onExportSessionMarkdown
        ? [
            {
              id: "export-md",
              label: "导出为 Markdown",
              icon: <DownloadExportIcon size={13} />,
              onSelect: () => onExportSessionMarkdown(s.id),
            },
          ]
        : []),
      ...(onExportSessionPdf
        ? [
            {
              id: "export-pdf",
              label: "导出为精排 PDF",
              icon: <FilePdfIcon size={13} />,
              onSelect: () => onExportSessionPdf(s.id),
            },
          ]
        : []),
      ...(s.effectiveWorkspaceDir && onRevealDirectory
        ? [
            {
              id: "reveal-dir",
              label: "在访达中显示工作目录",
              icon: <FolderOpenIcon size={13} />,
              onSelect: () => onRevealDirectory(s.effectiveWorkspaceDir!),
            },
          ]
        : []),
      { id: "sep-2", separator: true },
      {
        id: "delete-sess",
        label: s.isRunning ? "生成中不可删除" : "删除对话",
        icon: <TrashDeleteIcon size={13} />,
        danger: true,
        disabled: s.isRunning,
        onSelect: () => onDeleteSession(s.id),
      },
    ];
    openContextMenu(e.clientX, e.clientY, items);
  };

  const openProjectContextMenu = (e: React.MouseEvent, proj: ProjectSummary) => {
    e.preventDefault();
    e.stopPropagation();
    setMenuSessionId(null);
    setMenuProjectId(null);
    const items: ContextMenuItem[] = [
      {
        id: "proj-new-chat",
        label: "在此项目新建对话",
        icon: <ComposeNewIcon size={13} />,
        onSelect: () => {
          onChangeMainSurface("chat");
          if (proj.collapsed) void onUpdateProject(proj.id, { collapsed: false });
          onNewSession(proj.id);
        },
      },
      {
        id: "proj-toggle",
        label: proj.collapsed ? "展开项目分组" : "收起项目分组",
        icon: renderProjectGlyph(proj.iconKind ?? "folder", !proj.collapsed),
        onSelect: () => onUpdateProject(proj.id, { collapsed: !proj.collapsed }),
      },
      {
        id: "proj-icons",
        label: "切换项目图标",
        icon: renderProjectGlyph(proj.iconKind ?? "folder", false),
        submenu: PROJECT_ICON_OPTIONS.map((opt) => ({
          id: `icon-${opt.id}`,
          label: opt.label,
          checked: (proj.iconKind ?? "folder") === opt.id,
          icon: renderProjectGlyph(opt.id, false),
          onSelect: () => onUpdateProject(proj.id, { iconKind: opt.id }),
        })),
      },
      { id: "proj-sep-1", separator: true },
      {
        id: "proj-settings",
        label: "项目规范与目录设置…",
        icon: <SlidersIcon size={13} />,
        onSelect: () => onOpenProjectSettings(proj),
      },
      {
        id: "proj-rename",
        label: "重命名项目",
        icon: <EditPencilIcon size={13} />,
        onSelect: () => {
          setEditingProjectId(proj.id);
          setEditingProjectName(proj.name);
        },
      },
      {
        id: "proj-bind-dir",
        label: proj.folderPath ? "更换绑定目录…" : "绑定本地目录…",
        icon: <FolderIcon size={13} />,
        onSelect: async () => {
          const dir = await onPickDirectory();
          if (dir) await onUpdateProject(proj.id, { folderPath: dir });
        },
      },
      ...(proj.folderPath && onRevealDirectory
        ? [
            {
              id: "proj-reveal",
              label: "在访达中显示目录",
              icon: <FolderOpenIcon size={13} />,
              onSelect: () => onRevealDirectory(proj.folderPath!),
            },
          ]
        : []),
      ...(proj.folderPath
        ? [
            {
              id: "proj-unbind",
              label: "解除目录绑定",
              onSelect: () => onUpdateProject(proj.id, { folderPath: null }),
            },
          ]
        : []),
      { id: "proj-sep-2", separator: true },
      {
        id: "proj-delete",
        label: "删除项目（保留对话）",
        icon: <TrashDeleteIcon size={13} />,
        danger: true,
        onSelect: () => onDeleteProject(proj.id),
      },
    ];
    openContextMenu(e.clientX, e.clientY, items);
  };

  const openSidebarBlankContextMenu = (e: React.MouseEvent) => {
    const target = e.target as HTMLElement;
    if (target.closest(".v-session-row, .v-project-head, .v-project-creator, input")) return;
    e.preventDefault();
    e.stopPropagation();
    openContextMenu(e.clientX, e.clientY, [
      {
        id: "sb-new-chat",
        label: "发起新对话",
        icon: <ComposeNewIcon size={13} />,
        shortcut: "⌘N",
        onSelect: () => {
          onChangeMainSurface("chat");
          onNewSession(null);
        },
      },
      {
        id: "sb-new-proj",
        label: "新建项目分组",
        icon: <FolderPlusIcon size={13} />,
        onSelect: () => {
          setCreatingProject(true);
          setNewProjectName("");
          setNewProjectFolder(null);
          setNewProjectIconKind("folder");
        },
      },
      {
        id: "sb-sort",
        label: "会话排列方式",
        icon: <SortModeIcon size={13} />,
        submenu: SORT_LABELS.map((item) => ({
          id: `sb-sort-${item.id}`,
          label: item.label,
          checked: sortMode === item.id,
          onSelect: () => onChangeSortMode(item.id),
        })),
      },
      { id: "sb-sep", separator: true },
      {
        id: "sb-auto",
        label: "打开自动化收件箱",
        icon: <AutomationClockIcon size={13} />,
        onSelect: () => onChangeMainSurface("automations"),
      },
      {
        id: "sb-ext",
        label: "管理技能与插件",
        icon: <ExtensionsPuzzleIcon size={13} />,
        onSelect: () => onChangeMainSurface("extensions"),
      },
      {
        id: "sb-settings",
        label: "打开应用设置",
        icon: <SettingsGearIcon size={13} />,
        shortcut: "⌘,",
        onSelect: onOpenSettings,
      },
    ]);
  };

  const renderSessionRow = (s: SessionSummary) => (
    <SessionItemRow
      key={s.id}
      session={s}
      nowTick={nowTick}
      mainSurface={mainSurface}
      activeSessionId={activeSessionId}
      editingId={editingId}
      editingTitle={editingTitle}
      menuSessionId={menuSessionId}
      confirmDeleteId={confirmDeleteId}
      dragVisual={dragVisual}
      orderedProjects={orderedProjects}
      justDraggedUntilRef={justDraggedUntilRef}
      onDragStart={handleDragStart}
      onOpenContextMenu={openSessionContextMenu}
      onChangeMainSurface={onChangeMainSurface}
      onSelectSession={onSelectSession}
      setEditingId={setEditingId}
      setEditingTitle={setEditingTitle}
      onCommitRename={commitSessionRename}
      setMenuProjectId={setMenuProjectId}
      setSortMenuOpen={setSortMenuOpen}
      setConfirmDeleteId={setConfirmDeleteId}
      setMenuSessionId={setMenuSessionId}
      onOrganizeSessions={onOrganizeSessions}
      onDeleteSession={onDeleteSession}
    />
  );

  const unassignedSessions = useMemo(
    () =>
      nonPinnedSessions.filter(
        (s) => !s.projectId || !orderedProjects.some((p) => p.id === s.projectId),
      ),
    [nonPinnedSessions, orderedProjects],
  );
  const threadListSessions = sortMode === "project" ? unassignedSessions : nonPinnedSessions;
  // 分组基准每 30 秒随 nowTick 刷新，跨午夜时「今天/昨天」自动滚动
  const recencyGroups = useMemo(
    () => (sortMode === "time" ? groupSessionsByRecency(threadListSessions, nowTick) : []),
    [sortMode, threadListSessions, nowTick],
  );

  return (
    <aside className="v-sidebar" style={{ width }}>
      <div className="v-sidebar-top v-drag">
        <button
          type="button"
          className="v-ghost-btn v-icon-btn v-no-drag"
          data-tip="收起侧栏"
          aria-label="收起侧栏"
          onClick={onToggleCollapse}
        >
          <SidebarToggleIcon size={16} />
        </button>
      </div>

      {/* 左上角全局入口：新对话、自动化、技能与插件 */}
      <nav className="v-sidebar-nav" aria-label="工作区主导航" onContextMenu={openSidebarBlankContextMenu}>
        <button
          type="button"
          className="v-ghost-btn v-nav-item v-nav-item-new"
          data-active={mainSurface === "chat" && !activeSessionId ? "true" : "false"}
          data-tip="发起新对话"
          data-kbd="⌘N"
          onClick={() => {
            onChangeMainSurface("chat");
            onNewSession(null);
          }}
        >
          <span className="v-nav-item-left">
            <span className="v-nav-new-icon" aria-hidden="true">
              <PlusIcon size={12} />
            </span>
            <span>新对话</span>
          </span>
          <span className="v-nav-kbd">⌘N</span>
        </button>

        <button
          type="button"
          className="v-ghost-btn v-nav-item v-nav-item-search"
          data-active="false"
          data-tip="快速检索历史对话、工程文件与命令"
          data-kbd="⌘K"
          onClick={() => onOpenSearch?.()}
        >
          <span className="v-nav-item-left">
            <SearchGlassIcon size={14} />
            <span>搜索</span>
          </span>
          <span className="v-nav-kbd">⌘K</span>
        </button>

        <button
          type="button"
          className="v-ghost-btn v-nav-item"
          data-active={mainSurface === "automations" ? "true" : "false"}
          data-tip="自动化收件箱与定时巡检规则"
          onClick={() => onChangeMainSurface("automations")}
        >
          <span className="v-nav-item-left">
            <AutomationClockIcon size={15} />
            <span>自动化</span>
          </span>
          {unreadAutomationCount > 0 ? (
            <span className="v-session-badge v-session-badge-unread v-tabular">{unreadAutomationCount}</span>
          ) : enabledAutomationsCount > 0 ? (
            <span className="v-session-badge v-tabular">{enabledAutomationsCount}</span>
          ) : null}
        </button>

        <button
          type="button"
          className="v-ghost-btn v-nav-item"
          data-active={mainSurface === "extensions" ? "true" : "false"}
          data-tip="管理内置技能、目录规则与 MCP 工具"
          onClick={() => onChangeMainSurface("extensions")}
        >
          <span className="v-nav-item-left">
            <ExtensionsPuzzleIcon size={15} />
            <span>技能与插件</span>
          </span>
        </button>
      </nav>

      <div className="v-sidebar-list v-scroll" onContextMenu={openSidebarBlankContextMenu}>
        {/* 1. 置顶区（清晰分区隔离） */}
        {pinnedSessions.length > 0 || dragVisual?.kind === "session" ? (
          <div className="v-sidebar-section" data-drop-pinned-zone="true">
            <div className="v-section-head">
              <span className="v-section-title">
                <span>置顶</span>
              </span>
            </div>
            {pinnedSessions.map((s) => renderSessionRow(s))}
          </div>
        ) : null}

        {/* 2. 项目区（Codex 式项目管理：支持创建项目、目录绑定、折叠/展开小图标随动、新建项目对话） */}
        <div className="v-sidebar-section v-projects-section">
          <div className="v-section-head">
            <span className="v-section-title">
              <span>项目</span>
            </span>
            <button
              type="button"
              className="v-ghost-btn v-section-add-btn"
              title="新建项目分组"
              aria-label="新建项目分组"
              onClick={() => {
                setCreatingProject((v) => !v);
                setNewProjectName("");
                setNewProjectFolder(null);
                setNewProjectIconKind("folder");
              }}
            >
              <FolderPlusIcon size={13} />
            </button>
          </div>

          {creatingProject ? (
            <ProjectCreateForm
              newProjectName={newProjectName}
              newProjectFolder={newProjectFolder}
              newProjectIconKind={newProjectIconKind}
              setNewProjectName={setNewProjectName}
              setNewProjectIconKind={setNewProjectIconKind}
              setNewProjectFolder={setNewProjectFolder}
              setCreatingProject={setCreatingProject}
              onPickDirectory={onPickDirectory}
              onCommitCreate={commitCreateProject}
            />
          ) : null}

          {orderedProjects.length === 0 && !creatingProject ? (
            <button
              type="button"
              className="v-ghost-btn v-project-empty-trigger"
              onClick={() => {
                setCreatingProject(true);
                setNewProjectName("");
                setNewProjectFolder(null);
              }}
            >
              <PlusIcon size={12} />
              <span>新建项目与目录分组</span>
            </button>
          ) : null}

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
                data-collapsed={proj.collapsed ? "true" : "false"}
                data-drop-project-target={proj.id}
                data-drop-target-active={dropSessIntoProj ? "true" : undefined}
                data-drop-line={dropProjReorder ?? undefined}
              >
                <div
                  className="v-project-head"
                  data-drop-project-head={proj.id}
                  onPointerDown={(e) => handleDragStart(e, "project", proj.id, proj.name)}
                  onContextMenu={(e) => openProjectContextMenu(e, proj)}
                  onClick={() => {
                    if (Date.now() < justDraggedUntilRef.current || isEditingProj) return;
                    void onUpdateProject(proj.id, { collapsed: !proj.collapsed });
                  }}
                >
                  <span
                    className="v-project-folder-icon"
                    data-expanded={!proj.collapsed ? "true" : "false"}
                    style={{
                      color: !proj.collapsed || proj.folderPath ? "var(--accent)" : "var(--text-muted)",
                    }}
                    title={proj.collapsed ? "点击展开项目" : "点击收起项目"}
                  >
                    {renderProjectGlyph(proj.iconKind ?? "folder", proj.collapsed)}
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

                  {!isEditingProj && proj.collapsed && groupSessions.length > 0 ? (
                    <span className="v-section-count v-tabular">{groupSessions.length}</span>
                  ) : !isEditingProj && proj.folderPath && folderBaseName(proj.folderPath) !== proj.name ? (
                    <span className="v-project-dir-hint">{folderBaseName(proj.folderPath)}</span>
                  ) : null}

                  <ChevronIcon size={11} rotated={!proj.collapsed} />

                  <div className="v-project-actions" onClick={(e) => e.stopPropagation()}>
                    <button
                      type="button"
                      className="v-ghost-btn v-project-action-btn"
                      title="在此项目中新建对话"
                      aria-label="在项目中新建对话"
                      onClick={() => {
                        onChangeMainSurface("chat");
                        if (proj.collapsed) {
                          void onUpdateProject(proj.id, { collapsed: false });
                        }
                        onNewSession(proj.id);
                      }}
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
                      style={{ top: 28, right: 4, minWidth: 176 }}
                      onClick={(e) => e.stopPropagation()}
                    >
                      <div style={{ padding: "4px 8px 6px", display: "flex", alignItems: "center", justifyContent: "space-between", gap: 4 }}>
                        <span style={{ fontSize: 11, color: "var(--text-muted)" }}>图标</span>
                        <div style={{ display: "flex", gap: 2 }}>
                          {PROJECT_ICON_OPTIONS.map((opt) => (
                            <button
                              key={opt.id}
                              type="button"
                              className="v-ghost-btn"
                              data-active={(proj.iconKind ?? "folder") === opt.id ? "true" : "false"}
                              style={{ padding: "3px 5px", borderRadius: 6 }}
                              title={opt.label}
                              onClick={() => {
                                setMenuProjectId(null);
                                void onUpdateProject(proj.id, { iconKind: opt.id });
                              }}
                            >
                              {renderProjectGlyph(opt.id, false)}
                            </button>
                          ))}
                        </div>
                      </div>
                      <div className="v-popover-sep" />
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
                      <button
                        type="button"
                        className="v-ghost-btn v-project-empty-btn"
                        onClick={() => {
                          onChangeMainSurface("chat");
                          onNewSession(proj.id);
                        }}
                      >
                        <PlusIcon size={11} />
                        <span>在此项目新建对话</span>
                      </button>
                    ) : (
                      groupSessions.map((s) => renderSessionRow(s))
                    )}
                  </div>
                ) : null}
              </div>
            );
          })}
        </div>

        {/* 3. 会话区（清晰区分独立会话与时间排序视图） */}
        <div
          className="v-sidebar-section v-threads-section"
          data-drop-project-target="__unassigned__"
          data-drop-target-active={
            dragVisual?.kind === "session" &&
            dragVisual.dropTarget?.kind === "project-drop" &&
            dragVisual.dropTarget.projectId === null
              ? "true"
              : undefined
          }
        >
          <div className="v-section-head">
            <span className="v-section-title">
              <span>{sortMode === "project" ? "未归入项目" : sortMode === "time" ? "最近" : "对话"}</span>
            </span>

            <div style={{ display: "inline-flex", alignItems: "center", gap: 2 }}>
              <div ref={sortMenuRef} style={{ position: "relative" }}>
                <button
                  type="button"
                  className="v-ghost-btn v-section-add-btn"
                  data-active={sortMenuOpen ? "true" : "false"}
                  title="切换会话排列方式"
                  aria-label="排列与分组方式"
                  onClick={(e) => {
                    e.stopPropagation();
                    setMenuSessionId(null);
                    setMenuProjectId(null);
                    setSortMenuOpen((o) => !o);
                  }}
                >
                  <SortModeIcon size={13} />
                </button>

                {sortMenuOpen ? (
                  <div
                    className="v-popover"
                    data-origin="top-right"
                    style={{ top: 28, right: 0, minWidth: 152 }}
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
                  </div>
                ) : null}
              </div>
            </div>
          </div>

          {threadListSessions.length === 0 ? (
            <div className="v-project-empty" style={{ paddingLeft: 10 }}>
              {sessions.length === 0 ? "暂无历史对话" : "拖至此处移出项目"}
            </div>
          ) : sortMode === "time" ? (
            recencyGroups.map((group) => (
              <React.Fragment key={group.label}>
                <div className="v-recency-label">{group.label}</div>
                {group.items.map((s) => renderSessionRow(s))}
              </React.Fragment>
            ))
          ) : (
            threadListSessions.map((s) => renderSessionRow(s))
          )}
        </div>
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
        <button type="button" className="v-ghost-btn v-sidebar-footer-btn" aria-label="设置" onClick={onOpenSettings}>
          <UserAvatar avatarDataUrl={userAvatarDataUrl} size={28} className="v-sidebar-avatar" />
          <span className="v-sidebar-footer-text">
            <span className="v-sidebar-footer-title">Vatra</span>
            <span className="v-sidebar-footer-sub">设置与模型连接</span>
          </span>
          <SettingsGearIcon size={15} />
        </button>
      </div>
    </aside>
  );
};
