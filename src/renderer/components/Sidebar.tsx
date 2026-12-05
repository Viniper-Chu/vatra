import React, { useEffect, useState } from "react";
import type { SessionSummary } from "../../shared/protocol";
import { MoreDotsIcon, PlusIcon, SettingsGearIcon, SidebarToggleIcon } from "./Icons";

interface SidebarProps {
  sessions: SessionSummary[];
  activeSessionId: string | null;
  onToggleCollapse: () => void;
  onNewSession: () => void;
  onSelectSession: (sessionId: string) => void;
  onRenameSession: (sessionId: string, title: string) => Promise<void>;
  onDeleteSession: (sessionId: string) => Promise<void>;
  onOpenSettings: () => void;
}

export const Sidebar: React.FC<SidebarProps> = ({
  sessions,
  activeSessionId,
  onToggleCollapse,
  onNewSession,
  onSelectSession,
  onRenameSession,
  onDeleteSession,
  onOpenSettings,
}) => {
  const [menuSessionId, setMenuSessionId] = useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editingTitle, setEditingTitle] = useState("");

  useEffect(() => {
    if (!menuSessionId) return;
    const onGlobalClick = () => {
      setMenuSessionId(null);
      setConfirmDeleteId(null);
    };
    window.addEventListener("click", onGlobalClick);
    return () => window.removeEventListener("click", onGlobalClick);
  }, [menuSessionId]);

  const startRename = (s: SessionSummary) => {
    setMenuSessionId(null);
    setConfirmDeleteId(null);
    setEditingId(s.id);
    setEditingTitle(s.title);
  };

  const commitRename = async (s: SessionSummary) => {
    const trimmed = editingTitle.trim();
    setEditingId(null);
    if (trimmed && trimmed !== s.title) {
      await onRenameSession(s.id, trimmed);
    }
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
        <button
          type="button"
          className="v-ghost-btn v-icon-btn v-no-drag"
          title="新建对话 (⌘N)"
          aria-label="新建对话"
          onClick={onNewSession}
        >
          <PlusIcon size={16} />
        </button>
      </div>

      <div className="v-sidebar-list v-scroll">
        {sessions.length === 0 ? (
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
          sessions.map((s) => {
            const isActive = s.id === activeSessionId;
            const isEditing = editingId === s.id;
            const isMenuOpen = menuSessionId === s.id;

            return (
              <div
                key={s.id}
                className="v-session-row"
                data-active={isActive ? "true" : "false"}
                onClick={() => {
                  if (!isEditing) onSelectSession(s.id);
                }}
              >
                {s.isRunning ? <span className="v-dot v-dot-pulse" title="正在运行" /> : null}

                {isEditing ? (
                  <input
                    autoFocus
                    className="v-input"
                    style={{ height: 24, padding: "2px 6px", fontSize: 13 }}
                    value={editingTitle}
                    onClick={(e) => e.stopPropagation()}
                    onChange={(e) => setEditingTitle(e.target.value)}
                    onBlur={() => void commitRename(s)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") {
                        e.preventDefault();
                        void commitRename(s);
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

                {!isEditing ? (
                  <button
                    type="button"
                    className="v-ghost-btn v-session-more"
                    data-open={isMenuOpen ? "true" : "false"}
                    title="会话操作"
                    aria-label="会话操作"
                    onClick={(e) => {
                      e.stopPropagation();
                      setConfirmDeleteId(null);
                      setMenuSessionId(isMenuOpen ? null : s.id);
                    }}
                  >
                    <MoreDotsIcon size={14} />
                  </button>
                ) : null}

                {isMenuOpen ? (
                  <div
                    className="v-popover"
                    data-origin="top-right"
                    style={{ top: 36, right: 4, minWidth: 132 }}
                    onClick={(e) => e.stopPropagation()}
                  >
                    <button
                      type="button"
                      className="v-popover-item"
                      onClick={() => startRename(s)}
                    >
                      重命名
                    </button>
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
          })
        )}
      </div>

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
