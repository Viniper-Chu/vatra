import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { resolveBranchView } from "../shared/branch-tree";
import type {
  AppSettings,
  AppUpdateCheckResult,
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
  applyStreamEventToAllMessages,
  resolveDomTheme,
  upsertArtifact,
  upsertBackgroundJob,
  upsertCheckpoint,
  upsertSessionSummary,
} from "./state/session-stream-reducer";
import { useVatraChatActions } from "./state/use-vatra-chat-actions";
import { useVatraDomainActions } from "./state/use-vatra-domain-actions";
import { useVatraWorkspaceAndSettings } from "./state/use-vatra-workspace-and-settings";

export const App: React.FC = () => {
  const [settings, setSettings] = useState<AppSettings>({
    themeMode: "system",
    fontScale: "default",
    sidebarCollapsed: false,
    sidebarWidth: 248,
    sidebarSortMode: "project",
    newSessionDraft: "",
    defaultPermissionMode: "ask",
    defaultDualModelEnabled: false,
    defaultComboId: null,
    defaultPlannerConnectionId: "conn-deepseek",
    defaultPlannerModelId: "deepseek-flash",
    defaultPlannerEffort: "high",
    defaultExecutorConnectionId: "conn-deepseek",
    defaultExecutorModelId: "deepseek-flash",
    defaultExecutorEffort: "low",
    questionBankDirs: [],
    updateRepo: "Viniper-Chu/vatra",
  });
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

  const [draftSelection, setDraftSelection] = useState<DraftModelConfig>({
    comboId: null,
    connectionId: "conn-deepseek",
    modelId: "deepseek-flash",
    reasoningEffort: "high",
    dualModelEnabled: false,
    plannerConnectionId: "conn-deepseek",
    plannerModelId: "deepseek-flash",
    plannerReasoningEffort: "high",
    executorConnectionId: "conn-deepseek",
    executorModelId: "deepseek-flash",
    executorReasoningEffort: "low",
  });
  const [draftPermissionMode, setDraftPermissionMode] = useState<PermissionMode>("ask");
  const [draftWorkflowMode, setDraftWorkflowMode] = useState<WorkflowMode>("default");

  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsTab, setSettingsTab] = useState<SettingsTab>("general");
  const [editingProject, setEditingProject] = useState<ProjectSummary | null>(null);
  const [diffDetail, setDiffDetail] = useState<CheckpointDetail | null>(null);

  const [workbenchOpen, setWorkbenchOpen] = useState(false);
  const [workbenchTab, setWorkbenchTab] = useState<WorkbenchTab>("preview");
  const [workbenchWidth, setWorkbenchWidth] = useState(430);
  const [sidebarDragWidth, setSidebarDragWidth] = useState<number | null>(null);
  const effectiveSidebarWidth = sidebarDragWidth ?? (settings.sidebarWidth || 248);
  const [selectedArtifactId, setSelectedArtifactId] = useState<string | null>(null);

  const [workspaceMenuOpen, setWorkspaceMenuOpen] = useState(false);
  const [sandboxInfo, setSandboxInfo] = useState<SandboxStatusDetail | null>(null);
  const [sandboxBusy, setSandboxBusy] = useState(false);
  const [sandboxError, setSandboxError] = useState<string | null>(null);

  const [ready, setReady] = useState(false);
  const [updateInfo, setUpdateInfo] = useState<AppUpdateCheckResult | null>(null);
  const [updateChecking, setUpdateChecking] = useState(false);
  const [updateModalOpen, setUpdateModalOpen] = useState(false);
  const [updateRehearsal, setUpdateRehearsal] = useState(false);
  const initialUpdateCheckedRef = useRef(false);

  const workspaceMenuRef = useRef<HTMLDivElement>(null);
  const draftTimerRef = useRef<number | null>(null);
  const latestDraftRef = useRef<{ sessionId: string | null; text: string }>({
    sessionId: null,
    text: "",
  });

  // 同步 HTML 主题属性与阅读字号档位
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
    document.documentElement.setAttribute("data-font-scale", settings.fontScale ?? "default");
  }, [settings.fontScale]);

  useEffect(() => {
    if (!workspaceMenuOpen) return;
    const close = (e: MouseEvent) => {
      if (workspaceMenuRef.current && !workspaceMenuRef.current.contains(e.target as Node)) {
        setWorkspaceMenuOpen(false);
      }
    };
    window.addEventListener("mousedown", close);
    return () => window.removeEventListener("mousedown", close);
  }, [workspaceMenuOpen]);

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
        setDraftSelection({
          comboId: data.activeSession.summary.comboId ?? null,
          connectionId: data.activeSession.summary.connectionId,
          modelId: data.activeSession.summary.modelId,
          reasoningEffort: data.activeSession.summary.reasoningEffort,
          dualModelEnabled: data.activeSession.summary.dualModelEnabled,
          plannerConnectionId: data.activeSession.summary.plannerConnectionId,
          plannerModelId: data.activeSession.summary.plannerModelId,
          plannerReasoningEffort: data.activeSession.summary.plannerReasoningEffort,
          executorConnectionId: data.activeSession.summary.executorConnectionId,
          executorModelId: data.activeSession.summary.executorModelId,
          executorReasoningEffort: data.activeSession.summary.executorReasoningEffort,
        });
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
          comboId: defaultCombo?.id ?? null,
          connectionId: defaultCombo ? defaultCombo.plannerConnectionId : c?.id ?? "conn-deepseek",
          modelId: defaultCombo ? defaultCombo.plannerModelId : m?.id ?? "deepseek-flash",
          reasoningEffort: defaultCombo
            ? defaultCombo.plannerEffort
            : m
              ? (m.supportedEfforts.includes("high") ? "high" : m.supportedEfforts.includes("low") ? "low" : m.supportedEfforts[0])
              : "high",
          dualModelEnabled: Boolean(defaultCombo) || data.settings.defaultDualModelEnabled,
          plannerConnectionId: defaultCombo?.plannerConnectionId ?? data.settings.defaultPlannerConnectionId,
          plannerModelId: defaultCombo?.plannerModelId ?? data.settings.defaultPlannerModelId,
          plannerReasoningEffort: defaultCombo?.plannerEffort ?? data.settings.defaultPlannerEffort,
          executorConnectionId: defaultCombo?.executorConnectionId ?? data.settings.defaultExecutorConnectionId,
          executorModelId: defaultCombo?.executorModelId ?? data.settings.defaultExecutorModelId,
          executorReasoningEffort: defaultCombo?.executorEffort ?? data.settings.defaultExecutorEffort,
        });
      }
      setReady(true);
    })();
    return () => {
      alive = false;
    };
  }, []);

  // 全局单一流订阅
  useEffect(() => {
    const unsub = subscribeSessionStream("*", (event) => {
      if (event.type === "automation.updated") {
        setAutomations(event.automations);
        setAutomationRuns(event.automationRuns);
        setSessions(event.sessions);
        return;
      }

      if (event.type === "job.updated") {
        setBackgroundJobs((prev) => upsertBackgroundJob(prev, event.job));
        return;
      }

      if (event.type === "session.renamed") {
        setSessions((prev) =>
          prev.map((s) => (s.id === event.sessionId ? { ...s, title: event.title } : s)),
        );
        setActiveSession((prev) =>
          prev && prev.summary.id === event.sessionId
            ? { ...prev, summary: { ...prev.summary, title: event.title } }
            : prev,
        );
        return;
      }

      if (event.type === "session.upserted") {
        const s = event.session;
        setSessions((prev) => upsertSessionSummary(prev, s));
        setActiveSession((prev) =>
          prev && prev.summary.id === event.sessionId ? { ...prev, summary: s } : prev,
        );
        if (latestDraftRef.current.sessionId === event.sessionId) {
          setDraftSelection({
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
          });
        }
        return;
      }

      if (event.type === "queue.updated") {
        setSessions((prev) =>
          prev.map((s) =>
            s.id === event.sessionId ? { ...s, queuedCount: event.queuedMessages.length } : s,
          ),
        );
        setActiveSession((prev) =>
          prev && prev.summary.id === event.sessionId
            ? {
                ...prev,
                summary: { ...prev.summary, queuedCount: event.queuedMessages.length },
                queuedMessages: event.queuedMessages,
              }
            : prev,
        );
        return;
      }

      if (event.type === "tool.approval.requested") {
        setActiveSession((prev) =>
          prev && prev.summary.id === event.sessionId
            ? { ...prev, pendingApproval: event.approval }
            : prev,
        );
        return;
      }

      if (event.type === "tool.approval.resolved") {
        setActiveSession((prev) =>
          prev &&
          prev.summary.id === event.sessionId &&
          prev.pendingApproval?.id === event.approvalId
            ? { ...prev, pendingApproval: null }
            : prev,
        );
        return;
      }

      if (event.type === "checkpoint.created" || event.type === "checkpoint.updated") {
        setActiveSession((prev) =>
          prev && prev.summary.id === event.sessionId
            ? {
                ...prev,
                checkpoints: upsertCheckpoint(prev.checkpoints, event.checkpoint),
              }
            : prev,
        );
        return;
      }

      if (event.type === "question.requested") {
        setActiveSession((prev) =>
          prev && prev.summary.id === event.sessionId
            ? { ...prev, pendingQuestion: event.question }
            : prev,
        );
        return;
      }

      if (event.type === "question.resolved") {
        setActiveSession((prev) => {
          if (!prev || prev.summary.id !== event.sessionId) return prev;
          const nextAll = applyStreamEventToAllMessages(prev.allMessages, event);
          const view = resolveBranchView(nextAll, prev.summary.activeLeafId);
          return {
            ...prev,
            pendingQuestion:
              prev.pendingQuestion?.id === event.record.id ? null : prev.pendingQuestion,
            allMessages: nextAll,
            messages: view.visibleMessages,
          };
        });
        return;
      }

      if (event.type === "artifact.upserted") {
        setActiveSession((prev) => {
          if (!prev || prev.summary.id !== event.sessionId) return prev;
          const nextArts = upsertArtifact(prev.artifacts, event.artifact);
          const nextAll = event.messageId ? applyStreamEventToAllMessages(prev.allMessages, event) : prev.allMessages;
          const view = resolveBranchView(nextAll, prev.summary.activeLeafId);
          return {
            ...prev,
            summary: { ...prev.summary, artifactCount: nextArts.length },
            artifacts: nextArts,
            allMessages: nextAll,
            messages: view.visibleMessages,
          };
        });
        setSelectedArtifactId(event.artifact.id);
        if (event.artifact.kind === "plan" && event.artifact.meta?.approvalStatus === "awaiting_approval") {
          setWorkbenchTab("plan");
          setWorkbenchOpen(true);
        } else if (event.artifact.kind === "math-canvas") {
          setWorkbenchTab("canvas");
          setWorkbenchOpen(true);
        } else if (
          event.artifact.kind === "doc-bundle" ||
          event.artifact.kind === "ocr-repair" ||
          event.artifact.kind === "svg"
        ) {
          setWorkbenchTab("preview");
          setWorkbenchOpen(true);
        }
        return;
      }

      if (event.type === "session.compacted") {
        setSessions((prev) =>
          prev.map((s) =>
            s.id === event.sessionId ? { ...s, hasContextSummary: true } : s,
          ),
        );
        setActiveSession((prev) =>
          prev && prev.summary.id === event.sessionId
            ? {
                ...prev,
                summary: { ...prev.summary, hasContextSummary: true },
                contextSummary: event.contextSummary,
                compactedUntilMessageId: event.compactedUntilMessageId,
              }
            : prev,
        );
        return;
      }

      if (event.type === "goal.updated") {
        setSessions((prev) =>
          prev.map((s) =>
            s.id === event.sessionId
              ? { ...s, goalState: event.goalState, workflowMode: event.workflowMode }
              : s,
          ),
        );
        setActiveSession((prev) =>
          prev && prev.summary.id === event.sessionId
            ? {
                ...prev,
                summary: {
                  ...prev.summary,
                  goalState: event.goalState,
                  workflowMode: event.workflowMode,
                },
              }
            : prev,
        );
        return;
      }

      if (event.type === "run.started") {
        setSessions((prev) =>
          prev.map((s) =>
            s.id === event.sessionId
              ? {
                  ...s,
                  isRunning: true,
                  activeLeafId: event.activeLeafId,
                  draftText: "",
                }
              : s,
          ),
        );
      } else if (
        event.type === "run.completed" ||
        event.type === "run.stopped" ||
        event.type === "run.error"
      ) {
        const isTerminalDone = event.type === "run.completed" || event.type === "run.stopped";
        setSessions((prev) =>
          prev.map((s) =>
            s.id === event.sessionId
              ? {
                  ...s,
                  isRunning: false,
                  updatedAt: event.message.updatedAt,
                  ...(isTerminalDone ? { lastCompletedAt: event.message.updatedAt } : {}),
                  hasInterrupted: event.message.status === "interrupted",
                }
              : s,
          ),
        );
      }

      setActiveSession((prev) => {
        if (!prev || prev.summary.id !== event.sessionId) return prev;
        const nextAll = applyStreamEventToAllMessages(prev.allMessages, event);
        const targetLeafId =
          event.type === "run.started" ? event.activeLeafId : prev.summary.activeLeafId;
        const view = resolveBranchView(nextAll, targetLeafId);
        const nextRunning =
          event.type === "run.started"
            ? true
            : event.type === "run.completed" || event.type === "run.stopped" || event.type === "run.error"
              ? false
              : prev.summary.isRunning;
        const nextInterrupted = view.visibleMessages.some((m) => m.status === "interrupted");
        const isTerminalDone = event.type === "run.completed" || event.type === "run.stopped";
        return {
          ...prev,
          summary: {
            ...prev.summary,
            isRunning: nextRunning,
            activeLeafId: view.effectiveLeafId,
            hasInterrupted: nextInterrupted,
            ...(isTerminalDone ? { lastCompletedAt: event.message.updatedAt } : {}),
          },
          pendingApproval:
            event.type === "run.completed" || event.type === "run.stopped" || event.type === "run.error"
              ? null
              : prev.pendingApproval,
          pendingQuestion:
            event.type === "run.completed" || event.type === "run.stopped" || event.type === "run.error"
              ? null
              : prev.pendingQuestion,
          allMessages: nextAll,
          messages: view.visibleMessages,
        };
      });
    });
    return unsub;
  }, []);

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
      setActiveSession(created);
      setDraftText("");
      latestDraftRef.current = { sessionId: created.summary.id, text: "" };
    },
    [draftSelection, flushDraftImmediate, settings.defaultPermissionMode],
  );

  // 全局快捷键：⌘N 新建对话，⌘K 命令面板与检索，⌘B 切换工作台，⌘, 打开设置，Esc 关闭弹窗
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
  }, [commandPaletteOpen, editingProject, handleNewSession, settingsOpen, workspaceMenuOpen]);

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
    const detail = await callRpc("sessions.get", { sessionId });
    setActiveSession(detail);
    const loadedDraft = detail.summary.draftText ?? "";
    setDraftText(loadedDraft);
    latestDraftRef.current = { sessionId: detail.summary.id, text: loadedDraft };
    setDraftSelection({
      comboId: detail.summary.comboId ?? null,
      connectionId: detail.summary.connectionId,
      modelId: detail.summary.modelId,
      reasoningEffort: detail.summary.reasoningEffort,
      dualModelEnabled: detail.summary.dualModelEnabled,
      plannerConnectionId: detail.summary.plannerConnectionId,
      plannerModelId: detail.summary.plannerModelId,
      plannerReasoningEffort: detail.summary.plannerReasoningEffort,
      executorConnectionId: detail.summary.executorConnectionId,
      executorModelId: detail.summary.executorModelId,
      executorReasoningEffort: detail.summary.executorReasoningEffort,
    });
  };

  const handleRenameSession = async (sessionId: string, title: string) => {
    const updated = await callRpc("sessions.rename", { sessionId, title });
    setSessions((prev) => prev.map((s) => (s.id === sessionId ? updated : s)));
    setActiveSession((prev) =>
      prev && prev.summary.id === sessionId ? { ...prev, summary: updated } : prev,
    );
  };

  const handleDeleteSession = async (sessionId: string) => {
    await callRpc("sessions.delete", { sessionId });
    const remaining = sessions.filter((s) => s.id !== sessionId);
    setSessions(remaining);
    if (activeSessionId === sessionId) {
      setQuotedText(null);
      setWorkspaceMenuOpen(false);
      setSandboxInfo(null);
      if (remaining[0]) {
        const nextDetail = await callRpc("sessions.get", { sessionId: remaining[0].id });
        setActiveSession(nextDetail);
        const nextDraft = nextDetail.summary.draftText ?? "";
        setDraftText(nextDraft);
        latestDraftRef.current = { sessionId: nextDetail.summary.id, text: nextDraft };
        setDraftSelection({
          comboId: nextDetail.summary.comboId ?? null,
          connectionId: nextDetail.summary.connectionId,
          modelId: nextDetail.summary.modelId,
          reasoningEffort: nextDetail.summary.reasoningEffort,
          dualModelEnabled: nextDetail.summary.dualModelEnabled,
          plannerConnectionId: nextDetail.summary.plannerConnectionId,
          plannerModelId: nextDetail.summary.plannerModelId,
          plannerReasoningEffort: nextDetail.summary.plannerReasoningEffort,
          executorConnectionId: nextDetail.summary.executorConnectionId,
          executorModelId: nextDetail.summary.executorModelId,
          executorReasoningEffort: nextDetail.summary.executorReasoningEffort,
        });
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
    setUpdateInfo,
    setUpdateChecking,
    setUpdateModalOpen,
    setUpdateRehearsal,
    initialUpdateCheckedRef,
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

  if (!ready) {
    return <div className="v-app" />;
  }

  return (
    <div className="v-app">
      {!settings.sidebarCollapsed ? (
        <Sidebar
          width={effectiveSidebarWidth}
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
          onOpenSettings={() => openSettingsAt("general")}
          onExportSessionMarkdown={handleExportSessionMarkdown}
          onExportSessionPdf={handleExportSessionPdf}
          onRevealDirectory={async (dirPath) => {
            await handleFileAction(dirPath, "reveal");
          }}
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
            aria-valuemin={204}
            aria-valuemax={380}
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
                void handleUpdateSettings({ sidebarWidth: Math.max(204, effectiveSidebarWidth - 12) });
              } else if (e.key === "ArrowRight") {
                e.preventDefault();
                void handleUpdateSettings({ sidebarWidth: Math.min(380, effectiveSidebarWidth + 12) });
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
          workbenchOpen={workbenchOpen}
          workbenchBadgeCount={workbenchBadgeCount}
          onToggleSidebar={handleToggleSidebar}
          onNewSession={handleNewSession}
          onOpenWorkspaceMenu={handleOpenWorkspaceMenu}
          onQuickBindDirectory={handleQuickBindDirectory}
          onClearSessionDirectory={handleClearSessionDirectory}
          onEnableSandbox={handleEnableSandbox}
          onResolveSandbox={handleResolveSandbox}
          onOpenUpdateModal={() => {
            setUpdateRehearsal(Boolean(updateInfo?.simulated));
            setUpdateModalOpen(true);
          }}
          onToggleWorkbench={() => setWorkbenchOpen((o) => !o)}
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
              onOpenWorkbenchDiff={() => { setWorkbenchTab("diff"); setWorkbenchOpen(true); }}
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
          width={workbenchWidth}
          activeTab={workbenchTab}
          hasSession={Boolean(activeSession)}
          isRunning={Boolean(activeSession?.summary.isRunning)}
          artifacts={activeSession?.artifacts ?? []}
          selectedArtifactId={selectedArtifactId}
          checkpoints={activeSession?.checkpoints ?? []}
          diffDetail={diffDetail}
          sandboxInfo={sandboxInfo}
          planHandoffs={
            [...(activeSession?.messages ?? [])]
              .reverse()
              .find((m) => (m.planHandoffs?.length ?? 0) > 0)?.planHandoffs ?? []
          }
          backgroundJobs={backgroundJobs}
          currentSessionId={activeSessionId}
          onResizeWidth={setWorkbenchWidth}
          onChangeTab={setWorkbenchTab}
          onSelectArtifact={setSelectedArtifactId}
          onClose={() => setWorkbenchOpen(false)}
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
        onPreviewUpdateAnimation={async () => {
          setSettingsOpen(false);
          await handleCheckUpdate({ simulateVersion: "0.0.2", openModal: true });
        }}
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
        rehearsalMode={updateRehearsal}
        onClose={() => setUpdateModalOpen(false)}
        onCheckAgain={() => handleCheckUpdate({ openModal: true })}
        onPreviewAnimation={() => handleCheckUpdate({ simulateVersion: "0.0.2", openModal: true })}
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
          setWorkbenchTab(tab);
          setWorkbenchOpen(true);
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
