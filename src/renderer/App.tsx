import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { isArtifactHeld, streamingAssistantId } from "../shared/artifact-visibility";
import { resolveBranchView } from "../shared/branch-tree";
import { comboDraftSelection } from "../shared/model-combo";
import { nearestSupportedEffort } from "../shared/model-presets";
import {
  DEFAULT_APP_SETTINGS,
  SIDEBAR_WIDTH_RANGE,
  type AppSettings,
  AutomationItem,
  AutomationRunItem,
  BackgroundJobItem,
  ChatAttachment,
  CheckpointDetail,
  ConnectionConfig,
  CustomSlashCommandItem,
  DiscoveredSkillItem,
  DraftModelConfig,
  GitWorkspaceStatus,
  LocalModelStatus,
  MainSurface,
  McpServerConfig,
  ModelCombo,
  PermissionMode,
  ProjectSummary,
  SandboxStatusDetail,
  SessionDetail,
  SessionSummary,
  SettingsTab,
  WorkbenchArtifact,
  WorkbenchTab,
  WorkflowMode,
} from "../shared/protocol";
import { AutomationsView } from "./components/AutomationsView";
import { CommandPalette } from "./components/CommandPalette";
import { Composer } from "./components/Composer";
import { GlobalContextMenuLayer } from "./components/ContextMenu";
import { ExtensionsView } from "./components/ExtensionsView";
import { GoalBanner } from "./components/GoalBanner";
import { GlobalTooltipLayer } from "./components/HoverTooltip";
import { MessageList } from "./components/MessageList";
import { ProjectSettingsModal } from "./components/ProjectSettingsModal";
import { SettingsModal } from "./components/SettingsModal";
import { Sidebar } from "./components/Sidebar";
import { TopbarWorkspaceControl } from "./components/TopbarWorkspaceControl";
import { UpdateModalAndAnimation } from "./components/UpdateControl";
import { WorkbenchPanel } from "./components/WorkbenchPanel";
import {
  callRpc,
  pickProjectDirectory,
  subscribeSessionStream,
} from "./lib/desktop-api";
import {
  reduceActiveSessionOnEvent,
  reduceSessionListOnEvent,
  replaceSessionSummary,
  upsertBackgroundJob,
  withSessionSummary,
} from "./state/session-stream-reducer";
import { useBrowserPanel } from "./state/use-browser-panel";
import { useVatraChatActions } from "./state/use-vatra-chat-actions";
import { useVatraDomainActions } from "./state/use-vatra-domain-actions";
import {
  useVatraDomAndGlobalShortcuts,
  useVatraWorkspaceAndSettings,
} from "./state/use-vatra-workspace-and-settings";

function toDraftSelection(s: SessionSummary): DraftModelConfig {
  return {
    comboId: s.comboId ?? null,
    connectionId: s.connectionId,
    modelId: s.modelId,
    reasoningEffort: s.reasoningEffort,
    dualModelEnabled: s.dualModelEnabled,
    plannerConnectionId: s.plannerConnectionId,
    plannerModelId: s.plannerModelId,
    plannerReasoningEffort: s.plannerReasoningEffort,
    executorConnectionId: s.executorConnectionId,
    executorModelId: s.executorModelId,
    executorReasoningEffort: s.executorReasoningEffort,
  };
}

/** 新产物到达时自动切到的工作台页签；null 表示不打扰。 */
function autoOpenWorkbenchTab(artifact: WorkbenchArtifact): WorkbenchTab | null {
  if (artifact.kind === "plan") return artifact.meta?.approvalStatus === "awaiting_approval" ? "plan" : null;
  if (artifact.kind === "math-canvas") return "canvas";
  if (artifact.kind === "doc-bundle" || artifact.kind === "ocr-repair" || artifact.kind === "svg") return "preview";
  return null;
}

export const App: React.FC = () => {
  const [settings, setSettings] = useState<AppSettings>(DEFAULT_APP_SETTINGS);
  const [connections, setConnections] = useState<ConnectionConfig[]>([]);
  const [modelStatuses, setModelStatuses] = useState<Record<string, LocalModelStatus>>({});
  const [modelCombos, setModelCombos] = useState<ModelCombo[]>([]);
  const [automations, setAutomations] = useState<AutomationItem[]>([]);
  const [automationRuns, setAutomationRuns] = useState<AutomationRunItem[]>([]);
  const [backgroundJobs, setBackgroundJobs] = useState<BackgroundJobItem[]>([]);
  const [skills, setSkills] = useState<DiscoveredSkillItem[]>([]);
  const [customCommands, setCustomCommands] = useState<CustomSlashCommandItem[]>([]);
  const [mcpServers, setMcpServers] = useState<McpServerConfig[]>([]);
  const [skillsLoading, setSkillsLoading] = useState(false);
  const [commandPaletteOpen, setCommandPaletteOpen] = useState(false);
  const [gitStatus, setGitStatus] = useState<GitWorkspaceStatus | null>(null);
  const [gitSelectedPath, setGitSelectedPath] = useState<string | null>(null);
  const [gitDiffText, setGitDiffText] = useState("");
  const [mainSurface, setMainSurface] = useState<MainSurface>("chat");
  const [projects, setProjects] = useState<ProjectSummary[]>([]);
  const [sessions, setSessions] = useState<SessionSummary[]>([]);
  const [activeSession, setActiveSession] = useState<SessionDetail | null>(null);
  const [draftText, setDraftText] = useState("");
  const [quotedText, setQuotedText] = useState<string | null>(null);
  const [draftAttachments, setDraftAttachments] = useState<ChatAttachment[]>([]);
  const [attachmentBusy, setAttachmentBusy] = useState(false);
  const [composerFocusKey, setComposerFocusKey] = useState(0);

  const [draftSelection, setDraftSelection] = useState<DraftModelConfig>(() => ({
    comboId: DEFAULT_APP_SETTINGS.defaultComboId,
    connectionId: DEFAULT_APP_SETTINGS.defaultPlannerConnectionId,
    modelId: DEFAULT_APP_SETTINGS.defaultPlannerModelId,
    reasoningEffort: DEFAULT_APP_SETTINGS.defaultPlannerEffort,
    dualModelEnabled: DEFAULT_APP_SETTINGS.defaultDualModelEnabled,
    plannerConnectionId: DEFAULT_APP_SETTINGS.defaultPlannerConnectionId,
    plannerModelId: DEFAULT_APP_SETTINGS.defaultPlannerModelId,
    plannerReasoningEffort: DEFAULT_APP_SETTINGS.defaultPlannerEffort,
    executorConnectionId: DEFAULT_APP_SETTINGS.defaultExecutorConnectionId,
    executorModelId: DEFAULT_APP_SETTINGS.defaultExecutorModelId,
    executorReasoningEffort: DEFAULT_APP_SETTINGS.defaultExecutorEffort,
  }));
  const [draftPermissionMode, setDraftPermissionMode] = useState<PermissionMode>(DEFAULT_APP_SETTINGS.defaultPermissionMode);
  const [draftWorkflowMode, setDraftWorkflowMode] = useState<WorkflowMode>("default");

  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsTab, setSettingsTab] = useState<SettingsTab>("general");
  const [editingProject, setEditingProject] = useState<ProjectSummary | null>(null);
  const [diffDetail, setDiffDetail] = useState<CheckpointDetail | null>(null);

  const [workbenchOpen, setWorkbenchOpen] = useState(false);
  const [progressOpen, setProgressOpen] = useState(false);
  const [workbenchTab, setWorkbenchTab] = useState<WorkbenchTab>("diff");
  const [workbenchWidth, setWorkbenchWidth] = useState(440);
  const workbenchOpenRef = useRef(false);
  workbenchOpenRef.current = workbenchOpen;
  const userClosedProgressForRunRef = useRef(false);
  const activeSessionRef = useRef(activeSession);
  activeSessionRef.current = activeSession;
  const heldArtifactBySessionRef = useRef<Map<string, WorkbenchArtifact>>(new Map());
  const sessionLoadSeqRef = useRef(0);

  const showWorkbenchTab = useCallback((tab: WorkbenchTab) => {
    setProgressOpen(false);
    setWorkbenchTab(tab);
    setWorkbenchOpen(true);
  }, []);
  const { browserRequest, openInBrowser, trackBrowserUrl } = useBrowserPanel(
    useCallback(() => showWorkbenchTab("browser"), [showWorkbenchTab]),
  );

  useEffect(() => {
    if (workbenchOpen) setProgressOpen(false);
  }, [workbenchOpen]);
  const [sidebarDragWidth, setSidebarDragWidth] = useState<number | null>(null);
  const effectiveSidebarWidth = sidebarDragWidth ?? (settings.sidebarWidth || DEFAULT_APP_SETTINGS.sidebarWidth);
  const [selectedArtifactId, setSelectedArtifactId] = useState<string | null>(null);

  const [workspaceMenuOpen, setWorkspaceMenuOpen] = useState(false);
  const [sandboxInfo, setSandboxInfo] = useState<SandboxStatusDetail | null>(null);
  const [sandboxBusy, setSandboxBusy] = useState(false);
  const [sandboxError, setSandboxError] = useState<string | null>(null);

  const [ready, setReady] = useState(false);

  const workspaceMenuRef = useRef<HTMLDivElement>(null);
  const draftTimerRef = useRef<number | null>(null);
  const latestDraftRef = useRef<{ sessionId: string | null; text: string }>({
    sessionId: null,
    text: "",
  });

  // 初次加载
  useEffect(() => {
    let alive = true;
    void (async () => {
      const data = await callRpc("bootstrap.load", {});
      if (!alive) return;
      setSettings(data.settings);
      setDraftPermissionMode(data.settings.defaultPermissionMode);
      setConnections(data.connections);
      setModelStatuses(data.modelStatuses);
      setModelCombos(data.modelCombos ?? []);
      setAutomations(data.automations ?? []);
      setAutomationRuns(data.automationRuns ?? []);
      setBackgroundJobs(data.backgroundJobs ?? []);
      setProjects(data.projects);
      setSessions(data.sessions);
      setActiveSession(data.activeSession);
      if (data.activeSession) {
        const initDraft = data.activeSession.summary.draftText ?? "";
        setDraftText(initDraft);
        latestDraftRef.current = { sessionId: data.activeSession.summary.id, text: initDraft };
        setDraftSelection(toDraftSelection(data.activeSession.summary));
      } else {
        const initGlobal = data.settings.newSessionDraft ?? "";
        setDraftText(initGlobal);
        latestDraftRef.current = { sessionId: null, text: initGlobal };
        const c = data.connections.find((x) => x.enabled) ?? data.connections[0];
        const m = c ? c.models.find((x) => x.id === c.defaultModelId) ?? c.models[0] : undefined;
        const combos = data.modelCombos ?? [];
        const defaultCombo =
          data.settings.defaultDualModelEnabled && data.settings.defaultComboId
            ? combos.find((x) => x.id === data.settings.defaultComboId) ?? combos[0]
            : data.settings.defaultDualModelEnabled
              ? combos[0]
              : undefined;
        setDraftSelection({
          ...(defaultCombo
            ? comboDraftSelection(defaultCombo)
            : {
                comboId: null,
                connectionId: c?.id ?? DEFAULT_APP_SETTINGS.defaultPlannerConnectionId,
                modelId: m?.id ?? DEFAULT_APP_SETTINGS.defaultPlannerModelId,
                reasoningEffort: m ? nearestSupportedEffort(m.supportedEfforts, "high") : "high",
                dualModelEnabled: data.settings.defaultDualModelEnabled,
                plannerConnectionId: data.settings.defaultPlannerConnectionId,
                plannerModelId: data.settings.defaultPlannerModelId,
                plannerReasoningEffort: data.settings.defaultPlannerEffort,
                executorConnectionId: data.settings.defaultExecutorConnectionId,
                executorModelId: data.settings.defaultExecutorModelId,
                executorReasoningEffort: data.settings.defaultExecutorEffort,
              }),
        });
      }
      setReady(true);
    })();
    return () => {
      alive = false;
    };
  }, []);

  // 全局单一流订阅：状态归约在 session-stream-reducer，此处只做界面副作用
  useEffect(() => {
    const unsub = subscribeSessionStream("*", (event) => {
      setSessions((prev) => reduceSessionListOnEvent(prev, event));
      setActiveSession((prev) => reduceActiveSessionOnEvent(prev, event));
      const maybeAutoOpenProgress = () => {
        if (window.innerWidth >= 960 && !userClosedProgressForRunRef.current && !workbenchOpenRef.current) {
          setProgressOpen(true);
        }
      };
      const revealArtifact = (artifact: WorkbenchArtifact) => {
        setSelectedArtifactId(artifact.id);
        const tab = autoOpenWorkbenchTab(artifact);
        if (tab) showWorkbenchTab(tab);
      };
      switch (event.type) {
        case "automation.updated":
          setAutomations(event.automations);
          setAutomationRuns(event.automationRuns);
          return;
        case "job.updated":
          setBackgroundJobs((prev) => upsertBackgroundJob(prev, event.job));
          return;
        case "session.upserted":
          if (latestDraftRef.current.sessionId === event.sessionId) {
            setDraftSelection(toDraftSelection(event.session));
          }
          return;
        case "artifact.upserted": {
          const current = activeSessionRef.current;
          if (current?.summary.id !== event.sessionId) return;
          if (isArtifactHeld(event.artifact, streamingAssistantId(current.messages))) {
            heldArtifactBySessionRef.current.set(event.sessionId, event.artifact);
          } else {
            revealArtifact(event.artifact);
          }
          return;
        }
        case "run.completed":
        case "run.stopped":
        case "run.error": {
          const held = heldArtifactBySessionRef.current.get(event.sessionId);
          if (!held) return;
          heldArtifactBySessionRef.current.delete(event.sessionId);
          if (activeSessionRef.current?.summary.id === event.sessionId) revealArtifact(held);
          return;
        }
        case "goal.updated":
          if (event.workflowMode === "plan" || event.workflowMode === "goal") maybeAutoOpenProgress();
          return;
        case "steps.updated":
          if (event.steps.length > 0) maybeAutoOpenProgress();
          return;
        case "run.started":
          userClosedProgressForRunRef.current = false;
          return;
        default:
          return;
      }
    });
    return unsub;
  }, [showWorkbenchTab]);

  const activeSessionId = activeSession?.summary.id ?? null;

  const effectivePermissionMode = activeSession?.summary.permissionMode ?? draftPermissionMode;
  const effectiveWorkflowMode = activeSession?.summary.workflowMode ?? draftWorkflowMode;
  const effectiveGoalState = activeSession?.summary.goalState ?? null;
  const effectiveWorkspaceDir = activeSession?.summary.effectiveWorkspaceDir ?? null;
  const inSandbox = Boolean(activeSession?.summary.sandboxPath);
  const workbenchBadgeCount =
    (activeSession?.artifacts.length ?? 0) + (activeSession?.checkpoints.length ?? 0);

  const flushDraftImmediate = useCallback(() => {
    if (draftTimerRef.current !== null) {
      window.clearTimeout(draftTimerRef.current);
      draftTimerRef.current = null;
    }
    const { sessionId, text } = latestDraftRef.current;
    void callRpc("sessions.saveDraft", { sessionId, draftText: text });
  }, []);

  const handleDraftChange = useCallback(
    (nextText: string) => {
      setDraftText(nextText);
      const targetSessionId = activeSessionId;
      latestDraftRef.current = { sessionId: targetSessionId, text: nextText };

      if (targetSessionId) {
        setSessions((prev) =>
          prev.map((s) => (s.id === targetSessionId ? { ...s, draftText: nextText } : s)),
        );
      } else {
        setSettings((prev) => ({ ...prev, newSessionDraft: nextText }));
      }

      if (draftTimerRef.current !== null) {
        window.clearTimeout(draftTimerRef.current);
      }
      draftTimerRef.current = window.setTimeout(() => {
        draftTimerRef.current = null;
        void callRpc("sessions.saveDraft", { sessionId: targetSessionId, draftText: nextText });
      }, 240);
    },
    [activeSessionId],
  );

  const handleNewSession = useCallback(
    async (projectId: string | null = null) => {
      flushDraftImmediate();
      const seq = ++sessionLoadSeqRef.current;
      setMainSurface("chat");
      setQuotedText(null);
      setDraftAttachments([]);
      setWorkspaceMenuOpen(false);
      setSandboxInfo(null);
      setSandboxError(null);
      setDiffDetail(null);
      setSelectedArtifactId(null);
      setDraftWorkflowMode("default");
      const created = await callRpc("sessions.create", {
        ...draftSelection,
        projectId,
        permissionMode: settings.defaultPermissionMode,
      });
      setSessions((prev) => [created.summary, ...prev]);
      if (seq !== sessionLoadSeqRef.current) return;
      setActiveSession(created);
      setDraftText("");
      latestDraftRef.current = { sessionId: created.summary.id, text: "" };
    },
    [draftSelection, flushDraftImmediate, settings.defaultPermissionMode],
  );

  useVatraDomAndGlobalShortcuts({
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
  });

  const handleSelectSession = async (sessionId: string) => {
    setMainSurface("chat");
    if (sessionId === activeSessionId) return;
    flushDraftImmediate();
    setQuotedText(null);
    setDraftAttachments([]);
    setWorkspaceMenuOpen(false);
    setSandboxInfo(null);
    setSandboxError(null);
    setDiffDetail(null);
    setSelectedArtifactId(null);
    setGitStatus(null);
    setGitSelectedPath(null);
    setGitDiffText("");
    const seq = ++sessionLoadSeqRef.current;
    const detail = await callRpc("sessions.get", { sessionId });
    if (seq !== sessionLoadSeqRef.current) return;
    setActiveSession(detail);
    const loadedDraft = detail.summary.draftText ?? "";
    setDraftText(loadedDraft);
    latestDraftRef.current = { sessionId: detail.summary.id, text: loadedDraft };
    setDraftSelection(toDraftSelection(detail.summary));
  };

  const handleRenameSession = async (sessionId: string, title: string) => {
    const updated = await callRpc("sessions.rename", { sessionId, title });
    setSessions((prev) => replaceSessionSummary(prev, updated));
    setActiveSession((prev) => withSessionSummary(prev, updated));
  };

  const handleDeleteSession = async (sessionId: string) => {
    await callRpc("sessions.delete", { sessionId });
    heldArtifactBySessionRef.current.delete(sessionId);
    const remaining = sessions.filter((s) => s.id !== sessionId);
    setSessions(remaining);
    if (activeSessionId === sessionId) {
      const seq = ++sessionLoadSeqRef.current;
      setQuotedText(null);
      setWorkspaceMenuOpen(false);
      setSandboxInfo(null);
      if (remaining[0]) {
        const nextDetail = await callRpc("sessions.get", { sessionId: remaining[0].id });
        if (seq !== sessionLoadSeqRef.current) return;
        setActiveSession(nextDetail);
        const nextDraft = nextDetail.summary.draftText ?? "";
        setDraftText(nextDraft);
        latestDraftRef.current = { sessionId: nextDetail.summary.id, text: nextDraft };
        setDraftSelection(toDraftSelection(nextDetail.summary));
      } else {
        setActiveSession(null);
        setDraftText(settings.newSessionDraft ?? "");
        latestDraftRef.current = { sessionId: null, text: settings.newSessionDraft ?? "" };
      }
    }
  };

  const {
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
    updateInfo,
    updateChecking,
    updateModalOpen,
    setUpdateModalOpen,
  } = useVatraWorkspaceAndSettings({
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
  });
  const {
    handleRespondApproval,
    handlePreviewCheckpoint,
    handleChangeWorkflowMode,
    handleRespondQuestion,
    handleSaveArtifact,
    handleDeleteArtifact,
    handleApprovePlan,
    handleNormalizeOcr,
    handleApplyOcrRepair,
    handleOpenArtifact,
    handleSaveCodeToWorkbench,
    handleResolveImagePreview,
    handleCompactSession,
    compactStatus,
    dismissCompactStatus,
    handleExportSessionMarkdown,
    handleExportSessionPdf,
    handleSearchSessions,
    handleFileAction,
    handleRestoreCheckpoint,
    handleRefreshStatus,
    handleSaveConnection,
    handleDeleteConnection,
    handleSaveCombo,
    handleDeleteCombo,
    handleSaveAutomation,
    handleDeleteAutomation,
    handleRunAutomationNow,
    handleMarkAutomationRead,
    handleDeleteAutomationRun,
    handleRefreshJobs,
    handleKillJob,
    refreshExtensions,
    handleSaveCustomCommand,
    handleDeleteCustomCommand,
    handleVoiceTranscribe,
    handleRefreshGitStatus,
    handleSelectGitFileDiff,
    handleCommitGitChanges,
    handleToggleSkill,
    handleReadRule,
    handleSaveRuleOrSkill,
    handleSaveMcp,
    handleDeleteMcp,
    handleProbeMcp,
    handleSearchQuestionBank,
    handleRecordTelemetry,
    handleQueryTelemetrySummary,
    handleMessageFeedback,
  } = useVatraDomainActions({
    ready,
    mainSurface,
    settings,
    setSettings,
    setConnections,
    setModelStatuses,
    setModelCombos,
    setAutomations,
    setAutomationRuns,
    setBackgroundJobs,
    setSkills,
    setCustomCommands,
    setMcpServers,
    setSkillsLoading,
    setGitStatus,
    setGitSelectedPath,
    setGitDiffText,
    setSessions,
    activeSession,
    setActiveSession,
    activeSessionId,
    effectiveWorkspaceDir,
    draftSelection,
    setDraftSelection,
    setDraftWorkflowMode,
    setDiffDetail,
    workbenchOpen,
    workbenchTab,
    setWorkbenchOpen,
    setWorkbenchTab,
    selectedArtifactId,
    setSelectedArtifactId,
    setMainSurface,
    onSelectSession: handleSelectSession,
    openInBrowser,
  });

  const {
    handleSearchWorkspaceFiles,
    handleAddAttachments,
    handleRemoveAttachment,
    handleSend,
    handleEnqueue,
    handleSteer,
    handleBlindVerify,
    handleRemoveQueued,
    handleClearQueue,
    handleStop,
    handleRegenerate,
    handleEditAndResend,
    handleSwitchBranch,
    handleResumeInterrupted,
  } = useVatraChatActions({
    activeSession,
    activeSessionId,
    setActiveSession,
    setSessions,
    setSettings,
    setAttachmentBusy,
    setDraftAttachments,
    draftText,
    draftSelection,
    draftPermissionMode,
    draftWorkflowMode,
    setDraftWorkflowMode,
    draftTimerRef,
    latestDraftRef,
    handleDraftChange,
    onCompactSession: handleCompactSession,
  });

  const currentConnection =
    connections.find((c) => c.id === draftSelection.connectionId) ?? connections[0];
  const currentModel =
    currentConnection?.models.find((m) => m.id === draftSelection.modelId) ?? currentConnection?.models[0];

  const branchView = useMemo(
    () =>
      resolveBranchView(
        activeSession?.allMessages ?? [],
        activeSession?.summary.activeLeafId,
      ),
    [activeSession?.allMessages, activeSession?.summary.activeLeafId],
  );
  const latestTaskSteps = useMemo(
    () => [...branchView.visibleMessages].reverse().find((m) => (m.taskSteps?.length ?? 0) > 0)?.taskSteps ?? [],
    [branchView.visibleMessages],
  );

  const visibleArtifacts = useMemo(() => {
    const streamingId = streamingAssistantId(branchView.visibleMessages);
    return (activeSession?.artifacts ?? []).filter((a) => a.id === selectedArtifactId || !isArtifactHeld(a, streamingId));
  }, [branchView.visibleMessages, activeSession?.artifacts, selectedArtifactId]);

  if (!ready) {
    return <div className="v-app" />;
  }

  return (
    <div className="v-app">
      {!settings.sidebarCollapsed ? (
        <Sidebar
          width={effectiveSidebarWidth}
          userAvatarDataUrl={settings.userAvatarDataUrl}
          sessions={sessions}
          projects={projects}
          sortMode={settings.sidebarSortMode}
          activeSessionId={activeSessionId}
          mainSurface={mainSurface}
          enabledAutomationsCount={automations.filter((a) => a.enabled).length}
          unreadAutomationCount={automationRuns.filter((r) => r.unread).length}
          onChangeMainSurface={setMainSurface}
          onToggleCollapse={() => void handleToggleSidebar()}
          onChangeSortMode={(mode) => void handleChangeSortMode(mode)}
          onNewSession={(pid) => void handleNewSession(pid ?? null)}
          onSelectSession={(id) => void handleSelectSession(id)}
          onRenameSession={handleRenameSession}
          onDeleteSession={handleDeleteSession}
          onOrganizeSessions={handleOrganizeSessions}
          onCreateProject={handleCreateProject}
          onUpdateProject={handleUpdateProject}
          onDeleteProject={handleDeleteProject}
          onReorderProjects={handleReorderProjects}
          onOpenProjectSettings={(proj) => setEditingProject(proj)}
          onPickDirectory={pickProjectDirectory}
          onOpenSearch={() => setCommandPaletteOpen(true)}
          onOpenSettings={() => openSettingsAt("general")}
          onExportSessionMarkdown={handleExportSessionMarkdown}
          onExportSessionPdf={handleExportSessionPdf}
          onRevealDirectory={(dirPath) => handleFileAction(dirPath, "reveal")}
        />
      ) : null}

      <div
        className="v-stage-wrap"
        data-sidebar-collapsed={settings.sidebarCollapsed ? "true" : "false"}
        data-resizing={sidebarDragWidth !== null ? "true" : "false"}
      >
        {!settings.sidebarCollapsed ? (
          <div
            role="separator"
            aria-orientation="vertical"
            aria-label="拖拽调整左侧栏宽度（双击恢复默认）"
            aria-valuemin={SIDEBAR_WIDTH_RANGE.min}
            aria-valuemax={SIDEBAR_WIDTH_RANGE.max}
            aria-valuenow={effectiveSidebarWidth}
            tabIndex={0}
            className="v-sidebar-resizer v-no-drag"
            data-dragging={sidebarDragWidth !== null ? "true" : "false"}
            title="左右拖拽调整侧栏宽度，双击恢复默认"
            onMouseDown={handleStartSidebarResize}
            onDoubleClick={handleResetSidebarWidth}
            onKeyDown={(e) => {
              if (e.key === "ArrowLeft") {
                e.preventDefault();
                void handleUpdateSettings({ sidebarWidth: Math.max(SIDEBAR_WIDTH_RANGE.min, effectiveSidebarWidth - 12) });
              } else if (e.key === "ArrowRight") {
                e.preventDefault();
                void handleUpdateSettings({ sidebarWidth: Math.min(SIDEBAR_WIDTH_RANGE.max, effectiveSidebarWidth + 12) });
              } else if (e.key === "Enter") {
                e.preventDefault();
                handleResetSidebarWidth();
              }
            }}
          />
        ) : null}
        <div className="v-stage-sheet">
          <main
            className="v-main"
            data-has-goal={mainSurface === "chat" && effectiveGoalState ? "true" : "false"}
          >
        <TopbarWorkspaceControl
          mainSurface={mainSurface}
          sidebarCollapsed={settings.sidebarCollapsed}
          hasVisibleMessages={branchView.visibleMessages.length > 0}
          activeSession={activeSession}
          effectiveWorkspaceDir={effectiveWorkspaceDir}
          effectiveGoalState={effectiveGoalState}
          inSandbox={inSandbox}
          workspaceMenuOpen={workspaceMenuOpen}
          workspaceMenuRef={workspaceMenuRef}
          sandboxInfo={sandboxInfo}
          sandboxBusy={sandboxBusy}
          sandboxError={sandboxError}
          updateInfo={updateInfo}
          progressOpen={progressOpen}
          workbenchOpen={workbenchOpen}
          workbenchTab={workbenchTab}
          workbenchBadgeCount={workbenchBadgeCount}
          taskSteps={latestTaskSteps}
          onToggleSidebar={handleToggleSidebar}
          onNewSession={handleNewSession}
          onOpenWorkspaceMenu={handleOpenWorkspaceMenu}
          onQuickBindDirectory={handleQuickBindDirectory}
          onClearSessionDirectory={handleClearSessionDirectory}
          onEnableSandbox={handleEnableSandbox}
          onResolveSandbox={handleResolveSandbox}
          onOpenUpdateModal={() => {
            setUpdateModalOpen(true);
          }}
          onOpenProgress={() => {
            if (progressOpen) {
              if (activeSession?.summary.isRunning) userClosedProgressForRunRef.current = true;
              setProgressOpen(false);
            } else {
              setWorkbenchOpen(false);
              setProgressOpen(true);
            }
          }}
          onToggleWorkbench={() => {
            setProgressOpen(false);
            setWorkbenchOpen((o) => !o);
          }}
        />

        {mainSurface === "chat" && effectiveGoalState ? (
          <GoalBanner
            goalState={effectiveGoalState}
            onDismiss={() => handleChangeWorkflowMode("default", true)}
          />
        ) : null}

        {mainSurface === "automations" ? (
          <AutomationsView
            automations={automations}
            automationRuns={automationRuns}
            projects={projects}
            onSaveAutomation={handleSaveAutomation}
            onDeleteAutomation={handleDeleteAutomation}
            onRunNow={handleRunAutomationNow}
            onMarkRunRead={handleMarkAutomationRead}
            onDeleteRun={handleDeleteAutomationRun}
            onOpenSession={async (sid) => {
              await handleSelectSession(sid);
              setMainSurface("chat");
            }}
            onBackToChat={() => setMainSurface("chat")}
          />
        ) : mainSurface === "extensions" ? (
          <ExtensionsView
            skills={skills}
            mcpServers={mcpServers}
            questionBankDirs={settings.questionBankDirs}
            loading={skillsLoading}
            workspaceDir={effectiveWorkspaceDir}
            onRefresh={() => refreshExtensions(effectiveWorkspaceDir)}
            onToggleSkill={handleToggleSkill}
            onReadRule={handleReadRule}
            onSaveRuleOrSkill={handleSaveRuleOrSkill}
            onSaveMcp={handleSaveMcp}
            onDeleteMcp={handleDeleteMcp}
            onProbeMcp={handleProbeMcp}
            onUpdateQuestionBankDirs={(dirs) => void handleUpdateSettings({ questionBankDirs: dirs })}
            onPickDirectory={pickProjectDirectory}
            onBindDirectoryQuick={handleQuickBindDirectory}
            onSearchQuestionBank={handleSearchQuestionBank}
            customCommands={customCommands}
            onSaveCustomCommand={handleSaveCustomCommand}
            onDeleteCustomCommand={handleDeleteCustomCommand}
            onBackToChat={() => setMainSurface("chat")}
          />
        ) : (
          <>
            <MessageList
              messages={branchView.visibleMessages}
              branchByMessageId={branchView.branchByMessageId}
              checkpoints={activeSession?.checkpoints ?? []}
              artifacts={activeSession?.artifacts ?? []}
              workspaceDir={effectiveWorkspaceDir}
              userAvatarDataUrl={settings.userAvatarDataUrl}
              contextSummary={activeSession?.contextSummary}
              pendingApproval={activeSession?.pendingApproval ?? null}
              pendingQuestion={activeSession?.pendingQuestion ?? null}
              modelLabel={currentModel?.label ?? currentModel?.id}
              isRunning={Boolean(activeSession?.summary.isRunning)}
              onRegenerate={handleRegenerate}
              onBlindVerify={handleBlindVerify}
              onEditAndResend={handleEditAndResend}
              onSwitchBranch={handleSwitchBranch}
              onResumeInterrupted={handleResumeInterrupted}
              onRespondApproval={handleRespondApproval}
              onRespondQuestion={handleRespondQuestion}
              onOpenArtifact={handleOpenArtifact}
              onApprovePlan={handleApprovePlan}
              onSaveCodeToWorkbench={handleSaveCodeToWorkbench}
              onFileAction={handleFileAction}
              onResolveImagePreview={handleResolveImagePreview}
              onPreviewCheckpoint={handlePreviewCheckpoint}
              onSelectSession={(sid) => void handleSelectSession(sid)}
              onRestoreCheckpoint={handleRestoreCheckpoint}
              onOpenWorkbenchDiff={() => showWorkbenchTab("diff")}
              onMessageFeedback={handleMessageFeedback}
              onRecordTelemetry={handleRecordTelemetry}
              onExportSessionPdf={activeSession ? () => handleExportSessionPdf(activeSession.summary.id) : undefined}
              onQuoteSelection={(text) => { setQuotedText(text); setComposerFocusKey((k) => k + 1); }}
              onFillStarterPrompt={(promptText) => { handleDraftChange(promptText); setComposerFocusKey((k) => k + 1); }}
            />

            <Composer
              connections={connections}
              modelCombos={modelCombos}
              modelStatuses={modelStatuses}
              modelConfig={draftSelection}
              permissionMode={effectivePermissionMode}
              workflowMode={effectiveWorkflowMode}
              hasWorkspace={Boolean(effectiveWorkspaceDir)}
              draftText={draftText}
              quotedText={quotedText}
              attachments={draftAttachments}
              attachmentBusy={attachmentBusy}
              queuedMessages={activeSession?.queuedMessages ?? []}
              branchMessages={branchView.visibleMessages}
              contextSummary={activeSession?.contextSummary}
              compactedUntilMessageId={activeSession?.compactedUntilMessageId}
              currentModelMeta={currentModel}
              isRunning={Boolean(activeSession?.summary.isRunning)}
              activeJobsCount={backgroundJobs.filter((j) => j.status === "running").length}
              focusRequestKey={composerFocusKey}
              onDraftChange={handleDraftChange}
              onClearQuotedText={() => setQuotedText(null)}
              onAddAttachments={handleAddAttachments}
              onRemoveAttachment={handleRemoveAttachment}
              onUpdateModelConfig={(patch) => void handleUpdateModelConfig(patch)}
              onChangePermissionMode={handleChangePermissionMode}
              onChangeWorkflowMode={(mode) => void handleChangeWorkflowMode(mode)}
              onSearchWorkspaceFiles={handleSearchWorkspaceFiles}
              onBindDirectoryQuick={handleQuickBindDirectory}
              onSend={handleSend}
              onEnqueue={handleEnqueue}
              onSteer={handleSteer}
              onRemoveQueued={handleRemoveQueued}
              onClearQueue={handleClearQueue}
              onStop={handleStop}
              onRefreshStatus={handleRefreshStatus}
              onOpenSettings={(tab) => openSettingsAt(tab ?? "connections")}
              onCompactSession={handleCompactSession}
              compactStatus={compactStatus}
              onDismissCompactStatus={dismissCompactStatus}
              customSlashCommands={customCommands}
              onVoiceTranscribe={handleVoiceTranscribe}
              onOpenCommandPalette={() => setCommandPaletteOpen(true)}
            />
          </>
        )}
      </main>

      {mainSurface === "chat" ? (
        <WorkbenchPanel
          open={workbenchOpen}
          progressOpen={progressOpen}
          width={workbenchWidth}
          activeTab={workbenchTab}
          hasSession={Boolean(activeSession)}
          isRunning={Boolean(activeSession?.summary.isRunning)}
          artifacts={visibleArtifacts}
          selectedArtifactId={selectedArtifactId}
          checkpoints={activeSession?.checkpoints ?? []}
          diffDetail={diffDetail}
          sandboxInfo={sandboxInfo}
          planHandoffs={
            [...branchView.visibleMessages]
              .reverse()
              .find((m) => (m.planHandoffs?.length ?? 0) > 0)?.planHandoffs ?? []
          }
          taskSteps={latestTaskSteps}
          messages={branchView.visibleMessages}
          goalState={effectiveGoalState}
          workspaceDir={effectiveWorkspaceDir}
          backgroundJobs={backgroundJobs}
          currentSessionId={activeSessionId}
          onResizeWidth={setWorkbenchWidth}
          onChangeTab={showWorkbenchTab}
          onSelectArtifact={setSelectedArtifactId}
          onClose={() => setWorkbenchOpen(false)}
          onCloseProgress={() => {
            if (activeSession?.summary.isRunning) userClosedProgressForRunRef.current = true;
            setProgressOpen(false);
          }}
          onSaveArtifact={handleSaveArtifact}
          onDeleteArtifact={handleDeleteArtifact}
          onPreviewCheckpoint={handlePreviewCheckpoint}
          onRestoreCheckpoint={handleRestoreCheckpoint}
          onApprovePlan={handleApprovePlan}
          onRefreshJobs={handleRefreshJobs}
          onKillJob={handleKillJob}
          onFileAction={(filePath, action) => handleFileAction(filePath, action)}
          onNormalizeOcr={handleNormalizeOcr}
          onApplyOcrRepair={handleApplyOcrRepair}
          gitStatus={gitStatus}
          gitDiffText={gitDiffText}
          gitSelectedPath={gitSelectedPath}
          onRefreshGitStatus={handleRefreshGitStatus}
          onSelectGitFileDiff={handleSelectGitFileDiff}
          onCommitGitChanges={handleCommitGitChanges}
          onQuotePlanToComposer={(text) => {
            handleDraftChange(text);
            setComposerFocusKey((k) => k + 1);
          }}
          browserRequest={browserRequest}
          onOpenInBrowser={openInBrowser}
          onBrowserUrlChange={trackBrowserUrl}
          onQuotePage={(text) => {
            setQuotedText(text);
            setComposerFocusKey((k) => k + 1);
          }}
        />
      ) : null}
        </div>
      </div>

      <SettingsModal
        open={settingsOpen}
        initialTab={settingsTab}
        settings={settings}
        connections={connections}
        modelCombos={modelCombos}
        workspaceDir={effectiveWorkspaceDir}
        projectId={activeSession?.summary.projectId ?? null}
        onClose={() => setSettingsOpen(false)}
        onUpdateTheme={handleUpdateTheme}
        onUpdateDefaultPermission={handleUpdateDefaultPermission}
        onUpdateSettings={handleUpdateSettings}
        onSaveCombo={handleSaveCombo}
        onDeleteCombo={handleDeleteCombo}
        onSaveConnection={handleSaveConnection}
        onDeleteConnection={handleDeleteConnection}
        onTestConnection={(params) => callRpc("connections.test", params)}
        onQueryUsage={(range) => callRpc("usage.query", { range })}
        onQueryTelemetry={handleQueryTelemetrySummary}
        onListMemories={(params) => callRpc("memory.list", params)}
        onSaveMemory={(params) => callRpc("memory.save", params)}
        onDeleteMemory={(params) => callRpc("memory.delete", params)}
        updateInfo={updateInfo}
        updateChecking={updateChecking}
        onCheckUpdate={handleCheckUpdate}
      />

      <ProjectSettingsModal
        project={editingProject}
        onClose={() => setEditingProject(null)}
        onPickDirectory={pickProjectDirectory}
        onSave={handleUpdateProject}
      />

      <UpdateModalAndAnimation
        open={updateModalOpen}
        updateInfo={updateInfo}
        checking={updateChecking}
        onClose={() => setUpdateModalOpen(false)}
        onCheckAgain={() => handleCheckUpdate({ openModal: true })}
        onExecuteInstall={handleInstallUpdate}
      />

      <CommandPalette
        open={commandPaletteOpen}
        onClose={() => setCommandPaletteOpen(false)}
        sessions={sessions}
        projects={projects}
        activeSession={activeSession}
        themeMode={settings.themeMode}
        onSearchSessions={handleSearchSessions}
        onSelectSession={handleSelectSession}
        onNewSession={(pid) => handleNewSession(pid ?? null)}
        onExportPdf={handleExportSessionPdf}
        onExportMarkdown={handleExportSessionMarkdown}
        onCompactSession={handleCompactSession}
        onOpenSurface={setMainSurface}
        onOpenWorkbenchTab={(tab) => {
          setMainSurface("chat");
          showWorkbenchTab(tab);
        }}
        onOpenSettings={() => openSettingsAt("general")}
        onUpdateTheme={handleUpdateTheme}
        onCheckUpdate={() => handleCheckUpdate({ openModal: true })}
      />

      <GlobalContextMenuLayer />
      <GlobalTooltipLayer />
    </div>
  );
};
