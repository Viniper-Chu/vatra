import { useCallback, useEffect, useRef, useState } from "react";
import type React from "react";
import type { ReasoningEffort } from "../../shared/model-presets";
import {
  DEFAULT_APP_SETTINGS,
  SIDEBAR_WIDTH_RANGE,
  type AppSettings,
  type AppUpdateCheckResult,
  type DraftModelConfig,
  type ModelCombo,
  type PermissionMode,
  type ProjectIconKind,
  type ProjectSummary,
  type SandboxStatusDetail,
  type SessionDetail,
  type SessionSummary,
  type SettingsTab,
  type SidebarSortMode,
  type ThemeMode,
} from "../../shared/protocol";
import { callRpc, pickProjectDirectory, setDesktopTheme } from "../lib/desktop-api";
import {
  replaceSessionSummary,
  upsertCheckpoint,
  withSessionSummary,
} from "./session-stream-reducer";
import { errorMessage } from "../../shared/errors";
import { beginColumnDrag } from "../lib/column-drag";

function resolveDomTheme(mode: ThemeMode): "light" | "dark" {
  if (mode === "light" || mode === "dark") return mode;
  return window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches
    ? "dark"
    : "light";
}

interface UseVatraWorkspaceAndSettingsParams {
  ready: boolean;
  settings: AppSettings;
  setSettings: React.Dispatch<React.SetStateAction<AppSettings>>;
  modelCombos: ModelCombo[];
  setProjects: React.Dispatch<React.SetStateAction<ProjectSummary[]>>;
  setSessions: React.Dispatch<React.SetStateAction<SessionSummary[]>>;
  activeSession: SessionDetail | null;
  setActiveSession: React.Dispatch<React.SetStateAction<SessionDetail | null>>;
  activeSessionId: string | null;
  draftSelection: DraftModelConfig;
  setDraftSelection: React.Dispatch<React.SetStateAction<DraftModelConfig>>;
  draftPermissionMode: PermissionMode;
  setDraftPermissionMode: React.Dispatch<React.SetStateAction<PermissionMode>>;
  workbenchOpen: boolean;
  workbenchWidth: number;
  setSidebarDragWidth: React.Dispatch<React.SetStateAction<number | null>>;
  setSettingsTab: React.Dispatch<React.SetStateAction<SettingsTab>>;
  setSettingsOpen: React.Dispatch<React.SetStateAction<boolean>>;
  workspaceMenuOpen: boolean;
  setWorkspaceMenuOpen: React.Dispatch<React.SetStateAction<boolean>>;
  sandboxBusy: boolean;
  setSandboxBusy: React.Dispatch<React.SetStateAction<boolean>>;
  setSandboxInfo: React.Dispatch<React.SetStateAction<SandboxStatusDetail | null>>;
  setSandboxError: React.Dispatch<React.SetStateAction<string | null>>;
}

export function useVatraWorkspaceAndSettings({
  ready,
  settings,
  setSettings,
  modelCombos,
  setProjects,
  setSessions,
  activeSession,
  setActiveSession,
  activeSessionId,
  draftSelection,
  setDraftSelection,
  draftPermissionMode,
  setDraftPermissionMode,
  workbenchOpen,
  workbenchWidth,
  setSidebarDragWidth,
  setSettingsTab,
  setSettingsOpen,
  workspaceMenuOpen,
  setWorkspaceMenuOpen,
  sandboxBusy,
  setSandboxBusy,
  setSandboxInfo,
  setSandboxError,
}: UseVatraWorkspaceAndSettingsParams) {
  const [updateInfo, setUpdateInfo] = useState<AppUpdateCheckResult | null>(null);
  const [updateChecking, setUpdateChecking] = useState(false);
  const [updateModalOpen, setUpdateModalOpen] = useState(false);
  const initialUpdateCheckedRef = useRef(false);
  const handleToggleSidebar = async () => {
    const updated = await callRpc("settings.update", {
      sidebarCollapsed: !settings.sidebarCollapsed,
    });
    setSettings(updated);
  };

  const handleStartSidebarResize = (e: React.MouseEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    const savedWidth = settings.sidebarWidth || DEFAULT_APP_SETTINGS.sidebarWidth;
    let latestWidth = savedWidth;
    setSidebarDragWidth(savedWidth);
    beginColumnDrag(
      e,
      (dx) => {
        const { min, max } = SIDEBAR_WIDTH_RANGE;
        const maxAllowed = Math.max(min, Math.min(max, window.innerWidth - (workbenchOpen ? workbenchWidth + 340 : 420)));
        latestWidth = Math.round(Math.min(maxAllowed, Math.max(min, savedWidth + dx)));
        setSidebarDragWidth(latestWidth);
      },
      () => {
        if (latestWidth !== savedWidth) {
          setSettings((prev) => ({ ...prev, sidebarWidth: latestWidth }));
        }
        setSidebarDragWidth(null);
        if (latestWidth !== savedWidth) {
          void handleUpdateSettings({ sidebarWidth: latestWidth });
        }
      },
    );
  };

  const handleResetSidebarWidth = () => {
    const defaultWidth = DEFAULT_APP_SETTINGS.sidebarWidth;
    if ((settings.sidebarWidth || defaultWidth) !== defaultWidth) {
      void handleUpdateSettings({ sidebarWidth: defaultWidth });
    }
  };


  const handleChangeSortMode = async (mode: SidebarSortMode) => {
    setSettings((prev) => ({ ...prev, sidebarSortMode: mode }));
    const updated = await callRpc("settings.update", { sidebarSortMode: mode });
    setSettings(updated);
  };

  const handleUpdateTheme = async (themeMode: ThemeMode) => {
    const updated = await callRpc("settings.update", { themeMode });
    setSettings(updated);
    await setDesktopTheme(themeMode);
  };

  const handleCheckUpdate = useCallback(
    async (opts?: { openModal?: boolean }) => {
      setUpdateChecking(true);
      try {
        const res = await callRpc("app.checkUpdate", {});
        setUpdateInfo(res);
        if (opts?.openModal) {
          setUpdateModalOpen(true);
        }
      } finally {
        setUpdateChecking(false);
      }
    },
    [],
  );

  const handleInstallUpdate = useCallback(
    async (opts: { downloadUrl: string; targetVersion: string; dryRun: boolean }) => {
      return callRpc("app.installUpdate", opts);
    },
    [],
  );

  useEffect(() => {
    if (!ready || initialUpdateCheckedRef.current) return;
    initialUpdateCheckedRef.current = true;
    const timer = window.setTimeout(() => {
      void callRpc("app.checkUpdate", {})
        .then((res) => {
          setUpdateInfo((prev) => (prev ? prev : res));
        })
        .catch(() => undefined);
    }, 1400);
    return () => window.clearTimeout(timer);
  }, [ready]);

  const handleUpdateDefaultPermission = async (defaultPermissionMode: PermissionMode) => {
    const updated = await callRpc("settings.update", { defaultPermissionMode });
    setSettings(updated);
    if (!activeSession) {
      setDraftPermissionMode(updated.defaultPermissionMode);
    }
  };

  const handleUpdateSettings = async (patch: Partial<AppSettings>) => {
    const updated = await callRpc("settings.update", patch);
    setSettings(updated);

    const orchPatch: Partial<DraftModelConfig> & {
      comboId?: string | null;
      dualModelEnabled?: boolean;
      plannerConnectionId?: string;
      plannerModelId?: string;
      plannerReasoningEffort?: ReasoningEffort;
      executorConnectionId?: string;
      executorModelId?: string;
      executorReasoningEffort?: ReasoningEffort;
    } = {};
    if (patch.defaultDualModelEnabled !== undefined) {
      orchPatch.dualModelEnabled = updated.defaultDualModelEnabled;
      if (!updated.defaultDualModelEnabled) {
        orchPatch.comboId = null;
      } else if (updated.defaultComboId) {
        orchPatch.comboId = updated.defaultComboId;
      }
    }
    if (patch.defaultComboId !== undefined) {
      orchPatch.comboId = updated.defaultDualModelEnabled ? updated.defaultComboId : null;
      if (updated.defaultComboId && updated.defaultDualModelEnabled) {
        const matchedCombo = modelCombos.find((c) => c.id === updated.defaultComboId);
        if (matchedCombo) {
          orchPatch.plannerConnectionId = matchedCombo.plannerConnectionId;
          orchPatch.plannerModelId = matchedCombo.plannerModelId;
          orchPatch.plannerReasoningEffort = matchedCombo.plannerEffort;
          orchPatch.executorConnectionId = matchedCombo.executorConnectionId;
          orchPatch.executorModelId = matchedCombo.executorModelId;
          orchPatch.executorReasoningEffort = matchedCombo.executorEffort;
        }
      }
    }
    if (patch.defaultPlannerConnectionId !== undefined) {
      orchPatch.plannerConnectionId = updated.defaultPlannerConnectionId;
    }
    if (patch.defaultPlannerModelId !== undefined) {
      orchPatch.plannerModelId = updated.defaultPlannerModelId;
    }
    if (patch.defaultPlannerEffort !== undefined) {
      orchPatch.plannerReasoningEffort = updated.defaultPlannerEffort;
    }
    if (patch.defaultExecutorConnectionId !== undefined) {
      orchPatch.executorConnectionId = updated.defaultExecutorConnectionId;
    }
    if (patch.defaultExecutorModelId !== undefined) {
      orchPatch.executorModelId = updated.defaultExecutorModelId;
    }
    if (patch.defaultExecutorEffort !== undefined) {
      orchPatch.executorReasoningEffort = updated.defaultExecutorEffort;
    }

    if (Object.keys(orchPatch).length > 0) {
      setDraftSelection((prev) => ({ ...prev, ...orchPatch }));
      setSessions((prev) => prev.map((s) => ({ ...s, ...orchPatch })));
      setActiveSession((prev) =>
        prev ? { ...prev, summary: { ...prev.summary, ...orchPatch } } : null,
      );
    }
  };

  const openSettingsAt = useCallback((tab: SettingsTab = "general") => {
    setSettingsTab(tab);
    setSettingsOpen(true);
  }, []);

  const handleOrganizeSessions = async (params: {
    sessionId?: string;
    pinned?: boolean;
    projectId?: string | null;
    orderedSessionIds?: string[];
  }) => {
    const nextSessions = await callRpc("sessions.organize", params);
    setSessions(nextSessions);
    if (activeSessionId) {
      const updatedActive = nextSessions.find((s) => s.id === activeSessionId);
      if (updatedActive) {
        setActiveSession((prev) => withSessionSummary(prev, updatedActive));
      }
    }
  };

  const handleCreateProject = async (
    name: string,
    folderPath?: string | null,
    iconKind?: ProjectIconKind,
  ) => {
    const created = await callRpc("projects.create", { name, folderPath, iconKind });
    setProjects((prev) => [...prev, created]);
  };

  const handleUpdateProject = async (
    projectId: string,
    patch: {
      name?: string;
      folderPath?: string | null;
      collapsed?: boolean;
      iconKind?: ProjectIconKind;
      customInstructions?: string;
    },
  ) => {
    const updated = await callRpc("projects.update", { projectId, ...patch });
    setProjects((prev) => prev.map((p) => (p.id === projectId ? updated : p)));
    // 若修改了当前活动会话所属项目的目录，重新同步有效目录
    if (patch.folderPath !== undefined && activeSession?.summary.projectId === projectId) {
      const refreshed = await callRpc("sessions.get", { sessionId: activeSession.summary.id });
      setActiveSession(refreshed);
      setSessions((prev) =>
        prev.map((s) => (s.id === refreshed.summary.id ? refreshed.summary : s)),
      );
    }
  };

  const handleDeleteProject = async (projectId: string) => {
    const res = await callRpc("projects.delete", { projectId });
    setProjects((prev) => prev.filter((p) => p.id !== res.deletedId));
    setSessions(res.sessions);
    if (activeSessionId) {
      const updatedActive = res.sessions.find((s) => s.id === activeSessionId);
      if (updatedActive) {
        setActiveSession((prev) => withSessionSummary(prev, updatedActive));
      }
    }
  };

  const handleReorderProjects = async (projectIds: string[]) => {
    const next = await callRpc("projects.reorder", { projectIds });
    setProjects(next);
  };

  const handleUpdateModelConfig = async (patch: Partial<DraftModelConfig>) => {
    const before = draftSelection;
    setDraftSelection((prev) => ({ ...prev, ...patch }));
    if (activeSession) {
      let updated;
      try {
        updated = await callRpc("sessions.updateModel", {
          sessionId: activeSession.summary.id,
          ...patch,
        });
      } catch (error) {
        // 乐观更新失败（如组合已被删除）时回滚，避免选择器显示与会话实际模型不一致
        setDraftSelection(before);
        throw error;
      }
      setSessions((prev) => replaceSessionSummary(prev, updated));
      setActiveSession((prev) => withSessionSummary(prev, updated));
    }
  };

  const handleChangePermissionMode = async (mode: PermissionMode) => {
    if (!activeSession) {
      setDraftPermissionMode(mode);
      return;
    }
    const updated = await callRpc("sessions.updateAccess", {
      sessionId: activeSession.summary.id,
      permissionMode: mode,
    });
    setSessions((prev) => replaceSessionSummary(prev, updated));
    setActiveSession((prev) => withSessionSummary(prev, updated));
  };

  const handleQuickBindDirectory = useCallback(async () => {
    const dir = await pickProjectDirectory();
    if (!dir) return;
    setSandboxError(null);
    if (!activeSession) {
      const created = await callRpc("sessions.create", {
        ...draftSelection,
        permissionMode: draftPermissionMode,
        workspaceDir: dir,
      });
      setSessions((prev) => [created.summary, ...prev]);
      setActiveSession(created);
      return;
    }
    const updated = await callRpc("sessions.updateAccess", {
      sessionId: activeSession.summary.id,
      workspaceDir: dir,
    });
    setSessions((prev) => replaceSessionSummary(prev, updated));
    setActiveSession((prev) => withSessionSummary(prev, updated));
  }, [activeSession, draftPermissionMode, draftSelection]);

  const handleClearSessionDirectory = async () => {
    if (!activeSession) return;
    const updated = await callRpc("sessions.updateAccess", {
      sessionId: activeSession.summary.id,
      workspaceDir: null,
    });
    setSessions((prev) => replaceSessionSummary(prev, updated));
    setActiveSession((prev) => withSessionSummary(prev, updated));
    if (!updated.effectiveWorkspaceDir) {
      setWorkspaceMenuOpen(false);
    }
  };

  const handleEnableSandbox = async () => {
    if (!activeSession || sandboxBusy) return;
    setSandboxBusy(true);
    setSandboxError(null);
    try {
      const res = await callRpc("sandbox.enable", { sessionId: activeSession.summary.id });
      setSessions((prev) => replaceSessionSummary(prev, res.summary));
      setActiveSession((prev) => withSessionSummary(prev, res.summary));
      setSandboxInfo(res.sandbox);
    } catch (err) {
      setSandboxError(errorMessage(err));
    } finally {
      setSandboxBusy(false);
    }
  };

  const handleResolveSandbox = async (action: "apply" | "discard") => {
    if (!activeSession || sandboxBusy) return;
    setSandboxBusy(true);
    setSandboxError(null);
    try {
      const res = await callRpc("sandbox.resolve", {
        sessionId: activeSession.summary.id,
        action,
      });
      setSessions((prev) => replaceSessionSummary(prev, res.summary));
      setActiveSession((prev) =>
        prev && prev.summary.id === res.summary.id
          ? {
              ...prev,
              summary: res.summary,
              checkpoints: res.appliedCheckpoint
                ? upsertCheckpoint(prev.checkpoints, res.appliedCheckpoint)
                : prev.checkpoints,
            }
          : prev,
      );
      setSandboxInfo(null);
      setWorkspaceMenuOpen(false);
    } catch (err) {
      setSandboxError(errorMessage(err));
    } finally {
      setSandboxBusy(false);
    }
  };

  const handleOpenWorkspaceMenu = async () => {
    const summary = activeSession?.summary;
    if (!summary?.effectiveWorkspaceDir) {
      await handleQuickBindDirectory();
      return;
    }
    const nextOpen = !workspaceMenuOpen;
    setWorkspaceMenuOpen(nextOpen);
    setSandboxError(null);
    if (nextOpen && summary.sandboxPath) {
      try {
        const info = await callRpc("sandbox.inspect", { sessionId: summary.id });
        setSandboxInfo(info);
      } catch (err) {
        setSandboxError(errorMessage(err));
      }
    }
  };


  return {
    updateInfo,
    updateChecking,
    updateModalOpen,
    setUpdateModalOpen,
    handleToggleSidebar,
    handleStartSidebarResize,
    handleResetSidebarWidth,
    handleChangeSortMode,
    handleUpdateTheme,
    handleCheckUpdate,
    handleInstallUpdate,
    handleUpdateDefaultPermission,
    handleUpdateSettings,
    openSettingsAt,
    handleOrganizeSessions,
    handleCreateProject,
    handleUpdateProject,
    handleDeleteProject,
    handleReorderProjects,
    handleUpdateModelConfig,
    handleChangePermissionMode,
    handleQuickBindDirectory,
    handleClearSessionDirectory,
    handleEnableSandbox,
    handleResolveSandbox,
    handleOpenWorkspaceMenu,
  };
}

interface UseVatraDomAndGlobalShortcutsParams {
  settings: AppSettings;
  workspaceMenuOpen: boolean;
  workspaceMenuRef: React.RefObject<HTMLDivElement | null>;
  setWorkspaceMenuOpen: React.Dispatch<React.SetStateAction<boolean>>;
  commandPaletteOpen: boolean;
  setCommandPaletteOpen: React.Dispatch<React.SetStateAction<boolean>>;
  editingProject: ProjectSummary | null;
  setEditingProject: React.Dispatch<React.SetStateAction<ProjectSummary | null>>;
  settingsOpen: boolean;
  setSettingsOpen: React.Dispatch<React.SetStateAction<boolean>>;
  setWorkbenchOpen: React.Dispatch<React.SetStateAction<boolean>>;
  handleNewSession: (projectId?: string | null) => Promise<void>;
}

/** 同步 HTML 主题/阅读属性、工作区外点关闭与全局快捷键（⌘K/⌘N/⌘B/⌘,/Esc） */
export function useVatraDomAndGlobalShortcuts({
  settings,
  workspaceMenuOpen,
  workspaceMenuRef,
  setWorkspaceMenuOpen,
  commandPaletteOpen,
  setCommandPaletteOpen,
  editingProject,
  setEditingProject,
  settingsOpen,
  setSettingsOpen,
  setWorkbenchOpen,
  handleNewSession,
}: UseVatraDomAndGlobalShortcutsParams) {
  useEffect(() => {
    const apply = () => {
      document.documentElement.setAttribute("data-resolved-theme", resolveDomTheme(settings.themeMode));
    };
    apply();
    const mq = window.matchMedia?.("(prefers-color-scheme: dark)");
    if (!mq || settings.themeMode !== "system") return;
    const onChange = () => apply();
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  }, [settings.themeMode]);

  useEffect(() => {
    const el = document.documentElement;
    el.setAttribute("data-font-scale", settings.fontScale ?? "default");
    el.setAttribute("data-reply-font", settings.replyFontFamily ?? "sans");
    el.setAttribute("data-chat-width", settings.chatWidthMode ?? "narrow");
    el.setAttribute("data-reduce-motion", settings.reduceMotion ?? "system");
  }, [settings.fontScale, settings.replyFontFamily, settings.chatWidthMode, settings.reduceMotion]);

  useEffect(() => {
    if (!workspaceMenuOpen) return;
    const close = (e: MouseEvent) => {
      if (workspaceMenuRef.current && !workspaceMenuRef.current.contains(e.target as Node)) {
        setWorkspaceMenuOpen(false);
      }
    };
    window.addEventListener("mousedown", close);
    return () => window.removeEventListener("mousedown", close);
  }, [workspaceMenuOpen, workspaceMenuRef, setWorkspaceMenuOpen]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setCommandPaletteOpen((o) => !o);
      } else if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "n") {
        e.preventDefault();
        void handleNewSession(null);
      } else if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "b") {
        e.preventDefault();
        setWorkbenchOpen((o) => !o);
      } else if ((e.metaKey || e.ctrlKey) && e.key === ",") {
        e.preventDefault();
        setSettingsOpen((o) => !o);
      } else if (e.key === "Escape") {
        if (commandPaletteOpen) setCommandPaletteOpen(false);
        else if (editingProject) setEditingProject(null);
        else if (settingsOpen) setSettingsOpen(false);
        else if (workspaceMenuOpen) setWorkspaceMenuOpen(false);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    commandPaletteOpen,
    editingProject,
    handleNewSession,
    setCommandPaletteOpen,
    setEditingProject,
    setSettingsOpen,
    setWorkbenchOpen,
    settingsOpen,
    workspaceMenuOpen,
    setWorkspaceMenuOpen,
  ]);
}
