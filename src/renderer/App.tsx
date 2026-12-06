import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { resolveBranchView } from "../shared/branch-tree";
import type { ReasoningEffort } from "../shared/model-presets";
import type {
  AppSettings,
  AppUpdateCheckResult,
  AppUpdateInstallResult,
  ApprovalDecision,
  ArtifactKind,
  AutomationItem,
  AutomationRunItem,
  AutomationSaveInput,
  BackgroundJobItem,
  BlindVerificationRecord,
  ChatAttachment,
  ChatMessage,
  ChatStreamEvent,
  CheckpointDetail,
  ConnectionConfig,
  ConnectionSaveInput,
  CustomSlashCommandItem,
  DiscoveredSkillItem,
  GitWorkspaceStatus,
  LocalModelStatus,
  McpServerConfig,
  McpTransport,
  ModelCombo,
  ModelComboSaveInput,
  OcrRepairTargetWriteback,
  PermissionMode,
  PlanHandoffRecord,
  ProjectIconKind,
  ProjectSummary,
  SandboxStatusDetail,
  SessionDetail,
  SessionSearchHit,
  SessionSummary,
  SidebarSortMode,
  SubagentRunRecord,
  ThemeMode,
  ToolCallRecord,
  UserQuestionAnswer,
  WorkbenchArtifact,
  WorkbenchArtifactMeta,
  WorkflowMode,
  WorkspaceCheckpoint,
} from "../shared/protocol";
import { AutomationsView } from "./components/AutomationsView";
import { CommandPalette } from "./components/CommandPalette";
import { Composer, type DraftModelConfig } from "./components/Composer";
import { GlobalContextMenuLayer } from "./components/ContextMenu";
import { ExtensionsView } from "./components/ExtensionsView";
import { GoalBanner } from "./components/GoalBanner";
import { GlobalTooltipLayer } from "./components/HoverTooltip";
import {
  FolderIcon,
  GitBranchSandboxIcon,
  PlusIcon,
  SidebarToggleIcon,
  WorkbenchToggleIcon,
} from "./components/Icons";
import { MessageList } from "./components/MessageList";
import { ProjectSettingsModal } from "./components/ProjectSettingsModal";
import { SettingsModal, type SettingsTab } from "./components/SettingsModal";
import { Sidebar, type MainSurface } from "./components/Sidebar";
import { CodexUpdatePill, UpdateModalAndAnimation } from "./components/UpdateControl";
import { WorkbenchPanel, type WorkbenchTab } from "./components/WorkbenchPanel";
import {
  callRpc,
  pickProjectDirectory,
  setDesktopTheme,
  subscribeSessionStream,
} from "./lib/desktop-api";

function resolveDomTheme(mode: ThemeMode): "light" | "dark" {
  if (mode === "light" || mode === "dark") return mode;
  return window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches
    ? "dark"
    : "light";
}

function upsertMessage(list: ChatMessage[], incoming: ChatMessage): ChatMessage[] {
  const idx = list.findIndex((m) => m.id === incoming.id);
  if (idx >= 0) {
    return list.map((m, i) => (i === idx ? incoming : m));
  }
  return [...list, incoming];
}

function upsertToolCall(list: ToolCallRecord[], incoming: ToolCallRecord): ToolCallRecord[] {
  const idx = list.findIndex((t) => t.id === incoming.id);
  if (idx >= 0) {
    return list.map((t, i) => (i === idx ? incoming : t));
  }
  return [...list, incoming];
}

function upsertCheckpoint(
  list: WorkspaceCheckpoint[],
  incoming: WorkspaceCheckpoint,
): WorkspaceCheckpoint[] {
  const idx = list.findIndex((c) => c.id === incoming.id);
  if (idx >= 0) {
    return list.map((c, i) => (i === idx ? incoming : c));
  }
  return [...list, incoming];
}

function upsertPlanHandoff(
  list: PlanHandoffRecord[],
  incoming: PlanHandoffRecord,
): PlanHandoffRecord[] {
  const idx = list.findIndex((h) => h.index === incoming.index);
  if (idx >= 0) {
    return list.map((h, i) => (i === idx ? incoming : h));
  }
  return [...list, incoming];
}

function upsertArtifact(
  list: WorkbenchArtifact[],
  incoming: WorkbenchArtifact,
): WorkbenchArtifact[] {
  const idx = list.findIndex((a) => a.id === incoming.id);
  if (idx >= 0) {
    return list.map((a, i) => (i === idx ? incoming : a));
  }
  return [incoming, ...list];
}

function upsertBlindVerification(
  list: BlindVerificationRecord[],
  incoming: BlindVerificationRecord,
): BlindVerificationRecord[] {
  const idx = list.findIndex((v) => v.id === incoming.id);
  if (idx >= 0) {
    return list.map((v, i) => (i === idx ? incoming : v));
  }
  return [...list, incoming];
}

function upsertSubagentRun(
  list: SubagentRunRecord[],
  incoming: SubagentRunRecord,
): SubagentRunRecord[] {
  const idx = list.findIndex((s) => s.id === incoming.id);
  if (idx >= 0) {
    return list.map((s, i) => (i === idx ? incoming : s));
  }
  return [...list, incoming];
}

function upsertBackgroundJob(
  list: BackgroundJobItem[],
  incoming: BackgroundJobItem,
): BackgroundJobItem[] {
  const idx = list.findIndex((j) => j.id === incoming.id);
  if (idx >= 0) {
    return list.map((j, i) => (i === idx ? incoming : j));
  }
  return [incoming, ...list];
}

function readFileAsBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const res = typeof reader.result === "string" ? reader.result : "";
      if (!res) {
        reject(new Error(`无法读取附件「${file.name}」。`));
        return;
      }
      resolve(res);
    };
    reader.onerror = () => reject(new Error(`读取附件「${file.name}」失败。`));
    reader.readAsDataURL(file);
  });
}

function folderBaseName(folderPath: string | null | undefined): string {
  if (!folderPath) return "";
  const trimmed = folderPath.replace(/[/\\]+$/u, "");
  const parts = trimmed.split(/[/\\]/u);
  return parts[parts.length - 1] || trimmed;
}

function applyStreamEventToAllMessages(
  allMessages: ChatMessage[],
  event: ChatStreamEvent,
): ChatMessage[] {
  if (event.type === "run.started") {
    let next = allMessages;
    if (event.userMessage) {
      next = upsertMessage(next, event.userMessage);
    }
    return upsertMessage(next, event.assistantMessage);
  }

  return allMessages.map((m) => {
    if (!("messageId" in event) || m.id !== event.messageId) return m;

    if (event.type === "thinking.segment.started") {
      if (m.thinkingSegments.some((s) => s.index === event.segmentIndex)) return m;
      return {
        ...m,
        thinkingSegments: [
          ...m.thinkingSegments,
          {
            index: event.segmentIndex,
            text: "",
            ...(event.phase ? { phase: event.phase } : {}),
            ...(event.modelLabel ? { modelLabel: event.modelLabel } : {}),
            startedAt: event.startedAt,
            durationMs: 0,
            tokens: 0,
          },
        ],
      };
    }

    if (event.type === "plan.started") {
      return {
        ...m,
        planHandoffs: upsertPlanHandoff(m.planHandoffs ?? [], event.handoff),
      };
    }

    if (event.type === "plan.handoff") {
      return {
        ...m,
        ...(event.resetContent ? { content: "" } : {}),
        planHandoffs: upsertPlanHandoff(m.planHandoffs ?? [], event.handoff),
      };
    }

    if (event.type === "plan.completed") {
      return {
        ...m,
        planHandoffs: (m.planHandoffs ?? []).map((h) =>
          h.index === event.handoffIndex
            ? { ...h, status: "completed", completedAt: event.completedAt }
            : h,
        ),
      };
    }

    if (event.type === "thinking.delta") {
      return {
        ...m,
        reasoningRaw: (m.reasoningRaw ?? "") + event.delta,
        thinkingSegments: m.thinkingSegments.map((seg) =>
          seg.index === event.segmentIndex
            ? {
                ...seg,
                text: seg.text + event.delta,
                durationMs: event.elapsedMs,
                tokens: event.estimatedTokens,
              }
            : seg,
        ),
      };
    }

    if (event.type === "thinking.segment.completed") {
      return {
        ...m,
        thinkingSegments: m.thinkingSegments.map((seg) =>
          seg.index === event.segmentIndex
            ? {
                ...seg,
                endedAt: Date.now(),
                durationMs: event.durationMs,
                tokens: event.tokens,
              }
            : seg,
        ),
      };
    }

    if (event.type === "text.delta") {
      return {
        ...m,
        content: m.content + event.delta,
      };
    }

    if (event.type === "tool.started" || event.type === "tool.completed") {
      return {
        ...m,
        toolCalls: upsertToolCall(m.toolCalls ?? [], event.toolCall),
      };
    }

    if (event.type === "question.resolved") {
      const existing = m.questionRecords ?? [];
      const exists = existing.some((r) => r.id === event.record.id);
      return {
        ...m,
        questionRecords: exists
          ? existing.map((r) => (r.id === event.record.id ? event.record : r))
          : [...existing, event.record],
      };
    }

    if (event.type === "artifact.upserted") {
      const existing = m.artifactIds ?? [];
      if (existing.includes(event.artifact.id)) return m;
      return {
        ...m,
        artifactIds: [...existing, event.artifact.id],
      };
    }

    if (event.type === "turn.usage") {
      return { ...m, usage: event.usage };
    }

    if (event.type === "steps.updated") {
      return { ...m, taskSteps: event.steps };
    }

    if (event.type === "blind.updated") {
      return {
        ...m,
        blindVerifications: upsertBlindVerification(
          m.blindVerifications ?? [],
          event.verification,
        ),
      };
    }

    if (event.type === "subagent.updated") {
      return {
        ...m,
        subagentRuns: upsertSubagentRun(
          m.subagentRuns ?? [],
          event.subagent,
        ),
      };
    }

    if (event.type === "run.completed" || event.type === "run.stopped" || event.type === "run.error") {
      return event.message;
    }

    return m;
  });
}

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
    defaultPlannerConnectionId: "conn-local-qwen4",
    defaultPlannerModelId: "qwen4-35b-a3b",
    defaultPlannerEffort: "high",
    defaultExecutorConnectionId: "conn-local-qwen4",
    defaultExecutorModelId: "qwen4-35b-a3b",
    defaultExecutorEffort: "low",
    questionBankDirs: [],
    updateRepo: "Viniper-Chu/vatre",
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
    connectionId: "conn-local-qwen4",
    modelId: "qwen4-35b-a3b",
    reasoningEffort: "low",
    dualModelEnabled: false,
    plannerConnectionId: "conn-local-qwen4",
    plannerModelId: "qwen4-35b-a3b",
    plannerReasoningEffort: "high",
    executorConnectionId: "conn-local-qwen4",
    executorModelId: "qwen4-35b-a3b",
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
        const c = data.connections[0];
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
          connectionId: defaultCombo ? defaultCombo.plannerConnectionId : c?.id ?? "conn-local-qwen4",
          modelId: defaultCombo ? defaultCombo.plannerModelId : m?.id ?? "qwen4-35b-a3b",
          reasoningEffort: defaultCombo
            ? defaultCombo.plannerEffort
            : m
              ? (m.supportedEfforts.includes("low") ? "low" : m.supportedEfforts[0])
              : "low",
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
        setSessions((prev) =>
          prev.map((s) =>
            s.id === event.sessionId
              ? {
                  ...s,
                  isRunning: false,
                  updatedAt: event.message.updatedAt,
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
        return {
          ...prev,
          summary: {
            ...prev.summary,
            isRunning: nextRunning,
            activeLeafId: view.effectiveLeafId,
            hasInterrupted: nextInterrupted,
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

  const handleToggleSidebar = async () => {
    const updated = await callRpc("settings.update", {
      sidebarCollapsed: !settings.sidebarCollapsed,
    });
    setSettings(updated);
  };

  const handleStartSidebarResize = (e: React.MouseEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.preventDefault();
    const startX = e.clientX;
    const startWidth = settings.sidebarWidth || 248;
    let latestWidth = startWidth;
    setSidebarDragWidth(startWidth);
    document.body.setAttribute("data-col-resizing", "true");

    const onMove = (ev: MouseEvent) => {
      const maxAllowed = Math.max(
        204,
        Math.min(380, window.innerWidth - (workbenchOpen ? workbenchWidth + 340 : 420)),
      );
      const next = Math.round(Math.min(maxAllowed, Math.max(204, startWidth + (ev.clientX - startX))));
      latestWidth = next;
      setSidebarDragWidth(next);
    };

    const onUp = () => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
      document.body.removeAttribute("data-col-resizing");
      if (latestWidth !== (settings.sidebarWidth || 248)) {
        setSettings((prev) => ({ ...prev, sidebarWidth: latestWidth }));
      }
      setSidebarDragWidth(null);
      if (latestWidth !== (settings.sidebarWidth || 248)) {
        void handleUpdateSettings({ sidebarWidth: latestWidth });
      }
    };

    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
  };

  const handleResetSidebarWidth = () => {
    if ((settings.sidebarWidth || 248) !== 248) {
      void handleUpdateSettings({ sidebarWidth: 248 });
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
    async (opts?: { simulateVersion?: string; openModal?: boolean }) => {
      setUpdateChecking(true);
      try {
        const res = await callRpc("app.checkUpdate", {
          ...(opts?.simulateVersion ? { simulateVersion: opts.simulateVersion } : {}),
        });
        setUpdateInfo(res);
        setUpdateRehearsal(Boolean(res.simulated));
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
        setActiveSession((prev) => (prev ? { ...prev, summary: updatedActive } : null));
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
        setActiveSession((prev) => (prev ? { ...prev, summary: updatedActive } : null));
      }
    }
  };

  const handleReorderProjects = async (projectIds: string[]) => {
    const next = await callRpc("projects.reorder", { projectIds });
    setProjects(next);
  };

  const handleUpdateModelConfig = async (patch: Partial<DraftModelConfig>) => {
    setDraftSelection((prev) => ({ ...prev, ...patch }));
    if (activeSession) {
      const updated = await callRpc("sessions.updateModel", {
        sessionId: activeSession.summary.id,
        ...patch,
      });
      setSessions((prev) => prev.map((s) => (s.id === updated.id ? updated : s)));
      setActiveSession((prev) => (prev ? { ...prev, summary: updated } : null));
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
    setSessions((prev) => prev.map((s) => (s.id === updated.id ? updated : s)));
    setActiveSession((prev) => (prev ? { ...prev, summary: updated } : null));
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
    setSessions((prev) => prev.map((s) => (s.id === updated.id ? updated : s)));
    setActiveSession((prev) => (prev ? { ...prev, summary: updated } : null));
  }, [activeSession, draftPermissionMode, draftSelection]);

  const handleClearSessionDirectory = async () => {
    if (!activeSession) return;
    const updated = await callRpc("sessions.updateAccess", {
      sessionId: activeSession.summary.id,
      workspaceDir: null,
    });
    setSessions((prev) => prev.map((s) => (s.id === updated.id ? updated : s)));
    setActiveSession((prev) => (prev ? { ...prev, summary: updated } : null));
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
      setSessions((prev) => prev.map((s) => (s.id === res.summary.id ? res.summary : s)));
      setActiveSession((prev) => (prev ? { ...prev, summary: res.summary } : null));
      setSandboxInfo(res.sandbox);
    } catch (err) {
      setSandboxError(err instanceof Error ? err.message : String(err));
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
      setSessions((prev) => prev.map((s) => (s.id === res.summary.id ? res.summary : s)));
      setActiveSession((prev) =>
        prev
          ? {
              ...prev,
              summary: res.summary,
              checkpoints: res.appliedCheckpoint
                ? upsertCheckpoint(prev.checkpoints, res.appliedCheckpoint)
                : prev.checkpoints,
            }
          : null,
      );
      setSandboxInfo(null);
      setWorkspaceMenuOpen(false);
    } catch (err) {
      setSandboxError(err instanceof Error ? err.message : String(err));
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
        setSandboxError(err instanceof Error ? err.message : String(err));
      }
    }
  };

  const handleSearchWorkspaceFiles = useCallback(
    async (query: string) => {
      return callRpc("workspace.searchFiles", {
        sessionId: activeSessionId,
        query,
        limit: 24,
      });
    },
    [activeSessionId],
  );

  const handleAddAttachments = useCallback(async (files: FileList | File[]) => {
    const arr = Array.from(files);
    if (arr.length === 0) return;
    setAttachmentBusy(true);
    try {
      const added: ChatAttachment[] = [];
      for (const file of arr.slice(0, 6)) {
        const base64Data = await readFileAsBase64(file);
        const parsed = await callRpc("attachments.ingest", {
          name: file.name,
          mimeType: file.type || "application/octet-stream",
          base64Data,
        });
        added.push(parsed);
      }
      setDraftAttachments((prev) => [...prev, ...added].slice(0, 8));
    } finally {
      setAttachmentBusy(false);
    }
  }, []);

  const handleRemoveAttachment = useCallback((id: string) => {
    setDraftAttachments((prev) => prev.filter((a) => a.id !== id));
  }, []);

  const handleSend = async (content: string, quoteArg?: string, attachmentsArg?: ChatAttachment[]) => {
    if (draftTimerRef.current !== null) {
      window.clearTimeout(draftTimerRef.current);
      draftTimerRef.current = null;
    }
    let targetId = activeSession?.summary.id;
    let activeWorkflow = activeSession?.summary.workflowMode ?? draftWorkflowMode;
    if (!targetId) {
      await callRpc("sessions.saveDraft", { sessionId: null, draftText: "" });
      setSettings((prev) => ({ ...prev, newSessionDraft: "" }));
      const created = await callRpc("sessions.create", {
        ...draftSelection,
        permissionMode: draftPermissionMode,
      });
      targetId = created.summary.id;
      setSessions((prev) => [created.summary, ...prev]);
      setActiveSession(created);
      activeWorkflow = draftWorkflowMode;
      setDraftWorkflowMode("default");
    }
    latestDraftRef.current = { sessionId: targetId, text: "" };
    await callRpc("chat.send", {
      sessionId: targetId,
      content,
      ...(quoteArg ? { quotedText: quoteArg } : {}),
      ...(activeWorkflow !== "default" ? { workflowMode: activeWorkflow } : {}),
      ...(attachmentsArg && attachmentsArg.length > 0 ? { attachments: attachmentsArg } : {}),
    });
  };

  const handleEnqueue = async (content: string) => {
    if (!activeSession) return;
    latestDraftRef.current = { sessionId: activeSession.summary.id, text: "" };
    await callRpc("chat.enqueue", { sessionId: activeSession.summary.id, content });
  };

  const handleSteer = async (
    content?: string,
    queueItemId?: string,
    quoteArg?: string,
    attachmentsArg?: ChatAttachment[],
  ) => {
    if (!activeSession) return;
    if (!queueItemId) {
      latestDraftRef.current = { sessionId: activeSession.summary.id, text: "" };
    }
    await callRpc("chat.steer", {
      sessionId: activeSession.summary.id,
      ...(content !== undefined ? { content } : {}),
      ...(queueItemId !== undefined ? { queueItemId } : {}),
      ...(quoteArg ? { quotedText: quoteArg } : {}),
      ...(attachmentsArg && attachmentsArg.length > 0 ? { attachments: attachmentsArg } : {}),
    });
  };

  const handleBlindVerify = async (assistantMessageId: string) => {
    if (!activeSession) return;
    await callRpc("chat.blindVerify", {
      sessionId: activeSession.summary.id,
      assistantMessageId,
    });
  };

  const handleRemoveQueued = async (queueItemId: string, restoreToInput: boolean) => {
    if (!activeSession) return;
    const item = activeSession.queuedMessages.find((q) => q.id === queueItemId);
    await callRpc("chat.updateQueue", {
      sessionId: activeSession.summary.id,
      action: "remove",
      queueItemId,
    });
    if (restoreToInput && item) {
      const nextText = draftText.trim() ? `${draftText}\n${item.content}` : item.content;
      handleDraftChange(nextText);
    }
  };

  const handleClearQueue = async () => {
    if (!activeSession) return;
    await callRpc("chat.updateQueue", {
      sessionId: activeSession.summary.id,
      action: "clear",
    });
  };

  const handleStop = async () => {
    if (!activeSession) return;
    await callRpc("chat.stop", { sessionId: activeSession.summary.id });
  };

  const handleRegenerate = async (assistantMessageId: string) => {
    if (!activeSession) return;
    await callRpc("chat.regenerate", {
      sessionId: activeSession.summary.id,
      assistantMessageId,
    });
  };

  const handleEditAndResend = async (userMessageId: string, newContent: string) => {
    if (!activeSession) return;
    await callRpc("chat.editAndResend", {
      sessionId: activeSession.summary.id,
      userMessageId,
      content: newContent,
    });
  };

  const handleSwitchBranch = async (targetMessageId: string) => {
    if (!activeSession) return;
    const updatedDetail = await callRpc("chat.switchBranch", {
      sessionId: activeSession.summary.id,
      targetMessageId,
    });
    setActiveSession(updatedDetail);
    setSessions((prev) =>
      prev.map((s) => (s.id === updatedDetail.summary.id ? updatedDetail.summary : s)),
    );
  };

  const handleResumeInterrupted = async (assistantMessageId: string) => {
    if (!activeSession) return;
    await callRpc("chat.resumeInterrupted", {
      sessionId: activeSession.summary.id,
      assistantMessageId,
    });
  };

  const handleRespondApproval = async (approvalId: string, decision: ApprovalDecision) => {
    if (!activeSession) return;
    await callRpc("tools.respondApproval", {
      sessionId: activeSession.summary.id,
      approvalId,
      decision,
    });
  };

  const handlePreviewCheckpoint = async (checkpointId: string) => {
    const detail = await callRpc("checkpoints.preview", { checkpointId });
    setDiffDetail(detail);
    setWorkbenchTab("diff");
    setWorkbenchOpen(true);
  };

  const handleChangeWorkflowMode = async (mode: WorkflowMode, clearGoal = false) => {
    if (!activeSession) {
      setDraftWorkflowMode(mode);
      return;
    }
    const updated = await callRpc("sessions.updateWorkflow", {
      sessionId: activeSession.summary.id,
      workflowMode: mode,
      ...(clearGoal ? { clearGoal: true } : {}),
    });
    setSessions((prev) => prev.map((s) => (s.id === updated.id ? updated : s)));
    setActiveSession((prev) => (prev ? { ...prev, summary: updated } : null));
  };

  const handleRespondQuestion = async (
    questionRequestId: string,
    answers: UserQuestionAnswer[],
    skipped?: boolean,
  ) => {
    if (!activeSession) return;
    await callRpc("questions.respond", {
      sessionId: activeSession.summary.id,
      questionRequestId,
      answers,
      ...(skipped ? { skipped: true } : {}),
    });
  };

  const handleSaveArtifact = async (input: {
    id?: string;
    messageId?: string | null;
    kind: ArtifactKind;
    title: string;
    content: string;
    meta?: WorkbenchArtifactMeta;
  }) => {
    if (!activeSession) return;
    const res = await callRpc("artifacts.save", {
      sessionId: activeSession.summary.id,
      ...input,
    });
    setActiveSession((prev) =>
      prev ? { ...prev, artifacts: res.artifacts, summary: res.summary } : null,
    );
    setSessions((prev) => prev.map((s) => (s.id === res.summary.id ? res.summary : s)));
    setSelectedArtifactId(res.artifact.id);
    if (res.artifact.kind === "plan") setWorkbenchTab("plan");
    else if (res.artifact.kind === "math-canvas") setWorkbenchTab("canvas");
    else setWorkbenchTab("preview");
    setWorkbenchOpen(true);
  };

  const handleDeleteArtifact = async (artifactId: string) => {
    if (!activeSession) return;
    const res = await callRpc("artifacts.delete", {
      sessionId: activeSession.summary.id,
      artifactId,
    });
    setActiveSession((prev) =>
      prev ? { ...prev, artifacts: res.artifacts, summary: res.summary } : null,
    );
    setSessions((prev) => prev.map((s) => (s.id === res.summary.id ? res.summary : s)));
    if (selectedArtifactId === artifactId) {
      setSelectedArtifactId(res.artifacts[0]?.id ?? null);
    }
  };

  const handleApprovePlan = async (artifactId: string, note?: string) => {
    if (!activeSession) return;
    const res = await callRpc("plans.approve", {
      sessionId: activeSession.summary.id,
      artifactId,
      ...(note ? { note } : {}),
    });
    setActiveSession((prev) =>
      prev ? { ...prev, artifacts: upsertArtifact(prev.artifacts, res.artifact) } : null,
    );
  };

  const handleNormalizeOcr = async (
    text: string,
    mode: "text" | "formula" | "table" = "text",
  ) => {
    return callRpc("shuyanqiao.normalize", { text, mode });
  };

  const handleApplyOcrRepair = async (input: {
    artifactId: string;
    repairedText: string;
    targetWriteback?: OcrRepairTargetWriteback;
  }) => {
    if (!activeSession) {
      throw new Error("当前没有选中的对话会话。");
    }
    const res = await callRpc("shuyanqiao.applyRepair", {
      sessionId: activeSession.summary.id,
      artifactId: input.artifactId,
      repairedText: input.repairedText,
      ...(input.targetWriteback ? { targetWriteback: input.targetWriteback } : {}),
    });
    setActiveSession((prev) =>
      prev
        ? {
            ...prev,
            artifacts: res.artifacts,
            checkpoints: res.checkpoint ? [res.checkpoint, ...prev.checkpoints] : prev.checkpoints,
          }
        : null,
    );
    return {
      ok: res.ok,
      ...(res.writtenTarget ? { writtenTarget: res.writtenTarget } : {}),
    };
  };

  const handleOpenArtifact = (artifact: WorkbenchArtifact) => {
    setSelectedArtifactId(artifact.id);
    if (artifact.kind === "plan") setWorkbenchTab("plan");
    else if (artifact.kind === "math-canvas") setWorkbenchTab("canvas");
    else setWorkbenchTab("preview");
    setWorkbenchOpen(true);
  };

  const handleSaveCodeToWorkbench = async (code: string, lang: string, messageId: string) => {
    const lower = lang.toLowerCase();
    const isSvg = lower === "svg" || /<svg[\s>]/iu.test(code);
    const isLatex = lower === "tex" || lower === "latex" || lower === "math";
    const kind: ArtifactKind = isSvg ? "svg" : isLatex ? "latex" : "markdown";
    const content = kind === "svg" || kind === "latex" || lower === "markdown" || lower === "md"
      ? code
      : `\`\`\`${lang}\n${code}\n\`\`\``;
    await handleSaveArtifact({
      messageId,
      kind,
      title: isSvg ? "矢量图形预览" : isLatex ? "LaTeX 公式预览" : `${lang || "代码"} 片段`,
      content,
      meta: { language: lang },
    });
  };

  const handleResolveImagePreview = useCallback(
    async (filePath: string): Promise<string | null> => {
      const res = await callRpc("workspace.fileAction", {
        sessionId: activeSession?.summary.id ?? null,
        filePath,
        action: "preview",
      });
      return res.previewDataUrl ?? null;
    },
    [activeSession?.summary.id],
  );

  const handleCompactSession = async () => {
    if (!activeSession || activeSession.summary.isRunning) return;
    const res = await callRpc("chat.compact", { sessionId: activeSession.summary.id });
    setActiveSession(res.session);
  };

  const handleExportSessionMarkdown = async (sessionId: string) => {
    const res = await callRpc("sessions.exportMarkdown", { sessionId });
    if (activeSession?.summary.id !== sessionId) {
      await handleSelectSession(sessionId);
    } else {
      setActiveSession((prev) =>
        prev
          ? {
              ...prev,
              artifacts: upsertArtifact(prev.artifacts, res.artifact),
              summary: { ...prev.summary, artifactCount: prev.artifacts.length + 1 },
            }
          : null,
      );
    }
    setSelectedArtifactId(res.artifact.id);
    setMainSurface("chat");
    setWorkbenchTab("preview");
    setWorkbenchOpen(true);
  };

  const handleExportSessionPdf = async (sessionId: string) => {
    const res = await callRpc("sessions.exportPdf", { sessionId });
    if (activeSession?.summary.id !== sessionId) {
      await handleSelectSession(sessionId);
    } else {
      setActiveSession((prev) =>
        prev
          ? {
              ...prev,
              artifacts: upsertArtifact(prev.artifacts, res.artifact),
              summary: { ...prev.summary, artifactCount: prev.artifacts.length + 1 },
            }
          : null,
      );
    }
    setSelectedArtifactId(res.artifact.id);
    setMainSurface("chat");
    setWorkbenchTab("preview");
    setWorkbenchOpen(true);
  };

  const handleSearchSessions = useCallback(async (query: string): Promise<SessionSearchHit[]> => {
    const res = await callRpc("sessions.search", { query, limit: 20 });
    return res.hits;
  }, []);

  const handleFileAction = async (
    filePath: string,
    action: "preview" | "open" | "reveal",
    messageId?: string,
  ) => {
    const res = await callRpc("workspace.fileAction", {
      sessionId: activeSession?.summary.id ?? null,
      filePath,
      action,
    });
    if (action !== "preview" || !activeSession) return;

    const kind: ArtifactKind =
      res.fileKind === "image"
        ? "image"
        : res.fileKind === "svg"
          ? "svg"
          : res.fileKind === "latex"
            ? "latex"
            : "markdown";
    const content =
      res.fileKind === "svg"
        ? res.textContent ?? ""
        : res.fileKind === "image"
          ? res.previewDataUrl ?? res.absPath
          : res.fileKind === "pdf" || res.fileKind === "docx"
            ? `### ${res.name}${res.pageCount ? `（${res.pageCount} 页）` : ""}\n\n${res.textContent ?? ""}`
            : res.fileKind === "code"
              ? `\`\`\`${res.ext.replace(/^\./u, "") || "text"}\n${res.textContent ?? ""}\n\`\`\``
              : res.fileKind === "binary"
                ? `文件 \`${res.name}\`（${Math.max(1, Math.round(res.sizeBytes / 1024))} KB）为二进制格式，可通过工具栏按钮用系统默认应用打开或在访达中定位。`
                : res.textContent ?? "";

    const existing = activeSession.artifacts.find((a) => a.meta?.filePath === res.absPath);
    await handleSaveArtifact({
      ...(existing ? { id: existing.id } : {}),
      messageId: messageId ?? existing?.messageId ?? null,
      kind,
      title: res.name,
      content,
      meta: {
        language: res.ext.replace(/^\./u, ""),
        filePath: res.absPath,
        ...(res.previewDataUrl ? { previewDataUrl: res.previewDataUrl } : {}),
      },
    });
  };

  const handleRestoreCheckpoint = async (checkpointId: string) => {
    const res = await callRpc("checkpoints.restore", { checkpointId });
    setActiveSession((prev) =>
      prev
        ? {
            ...prev,
            checkpoints: upsertCheckpoint(prev.checkpoints, res.checkpoint),
          }
        : null,
    );
  };

  const handleRefreshStatus = async (connectionId: string) => {
    const next = await callRpc("models.probeStatus", { connectionId });
    setModelStatuses((prev) => ({ ...prev, ...next }));
  };

  const handleSaveConnection = async (input: ConnectionSaveInput) => {
    const res = await callRpc("connections.save", input);
    setConnections((prev) => {
      const exists = prev.some((c) => c.id === res.connection.id);
      return exists
        ? prev.map((c) => (c.id === res.connection.id ? res.connection : c))
        : [...prev, res.connection];
    });
    if (res.modelStatus) {
      setModelStatuses((prev) => ({ ...prev, [res.connection.id]: res.modelStatus! }));
    }
  };

  const handleDeleteConnection = async (id: string) => {
    const res = await callRpc("connections.delete", { id });
    setConnections(res.nextConnections);
  };

  const handleSaveCombo = async (input: ModelComboSaveInput): Promise<ModelCombo> => {
    const res = await callRpc("combos.save", input);
    setModelCombos(res.combos);
    setSettings(res.settings);
    setSessions(res.sessions);
    if (activeSessionId) {
      const updatedActive = res.sessions.find((s) => s.id === activeSessionId);
      if (updatedActive) {
        setActiveSession((prev) => (prev ? { ...prev, summary: updatedActive } : null));
        if (updatedActive.comboId === res.combo.id) {
          setDraftSelection((prev) => ({
            ...prev,
            comboId: res.combo.id,
            dualModelEnabled: true,
            connectionId: res.combo.plannerConnectionId,
            modelId: res.combo.plannerModelId,
            reasoningEffort: res.combo.plannerEffort,
            plannerConnectionId: res.combo.plannerConnectionId,
            plannerModelId: res.combo.plannerModelId,
            plannerReasoningEffort: res.combo.plannerEffort,
            executorConnectionId: res.combo.executorConnectionId,
            executorModelId: res.combo.executorModelId,
            executorReasoningEffort: res.combo.executorEffort,
          }));
        }
      }
    } else if (draftSelection.comboId === res.combo.id || input.setAsDefault) {
      setDraftSelection((prev) => ({
        ...prev,
        comboId: res.combo.id,
        dualModelEnabled: true,
        connectionId: res.combo.plannerConnectionId,
        modelId: res.combo.plannerModelId,
        reasoningEffort: res.combo.plannerEffort,
        plannerConnectionId: res.combo.plannerConnectionId,
        plannerModelId: res.combo.plannerModelId,
        plannerReasoningEffort: res.combo.plannerEffort,
        executorConnectionId: res.combo.executorConnectionId,
        executorModelId: res.combo.executorModelId,
        executorReasoningEffort: res.combo.executorEffort,
      }));
    }
    return res.combo;
  };

  const handleDeleteCombo = async (id: string) => {
    const res = await callRpc("combos.delete", { id });
    setModelCombos(res.combos);
    setSettings(res.settings);
    setSessions(res.sessions);
    if (activeSessionId) {
      const updatedActive = res.sessions.find((s) => s.id === activeSessionId);
      if (updatedActive) {
        setActiveSession((prev) => (prev ? { ...prev, summary: updatedActive } : null));
        if (draftSelection.comboId === res.deletedId) {
          setDraftSelection((prev) => ({
            ...prev,
            comboId: updatedActive.comboId ?? null,
            dualModelEnabled: updatedActive.dualModelEnabled,
          }));
        }
      }
    } else if (draftSelection.comboId === res.deletedId) {
      setDraftSelection((prev) => ({
        ...prev,
        comboId: null,
        dualModelEnabled: false,
      }));
    }
  };

  const handleSaveAutomation = async (input: AutomationSaveInput) => {
    const res = await callRpc("automations.save", input);
    setAutomations(res.automations);
  };

  const handleDeleteAutomation = async (id: string) => {
    const res = await callRpc("automations.delete", { id });
    setAutomations(res.automations);
    setAutomationRuns((prev) => prev.filter((r) => r.automationId !== id));
  };

  const handleRunAutomationNow = async (id: string) => {
    const res = await callRpc("automations.runNow", { id });
    setAutomations(res.automations);
    setAutomationRuns(res.automationRuns);
    setSessions(res.sessions);
  };

  const handleMarkAutomationRead = async (opts: { runId?: string; all?: boolean }) => {
    const res = await callRpc("automations.markRead", opts);
    setAutomationRuns(res.automationRuns);
  };

  const handleDeleteAutomationRun = async (runId: string) => {
    const res = await callRpc("automations.deleteRun", { runId });
    setAutomationRuns(res.automationRuns);
  };

  const handleRefreshJobs = async () => {
    const res = await callRpc("jobs.list", { sessionId: null });
    setBackgroundJobs(res.jobs);
  };

  const handleKillJob = async (jobId: string) => {
    const res = await callRpc("jobs.kill", { jobId });
    setBackgroundJobs(res.jobs);
  };

  const effectivePermissionMode = activeSession?.summary.permissionMode ?? draftPermissionMode;
  const effectiveWorkflowMode = activeSession?.summary.workflowMode ?? draftWorkflowMode;
  const effectiveGoalState = activeSession?.summary.goalState ?? null;
  const effectiveWorkspaceDir = activeSession?.summary.effectiveWorkspaceDir ?? null;
  const inSandbox = Boolean(activeSession?.summary.sandboxPath);
  const workbenchBadgeCount =
    (activeSession?.artifacts.length ?? 0) + (activeSession?.checkpoints.length ?? 0);

  const refreshExtensions = useCallback(async (dir?: string | null) => {
    setSkillsLoading(true);
    try {
      const [res, cmdRes] = await Promise.all([
        callRpc("extensions.list", { workspaceDir: dir ?? null }),
        callRpc("commands.list", { workspaceDir: dir ?? null }),
      ]);
      setSkills(res.skills);
      setMcpServers(res.mcpServers ?? []);
      setCustomCommands(cmdRes.commands ?? []);
    } finally {
      setSkillsLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!ready) return;
    let alive = true;
    void callRpc("commands.list", { workspaceDir: effectiveWorkspaceDir })
      .then((res) => {
        if (alive) setCustomCommands(res.commands ?? []);
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [ready, effectiveWorkspaceDir]);

  const handleSaveCustomCommand = async (input: {
    scope: "workspace" | "user";
    workspaceDir?: string | null;
    name: string;
    description?: string;
    argumentHint?: string;
    content: string;
  }) => {
    const res = await callRpc("commands.save", input);
    setCustomCommands(res.commands);
  };

  const handleDeleteCustomCommand = async (input: {
    scope: "workspace" | "user";
    workspaceDir?: string | null;
    name: string;
  }) => {
    const res = await callRpc("commands.delete", input);
    setCustomCommands(res.commands);
  };

  const handleVoiceTranscribe = async (wavBase64: string) => {
    return callRpc("voice.transcribe", { wavBase64 });
  };

  const handleRefreshGitStatus = useCallback(async () => {
    const res = await callRpc("git.status", {
      sessionId: activeSessionId,
      workspaceDir: effectiveWorkspaceDir,
    });
    setGitStatus(res);
    setGitSelectedPath((prev) =>
      prev && res.files.some((f) => f.relativePath === prev) ? prev : null,
    );
  }, [activeSessionId, effectiveWorkspaceDir]);

  const handleSelectGitFileDiff = async (relativePath: string) => {
    setGitSelectedPath(relativePath);
    const res = await callRpc("git.diff", {
      sessionId: activeSessionId,
      workspaceDir: effectiveWorkspaceDir,
      relativePath,
    });
    setGitDiffText(res.diff);
  };

  const handleCommitGitChanges = async (message: string, paths?: string[]) => {
    const res = await callRpc("git.commit", {
      sessionId: activeSessionId,
      workspaceDir: effectiveWorkspaceDir,
      message,
      ...(paths && paths.length > 0 ? { paths } : {}),
    });
    setGitStatus(res.status);
    setGitSelectedPath(null);
    setGitDiffText("");
    return { ok: res.ok, commitHash: res.commitHash, summary: res.summary };
  };

  useEffect(() => {
    if (!ready || !workbenchOpen || workbenchTab !== "diff") return;
    void handleRefreshGitStatus().catch(() => undefined);
  }, [ready, workbenchOpen, workbenchTab, handleRefreshGitStatus]);

  const handleToggleSkill = async (skillPath: string, enabled: boolean) => {
    const res = await callRpc("extensions.toggleSkill", {
      skillPath,
      enabled,
      workspaceDir: effectiveWorkspaceDir,
    });
    setSkills(res.skills);
  };

  const handleReadRule = async (workspaceDir: string | null) => {
    return callRpc("extensions.readRule", { workspaceDir });
  };

  const handleSaveRuleOrSkill = async (input: {
    targetKind: "rule" | "skill";
    workspaceDir: string;
    name?: string;
    description?: string;
    content: string;
  }) => {
    const res = await callRpc("extensions.saveRuleOrSkill", input);
    setSkills(res.skills);
    return res.filePath;
  };

  const handleSaveMcp = async (input: {
    id?: string;
    name: string;
    description?: string;
    transport: McpTransport;
    command?: string;
    args?: string[];
    url?: string;
    enabled: boolean;
  }) => {
    const res = await callRpc("mcp.save", input);
    setMcpServers(res.mcpServers);
    return res.server;
  };

  const handleDeleteMcp = async (id: string) => {
    const res = await callRpc("mcp.delete", { id });
    setMcpServers(res.mcpServers);
  };

  const handleProbeMcp = async (id: string) => {
    const res = await callRpc("mcp.probe", {
      id,
      workspaceDir: effectiveWorkspaceDir,
    });
    setMcpServers(res.mcpServers);
    return res.server;
  };

  const handleSearchQuestionBank = async (query: string) => {
    return callRpc("questionBank.search", {
      query,
      sessionId: activeSessionId,
      workspaceDir: effectiveWorkspaceDir,
      limit: 12,
    });
  };

  useEffect(() => {
    if (!ready || mainSurface !== "extensions") return;
    void refreshExtensions(effectiveWorkspaceDir);
  }, [ready, mainSurface, effectiveWorkspaceDir, refreshExtensions]);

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
        <header
          className="v-topbar v-drag"
          data-sidebar-collapsed={settings.sidebarCollapsed ? "true" : "false"}
          data-has-title={
            mainSurface === "chat" && activeSession && branchView.visibleMessages.length > 0 ? "true" : "false"
          }
        >
          <div className="v-topbar-left">
            {settings.sidebarCollapsed ? (
              <div className="v-no-drag" style={{ display: "flex", alignItems: "center", gap: 4 }}>
                <button
                  type="button"
                  className="v-ghost-btn v-icon-btn"
                  data-tip="展开侧栏"
                  aria-label="展开侧栏"
                  onClick={() => void handleToggleSidebar()}
                >
                  <SidebarToggleIcon size={16} />
                </button>
                <button
                  type="button"
                  className="v-ghost-btn v-icon-btn"
                  data-tip="新建对话"
                  data-kbd="⌘N"
                  aria-label="新建对话"
                  onClick={() => void handleNewSession(null)}
                >
                  <PlusIcon size={16} />
                </button>
              </div>
            ) : null}

            {mainSurface === "chat" && activeSession && branchView.visibleMessages.length > 0 ? (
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
              onClick={() => void handleOpenWorkspaceMenu()}
            >
              {inSandbox ? <GitBranchSandboxIcon size={13} /> : <FolderIcon size={13} />}
              <span>
                {inSandbox
                  ? "安全副本沙盒中"
                  : effectiveWorkspaceDir
                    ? folderBaseName(effectiveWorkspaceDir)
                    : "绑定目录"}
              </span>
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
                        onClick={() => void handleQuickBindDirectory()}
                      >
                        更换
                      </button>
                    ) : null}
                    {activeSession.summary.workspaceDir && !inSandbox ? (
                      <button
                        type="button"
                        className="v-ghost-btn"
                        style={{ padding: "2px 7px", fontSize: 11.5, color: "var(--danger)" }}
                        onClick={() => void handleClearSessionDirectory()}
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
                        onClick={() => void handleResolveSandbox("discard")}
                      >
                        丢弃副本
                      </button>
                      <button
                        type="button"
                        className="v-primary-btn"
                        style={{ padding: "5px 11px", fontSize: 12 }}
                        disabled={sandboxBusy || activeSession.summary.isRunning}
                        onClick={() => void handleResolveSandbox("apply")}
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
                      onClick={() => void handleEnableSandbox()}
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
              onOpenUpdateModal={() => {
                setUpdateRehearsal(Boolean(updateInfo?.simulated));
                setUpdateModalOpen(true);
              }}
            />

            <button
              type="button"
              className="v-ghost-btn v-icon-btn"
              data-active={workbenchOpen ? "true" : "false"}
              style={{ width: 30, height: 30, position: "relative" }}
              data-tip="切换右侧辅助工作台"
              data-kbd="⌘B"
              aria-label="切换右侧辅助工作台"
              onClick={() => setWorkbenchOpen((o) => !o)}
            >
              <WorkbenchToggleIcon size={16} />
              {workbenchBadgeCount > 0 ? (
                <span className="v-workbench-badge-dot" aria-hidden="true" />
              ) : null}
            </button>
          </div>
        </header>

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
              onRestoreCheckpoint={handleRestoreCheckpoint}
              onExportSessionPdf={
                activeSession
                  ? () => handleExportSessionPdf(activeSession.summary.id)
                  : undefined
              }
              onQuoteSelection={(text) => {
                setQuotedText(text);
                setComposerFocusKey((k) => k + 1);
              }}
              onFillStarterPrompt={(promptText) => {
                handleDraftChange(promptText);
                setComposerFocusKey((k) => k + 1);
              }}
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
              currentModelMeta={currentModel}
              isRunning={Boolean(activeSession?.summary.isRunning)}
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
