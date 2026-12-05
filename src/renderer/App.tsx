import React, { useCallback, useEffect, useState } from "react";
import type { ReasoningEffort } from "../shared/model-presets";
import type {
  AppSettings,
  ChatMessage,
  ChatStreamEvent,
  ConnectionConfig,
  ConnectionSaveInput,
  LocalModelStatus,
  SessionDetail,
  SessionSummary,
  ThemeMode,
} from "../shared/protocol";
import { Composer } from "./components/Composer";
import { PlusIcon, SidebarToggleIcon } from "./components/Icons";
import { MessageList } from "./components/MessageList";
import { SettingsModal } from "./components/SettingsModal";
import { Sidebar } from "./components/Sidebar";
import { callRpc, setDesktopTheme, subscribeSessionStream } from "./lib/desktop-api";

function resolveDomTheme(mode: ThemeMode): "light" | "dark" {
  if (mode === "light" || mode === "dark") return mode;
  return window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches
    ? "dark"
    : "light";
}

function applyStreamEventToMessages(messages: ChatMessage[], event: ChatStreamEvent): ChatMessage[] {
  if (event.type === "run.started") {
    const hasUser = messages.some((m) => m.id === event.userMessage.id);
    const hasAssistant = messages.some((m) => m.id === event.assistantMessage.id);
    if (hasUser && hasAssistant) {
      return messages.map((m) =>
        m.id === event.assistantMessage.id ? event.assistantMessage : m,
      );
    }
    return [...messages, event.userMessage, event.assistantMessage];
  }

  return messages.map((m) => {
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
};

export const App: React.FC = () => {
  const [settings, setSettings] = useState<AppSettings>({ themeMode: "system", sidebarCollapsed: false });
  const [connections, setConnections] = useState<ConnectionConfig[]>([]);
  const [modelStatuses, setModelStatuses] = useState<Record<string, LocalModelStatus>>({});
  const [sessions, setSessions] = useState<SessionSummary[]>([]);
  const [activeSession, setActiveSession] = useState<SessionDetail | null>(null);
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
      setSessions(data.sessions);
      setActiveSession(data.activeSession);
      if (data.activeSession) {
        setDraftSelection({
          connectionId: data.activeSession.summary.connectionId,
          modelId: data.activeSession.summary.modelId,
          reasoningEffort: data.activeSession.summary.reasoningEffort,
        });
      } else if (data.connections[0]) {
        const c = data.connections[0];
        const m = c.models.find((x) => x.id === c.defaultModelId) ?? c.models[0];
        setDraftSelection({
          connectionId: c.id,
          modelId: m.id,
          reasoningEffort: m.supportedEfforts.includes("low") ? "low" : m.supportedEfforts[0],
        });
      }
      setReady(true);
    })();
    return () => {
      alive = false;
    };
  }, []);

  // 订阅当前会话实时 SSE 事件
  const activeSessionId = activeSession?.summary.id ?? null;
  useEffect(() => {
    if (!activeSessionId) return;
    const unsub = subscribeSessionStream(activeSessionId, (event) => {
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

      if (event.type === "run.started") {
        setSessions((prev) =>
          prev.map((s) => (s.id === event.sessionId ? { ...s, isRunning: true } : s)),
        );
      } else if (
        event.type === "run.completed" ||
        event.type === "run.stopped" ||
        event.type === "run.error"
      ) {
        setSessions((prev) =>
          prev.map((s) => (s.id === event.sessionId ? { ...s, isRunning: false } : s)),
        );
      }

      setActiveSession((prev) => {
        if (!prev || prev.summary.id !== event.sessionId) return prev;
        const nextRunning =
          event.type === "run.started"
            ? true
            : event.type === "run.completed" || event.type === "run.stopped" || event.type === "run.error"
              ? false
              : prev.summary.isRunning;
        return {
          summary: { ...prev.summary, isRunning: nextRunning },
          messages: applyStreamEventToMessages(prev.messages, event),
        };
      });
    });
    return unsub;
  }, [activeSessionId]);

  const handleNewSession = useCallback(async () => {
    const created = await callRpc("sessions.create", {
      connectionId: draftSelection.connectionId,
      modelId: draftSelection.modelId,
      reasoningEffort: draftSelection.reasoningEffort,
    });
    setSessions((prev) => [created.summary, ...prev]);
    setActiveSession(created);
  }, [draftSelection]);

  // 全局快捷键：⌘N 新建对话，⌘, 打开设置，Esc 关闭设置
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "n") {
        e.preventDefault();
        void handleNewSession();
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
    const detail = await callRpc("sessions.get", { sessionId });
    setActiveSession(detail);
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
      } else {
        setActiveSession(null);
      }
    }
  };

  const handleToggleSidebar = async () => {
    const updated = await callRpc("settings.update", {
      sidebarCollapsed: !settings.sidebarCollapsed,
    });
    setSettings(updated);
  };

  const handleUpdateTheme = async (themeMode: ThemeMode) => {
    const updated = await callRpc("settings.update", { themeMode });
    setSettings(updated);
    await setDesktopTheme(themeMode);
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
    let targetId = activeSession?.summary.id;
    if (!targetId) {
      const created = await callRpc("sessions.create", {
        connectionId: draftSelection.connectionId,
        modelId: draftSelection.modelId,
        reasoningEffort: draftSelection.reasoningEffort,
      });
      targetId = created.summary.id;
      setSessions((prev) => [created.summary, ...prev]);
      setActiveSession(created);
      // 等待一个渲染周期让 SSE 订阅挂上
      await new Promise((resolve) => window.setTimeout(resolve, 60));
    }
    await callRpc("chat.send", { sessionId: targetId, content });
  };

  const handleStop = async () => {
    if (!activeSession) return;
    await callRpc("chat.stop", { sessionId: activeSession.summary.id });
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

  if (!ready) {
    return <div className="v-app" />;
  }

  return (
    <div className="v-app">
      {!settings.sidebarCollapsed ? (
        <Sidebar
          sessions={sessions}
          activeSessionId={activeSessionId}
          onToggleCollapse={() => void handleToggleSidebar()}
          onNewSession={() => void handleNewSession()}
          onSelectSession={(id) => void handleSelectSession(id)}
          onRenameSession={handleRenameSession}
          onDeleteSession={handleDeleteSession}
          onOpenSettings={() => setSettingsOpen(true)}
        />
      ) : null}

      <main className="v-main">
        <header
          className="v-topbar v-drag"
          data-sidebar-collapsed={settings.sidebarCollapsed ? "true" : "false"}
          data-has-title={activeSession && activeSession.messages.length > 0 ? "true" : "false"}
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
                onClick={() => void handleNewSession()}
              >
                <PlusIcon size={16} />
              </button>
            </div>
          ) : null}

          {activeSession && activeSession.messages.length > 0 ? (
            <span className="v-topbar-title">{activeSession.summary.title}</span>
          ) : null}
        </header>

        <MessageList
          messages={activeSession?.messages ?? []}
          modelLabel={currentModel?.label ?? currentModel?.id}
        />

        <Composer
          connections={connections}
          modelStatuses={modelStatuses}
          selectedConnectionId={draftSelection.connectionId}
          selectedModelId={draftSelection.modelId}
          selectedEffort={draftSelection.reasoningEffort}
          isRunning={Boolean(activeSession?.summary.isRunning)}
          onSelectModel={(cid, mid, eff) => void handleSelectModel(cid, mid, eff)}
          onSelectEffort={(eff) => void handleSelectEffort(eff)}
          onSend={handleSend}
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
