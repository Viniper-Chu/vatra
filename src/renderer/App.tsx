import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { resolveBranchView } from "../shared/branch-tree";
import type { ReasoningEffort } from "../shared/model-presets";
import type {
  AppSettings,
  ChatMessage,
  ChatStreamEvent,
  ConnectionConfig,
  ConnectionSaveInput,
  LocalModelStatus,
  ProjectSummary,
  SessionDetail,
  SessionSummary,
  SidebarSortMode,
  ThemeMode,
} from "../shared/protocol";
import { Composer } from "./components/Composer";
import { PlusIcon, SidebarToggleIcon } from "./components/Icons";
import { MessageList } from "./components/MessageList";
import { SettingsModal } from "./components/SettingsModal";
import { Sidebar } from "./components/Sidebar";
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
            startedAt: event.startedAt,
            durationMs: 0,
            tokens: 0,
          },
        ],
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

    if (event.type === "turn.usage") {
      return { ...m, usage: event.usage };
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
    sidebarCollapsed: false,
    sidebarSortMode: "project",
    newSessionDraft: "",
  });
  const [connections, setConnections] = useState<ConnectionConfig[]>([]);
  const [modelStatuses, setModelStatuses] = useState<Record<string, LocalModelStatus>>({});
  const [projects, setProjects] = useState<ProjectSummary[]>([]);
  const [sessions, setSessions] = useState<SessionSummary[]>([]);
  const [activeSession, setActiveSession] = useState<SessionDetail | null>(null);
  const [draftText, setDraftText] = useState("");
  const [draftSelection, setDraftSelection] = useState<{
    connectionId: string;
    modelId: string;
    reasoningEffort: ReasoningEffort;
  }>({
    connectionId: "conn-local-qwen4",
    modelId: "qwen4-35b-a3b",
    reasoningEffort: "low",
  });
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [ready, setReady] = useState(false);

  const draftTimerRef = useRef<number | null>(null);
  const latestDraftRef = useRef<{ sessionId: string | null; text: string }>({
    sessionId: null,
    text: "",
  });

  // 同步 HTML 主题属性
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

  // 初次加载
  useEffect(() => {
    let alive = true;
    void (async () => {
      const data = await callRpc("bootstrap.load", {});
      if (!alive) return;
      setSettings(data.settings);
      setConnections(data.connections);
      setModelStatuses(data.modelStatuses);
      setProjects(data.projects);
      setSessions(data.sessions);
      setActiveSession(data.activeSession);
      if (data.activeSession) {
        const initDraft = data.activeSession.summary.draftText ?? "";
        setDraftText(initDraft);
        latestDraftRef.current = { sessionId: data.activeSession.summary.id, text: initDraft };
        setDraftSelection({
          connectionId: data.activeSession.summary.connectionId,
          modelId: data.activeSession.summary.modelId,
          reasoningEffort: data.activeSession.summary.reasoningEffort,
        });
      } else {
        const initGlobal = data.settings.newSessionDraft ?? "";
        setDraftText(initGlobal);
        latestDraftRef.current = { sessionId: null, text: initGlobal };
        if (data.connections[0]) {
          const c = data.connections[0];
          const m = c.models.find((x) => x.id === c.defaultModelId) ?? c.models[0];
          setDraftSelection({
            connectionId: c.id,
            modelId: m.id,
            reasoningEffort: m.supportedEfforts.includes("low") ? "low" : m.supportedEfforts[0],
          });
        }
      }
      setReady(true);
    })();
    return () => {
      alive = false;
    };
  }, []);

  // 全局单一流订阅：同步所有会话运行点、标题、队列与当前激活分支树
  useEffect(() => {
    const unsub = subscribeSessionStream("*", (event) => {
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
      const created = await callRpc("sessions.create", {
        connectionId: draftSelection.connectionId,
        modelId: draftSelection.modelId,
        reasoningEffort: draftSelection.reasoningEffort,
        projectId,
      });
      setSessions((prev) => [created.summary, ...prev]);
      setActiveSession(created);
      setDraftText("");
      latestDraftRef.current = { sessionId: created.summary.id, text: "" };
    },
    [draftSelection, flushDraftImmediate],
  );

  // 全局快捷键：⌘N 新建对话，⌘, 打开设置，Esc 关闭设置
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "n") {
        e.preventDefault();
        void handleNewSession(null);
      } else if ((e.metaKey || e.ctrlKey) && e.key === ",") {
        e.preventDefault();
        setSettingsOpen((o) => !o);
      } else if (e.key === "Escape" && settingsOpen) {
        setSettingsOpen(false);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [handleNewSession, settingsOpen]);

  const handleSelectSession = async (sessionId: string) => {
    if (sessionId === activeSessionId) return;
    flushDraftImmediate();
    const detail = await callRpc("sessions.get", { sessionId });
    setActiveSession(detail);
    const loadedDraft = detail.summary.draftText ?? "";
    setDraftText(loadedDraft);
    latestDraftRef.current = { sessionId: detail.summary.id, text: loadedDraft };
    setDraftSelection({
      connectionId: detail.summary.connectionId,
      modelId: detail.summary.modelId,
      reasoningEffort: detail.summary.reasoningEffort,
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
      if (remaining[0]) {
        const nextDetail = await callRpc("sessions.get", { sessionId: remaining[0].id });
        setActiveSession(nextDetail);
        const nextDraft = nextDetail.summary.draftText ?? "";
        setDraftText(nextDraft);
        latestDraftRef.current = { sessionId: nextDetail.summary.id, text: nextDraft };
        setDraftSelection({
          connectionId: nextDetail.summary.connectionId,
          modelId: nextDetail.summary.modelId,
          reasoningEffort: nextDetail.summary.reasoningEffort,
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

  const handleCreateProject = async (name: string, folderPath?: string | null) => {
    const created = await callRpc("projects.create", { name, folderPath });
    setProjects((prev) => [...prev, created]);
  };

  const handleUpdateProject = async (
    projectId: string,
    patch: { name?: string; folderPath?: string | null; collapsed?: boolean },
  ) => {
    const updated = await callRpc("projects.update", { projectId, ...patch });
    setProjects((prev) => prev.map((p) => (p.id === projectId ? updated : p)));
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

  const handleSelectModel = async (
    connectionId: string,
    modelId: string,
    reasoningEffort: ReasoningEffort,
  ) => {
    setDraftSelection({ connectionId, modelId, reasoningEffort });
    if (activeSession) {
      const updated = await callRpc("sessions.updateModel", {
        sessionId: activeSession.summary.id,
        connectionId,
        modelId,
        reasoningEffort,
      });
      setSessions((prev) => prev.map((s) => (s.id === updated.id ? updated : s)));
      setActiveSession((prev) => (prev ? { ...prev, summary: updated } : null));
    }
  };

  const handleSelectEffort = async (effort: ReasoningEffort) => {
    await handleSelectModel(draftSelection.connectionId, draftSelection.modelId, effort);
  };

  const handleSend = async (content: string) => {
    if (draftTimerRef.current !== null) {
      window.clearTimeout(draftTimerRef.current);
      draftTimerRef.current = null;
    }
    let targetId = activeSession?.summary.id;
    if (!targetId) {
      await callRpc("sessions.saveDraft", { sessionId: null, draftText: "" });
      setSettings((prev) => ({ ...prev, newSessionDraft: "" }));
      const created = await callRpc("sessions.create", {
        connectionId: draftSelection.connectionId,
        modelId: draftSelection.modelId,
        reasoningEffort: draftSelection.reasoningEffort,
      });
      targetId = created.summary.id;
      setSessions((prev) => [created.summary, ...prev]);
      setActiveSession(created);
    }
    latestDraftRef.current = { sessionId: targetId, text: "" };
    await callRpc("chat.send", { sessionId: targetId, content });
  };

  const handleEnqueue = async (content: string) => {
    if (!activeSession) return;
    latestDraftRef.current = { sessionId: activeSession.summary.id, text: "" };
    await callRpc("chat.enqueue", { sessionId: activeSession.summary.id, content });
  };

  const handleSteer = async (content?: string, queueItemId?: string) => {
    if (!activeSession) return;
    if (!queueItemId) {
      latestDraftRef.current = { sessionId: activeSession.summary.id, text: "" };
    }
    await callRpc("chat.steer", {
      sessionId: activeSession.summary.id,
      ...(content !== undefined ? { content } : {}),
      ...(queueItemId !== undefined ? { queueItemId } : {}),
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

  const currentConnection =
    connections.find((c) => c.id === draftSelection.connectionId) ?? connections[0];
  const currentModel =
    currentConnection?.models.find((m) => m.id === draftSelection.modelId) ??
    currentConnection?.models[0];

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
          sessions={sessions}
          projects={projects}
          sortMode={settings.sidebarSortMode}
          activeSessionId={activeSessionId}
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
          onPickDirectory={pickProjectDirectory}
          onOpenSettings={() => setSettingsOpen(true)}
        />
      ) : null}

      <main className="v-main">
        <header
          className="v-topbar v-drag"
          data-sidebar-collapsed={settings.sidebarCollapsed ? "true" : "false"}
          data-has-title={activeSession && branchView.visibleMessages.length > 0 ? "true" : "false"}
        >
          {settings.sidebarCollapsed ? (
            <div className="v-no-drag" style={{ display: "flex", alignItems: "center", gap: 4 }}>
              <button
                type="button"
                className="v-ghost-btn v-icon-btn"
                title="展开侧栏"
                aria-label="展开侧栏"
                onClick={() => void handleToggleSidebar()}
              >
                <SidebarToggleIcon size={16} />
              </button>
              <button
                type="button"
                className="v-ghost-btn v-icon-btn"
                title="新建对话 (⌘N)"
                aria-label="新建对话"
                onClick={() => void handleNewSession(null)}
              >
                <PlusIcon size={16} />
              </button>
            </div>
          ) : null}

          {activeSession && branchView.visibleMessages.length > 0 ? (
            <span className="v-topbar-title">{activeSession.summary.title}</span>
          ) : null}
        </header>

        <MessageList
          messages={branchView.visibleMessages}
          branchByMessageId={branchView.branchByMessageId}
          modelLabel={currentModel?.label ?? currentModel?.id}
          isRunning={Boolean(activeSession?.summary.isRunning)}
          onRegenerate={handleRegenerate}
          onEditAndResend={handleEditAndResend}
          onSwitchBranch={handleSwitchBranch}
          onResumeInterrupted={handleResumeInterrupted}
        />

        <Composer
          connections={connections}
          modelStatuses={modelStatuses}
          selectedConnectionId={draftSelection.connectionId}
          selectedModelId={draftSelection.modelId}
          selectedEffort={draftSelection.reasoningEffort}
          draftText={draftText}
          queuedMessages={activeSession?.queuedMessages ?? []}
          branchMessages={branchView.visibleMessages}
          currentModelMeta={currentModel}
          isRunning={Boolean(activeSession?.summary.isRunning)}
          onDraftChange={handleDraftChange}
          onSelectModel={(cid, mid, eff) => void handleSelectModel(cid, mid, eff)}
          onSelectEffort={(eff) => void handleSelectEffort(eff)}
          onSend={handleSend}
          onEnqueue={handleEnqueue}
          onSteer={handleSteer}
          onRemoveQueued={handleRemoveQueued}
          onClearQueue={handleClearQueue}
          onStop={handleStop}
          onRefreshStatus={handleRefreshStatus}
          onOpenSettings={() => setSettingsOpen(true)}
        />
      </main>

      <SettingsModal
        open={settingsOpen}
        settings={settings}
        connections={connections}
        onClose={() => setSettingsOpen(false)}
        onUpdateTheme={handleUpdateTheme}
        onSaveConnection={handleSaveConnection}
        onDeleteConnection={handleDeleteConnection}
        onTestConnection={(params) => callRpc("connections.test", params)}
      />
    </div>
  );
};
