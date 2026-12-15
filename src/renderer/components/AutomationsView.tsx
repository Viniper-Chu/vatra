import React, { useEffect, useState } from "react";
import type {
  AutomationFrequency,
  AutomationItem,
  AutomationRunItem,
  AutomationSaveInput,
  ProjectSummary,
} from "../../shared/protocol";
import { AsymmetricInfinityMark, AutomationClockIcon, FolderIcon, PlusIcon } from "./Icons";

interface AutomationsViewProps {
  automations: AutomationItem[];
  automationRuns: AutomationRunItem[];
  projects: ProjectSummary[];
  onSaveAutomation: (input: AutomationSaveInput) => Promise<void>;
  onDeleteAutomation: (id: string) => Promise<void>;
  onRunNow: (id: string) => Promise<void>;
  onMarkRunRead: (opts: { runId?: string; all?: boolean }) => Promise<void>;
  onDeleteRun: (runId: string) => Promise<void>;
  onOpenSession: (sessionId: string) => Promise<void>;
  onBackToChat: () => void;
}

const FREQ_OPTIONS: Array<{ id: AutomationFrequency; label: string; placeholder: string }> = [
  { id: "daily", label: "每日", placeholder: "每天 09:00" },
  { id: "weekly", label: "每周", placeholder: "每周一 09:00" },
  { id: "interval", label: "定时", placeholder: "每 4 小时" },
];

function formatClockTime(ts?: number | null): string {
  if (!ts || !Number.isFinite(ts)) return "";
  const d = new Date(ts);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export const AutomationsView: React.FC<AutomationsViewProps> = ({
  automations,
  automationRuns,
  projects,
  onSaveAutomation,
  onDeleteAutomation,
  onRunNow,
  onMarkRunRead,
  onDeleteRun,
  onOpenSession,
  onBackToChat,
}) => {
  const unreadCount = automationRuns.filter((r) => r.unread).length;
  const [subTab, setSubTab] = useState<"inbox" | "rules">(
    automationRuns.length > 0 ? "inbox" : "rules",
  );
  const [editingId, setEditingId] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [name, setName] = useState("");
  const [frequency, setFrequency] = useState<AutomationFrequency>("daily");
  const [scheduleText, setScheduleText] = useState("每天 09:00");
  const [projectId, setProjectId] = useState<string>("");
  const [prompt, setPrompt] = useState("");
  const [saving, setSaving] = useState(false);
  const [runningId, setRunningId] = useState<string | null>(null);
  const [errorText, setErrorText] = useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);

  useEffect(() => {
    if (automationRuns.length > 0 && automations.length === 0) {
      setSubTab("inbox");
    }
  }, [automationRuns.length, automations.length]);

  const openCreate = () => {
    setSubTab("rules");
    setEditingId(null);
    setCreating(true);
    setName("");
    setFrequency("daily");
    setScheduleText("每天 09:00");
    setProjectId(projects[0]?.id ?? "");
    setPrompt("");
    setErrorText(null);
  };

  const openEdit = (item: AutomationItem) => {
    setSubTab("rules");
    setCreating(true);
    setEditingId(item.id);
    setName(item.name);
    setFrequency(item.frequency);
    setScheduleText(item.scheduleText);
    setProjectId(item.projectId ?? "");
    setPrompt(item.prompt);
    setErrorText(null);
  };

  const handleSave = async () => {
    if (!name.trim() || !prompt.trim()) {
      setErrorText("请完整填写任务名称与执行指令。");
      return;
    }
    setSaving(true);
    setErrorText(null);
    try {
      await onSaveAutomation({
        ...(editingId ? { id: editingId } : {}),
        name: name.trim(),
        prompt: prompt.trim(),
        frequency,
        scheduleText: scheduleText.trim() || "每天 09:00",
        projectId: projectId || null,
        enabled: true,
      });
      setCreating(false);
      setEditingId(null);
    } catch (err) {
      setErrorText(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  const handleTriggerNow = async (id: string) => {
    setRunningId(id);
    setErrorText(null);
    try {
      await onRunNow(id);
      setSubTab("inbox");
    } catch (err) {
      setErrorText(err instanceof Error ? err.message : String(err));
    } finally {
      setRunningId(null);
    }
  };

  return (
    <div className="v-subpage v-scroll">
      <div className="v-subpage-inner">
        <div className="v-subpage-head">
          <div style={{ minWidth: 0, flex: 1 }}>
            <h1 className="v-subpage-title">自动化</h1>
            <p className="v-subpage-sub">
              按周期执行本地巡检、题库整理与研究任务；结果统一归集到收件箱与本地会话，不自动外发消息
            </p>
          </div>
          <div style={{ display: "flex", alignItems: "center", gap: 8, flexShrink: 0 }}>
            <div className="v-segmented" role="tablist" aria-label="自动化视图切换">
              <button
                type="button"
                role="tab"
                aria-selected={subTab === "inbox"}
                className="v-segmented-item"
                style={{ padding: "4px 10px", fontSize: 12 }}
                data-active={subTab === "inbox" ? "true" : "false"}
                onClick={() => setSubTab("inbox")}
              >
                收件箱{unreadCount > 0 ? ` (${unreadCount})` : automationRuns.length > 0 ? ` (${automationRuns.length})` : ""}
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={subTab === "rules"}
                className="v-segmented-item"
                style={{ padding: "4px 10px", fontSize: 12 }}
                data-active={subTab === "rules" ? "true" : "false"}
                onClick={() => setSubTab("rules")}
              >
                定时规则{automations.length > 0 ? ` (${automations.length})` : ""}
              </button>
            </div>
            <button type="button" className="v-calm-btn" onClick={onBackToChat}>
              返回对话
            </button>
            <button type="button" className="v-primary-btn" style={{ padding: "6px 12px", fontSize: 12.5 }} onClick={openCreate}>
              <PlusIcon size={13} />
              <span>新建自动化</span>
            </button>
          </div>
        </div>

        {creating ? (
          <div className="v-grouped-panel" style={{ padding: "14px 16px", display: "flex", flexDirection: "column", gap: 12 }}>
            <div style={{ fontWeight: 600, fontSize: 13.5 }}>
              {editingId ? "编辑自动化任务" : "新建自动化任务"}
            </div>

            <div className="v-grouped-panel">
              <label className="v-grouped-row">
                <span className="v-grouped-label">任务名称</span>
                <input
                  className="v-row-input"
                  value={name}
                  placeholder="例如：每日工程健康巡检 / 错题本归档"
                  onChange={(e) => setName(e.target.value)}
                />
              </label>

              <div className="v-grouped-row">
                <span className="v-grouped-label">触发周期</span>
                <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                  <div className="v-segmented" role="group" aria-label="触发周期">
                    {FREQ_OPTIONS.map((f) => (
                      <button
                        key={f.id}
                        type="button"
                        className="v-segmented-item"
                        style={{ padding: "3px 9px", fontSize: 12 }}
                        data-active={frequency === f.id ? "true" : "false"}
                        onClick={() => {
                          setFrequency(f.id);
                          setScheduleText(f.placeholder);
                        }}
                      >
                        {f.label}
                      </button>
                    ))}
                  </div>
                  <input
                    className="v-row-input"
                    style={{ maxWidth: 128 }}
                    value={scheduleText}
                    onChange={(e) => setScheduleText(e.target.value)}
                  />
                </div>
              </div>

              <label className="v-grouped-row">
                <span className="v-grouped-label">关联项目</span>
                <select
                  className="v-select-inline"
                  value={projectId}
                  onChange={(e) => setProjectId(e.target.value)}
                >
                  <option value="">不限定项目</option>
                  {projects.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.name}
                    </option>
                  ))}
                </select>
              </label>
            </div>

            <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
              <span style={{ fontSize: 12.5, color: "var(--text-secondary)" }}>执行指令</span>
              <textarea
                rows={3}
                className="v-input"
                style={{ minHeight: 74, resize: "vertical", padding: "9px 11px", lineHeight: 1.55 }}
                value={prompt}
                placeholder="输入到点时交由 Vatra 自动梳理与执行的任务内容…"
                onChange={(e) => setPrompt(e.target.value)}
              />
            </div>

            {errorText ? <div style={{ fontSize: 12.5, color: "var(--danger)" }}>{errorText}</div> : null}

            <div style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>
              <button
                type="button"
                className="v-ghost-btn"
                style={{ padding: "6px 12px", fontSize: 13 }}
                onClick={() => {
                  setCreating(false);
                  setEditingId(null);
                }}
              >
                取消
              </button>
              <button type="button" className="v-primary-btn" disabled={saving} onClick={() => void handleSave()}>
                {saving ? "保存中…" : "保存任务"}
              </button>
            </div>
          </div>
        ) : null}

        {!creating && errorText ? (
          <div style={{ fontSize: 12.5, color: "var(--danger)" }}>{errorText}</div>
        ) : null}

        {subTab === "inbox" ? (
          automationRuns.length === 0 ? (
            <div className="v-grouped-panel v-subpage-empty">
              <AutomationClockIcon size={26} />
              <div style={{ fontWeight: 500, fontSize: 14, color: "var(--text-primary)" }}>收件箱暂无自动化结果</div>
              <div style={{ fontSize: 12.5, color: "var(--text-muted)", maxWidth: 420 }}>
                定时规则到点执行或点击「立即试跑」后，运行摘要与对应会话入口将汇总于此。
              </div>
            </div>
          ) : (
            <div className="v-inbox-section">
              {unreadCount > 0 ? (
                <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 8 }}>
                  <span style={{ fontSize: 12, color: "var(--text-secondary)" }}>
                    共有 {unreadCount} 条未读巡检结果
                  </span>
                  <button
                    type="button"
                    className="v-ghost-btn"
                    style={{ padding: "4px 10px", fontSize: 12, color: "var(--accent)" }}
                    onClick={() => void onMarkRunRead({ all: true })}
                  >
                    全部标为已读
                  </button>
                </div>
              ) : null}

              <div className="v-inbox-list">
                {automationRuns.map((run) => {
                  const linkedProj = run.projectId ? projects.find((p) => p.id === run.projectId) : null;
                  return (
                    <div key={run.id} className="v-inbox-card" data-unread={run.unread ? "true" : "false"}>
                      <div className="v-inbox-card-head">
                        <div style={{ display: "flex", alignItems: "center", gap: 8, minWidth: 0, flex: 1 }}>
                          {run.unread ? <span className="v-inbox-unread-dot" aria-label="未读" /> : null}
                          {run.status === "running" ? <AsymmetricInfinityMark size={15} active /> : null}
                          <span style={{ fontWeight: 600, fontSize: 13.5, color: "var(--text-primary)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                            {run.automationName}
                          </span>
                          <span className="v-inbox-status-pill" data-status={run.status}>
                            {run.status === "running" ? "执行中" : run.status === "error" ? "异常" : "已完成"}
                          </span>
                          {linkedProj ? (
                            <span className="v-usage-role-tags">
                              <FolderIcon size={11} />
                              <span>{linkedProj.name}</span>
                            </span>
                          ) : null}
                        </div>
                        <span className="v-tabular" style={{ fontSize: 11.5, color: "var(--text-muted)", flexShrink: 0 }}>
                          {formatClockTime(run.completedAt ?? run.startedAt)}
                        </span>
                      </div>

                      <div className="v-inbox-summary">{run.summary || "暂无摘要输出"}</div>

                      <div className="v-inbox-actions">
                        {run.sessionId ? (
                          <button
                            type="button"
                            className="v-ghost-btn"
                            style={{ padding: "4px 10px", fontSize: 12, color: "var(--accent)" }}
                            onClick={async () => {
                              if (run.unread) {
                                await onMarkRunRead({ runId: run.id });
                              }
                              await onOpenSession(run.sessionId!);
                            }}
                          >
                            打开对应会话
                          </button>
                        ) : null}
                        {run.unread ? (
                          <button
                            type="button"
                            className="v-ghost-btn"
                            style={{ padding: "4px 9px", fontSize: 12 }}
                            onClick={() => void onMarkRunRead({ runId: run.id })}
                          >
                            标为已读
                          </button>
                        ) : null}
                        <button
                          type="button"
                          className="v-ghost-btn"
                          style={{ padding: "4px 9px", fontSize: 12, color: "var(--danger)" }}
                          onClick={() => void onDeleteRun(run.id)}
                        >
                          删除记录
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          )
        ) : automations.length === 0 ? (
          <div className="v-grouped-panel v-subpage-empty">
            <AutomationClockIcon size={26} />
            <div style={{ fontWeight: 500, fontSize: 14, color: "var(--text-primary)" }}>尚未配置自动化任务</div>
            <div style={{ fontSize: 12.5, color: "var(--text-muted)", maxWidth: 420 }}>
              可按每天、每周或固定周期自动巡检代码变更、汇总实验日志或核查讲义排版规范。
            </div>
          </div>
        ) : (
          <div className="v-grouped-panel">
            {automations.map((item) => {
              const linkedProject = item.projectId ? projects.find((p) => p.id === item.projectId) : null;
              const isTrig = runningId === item.id || item.lastStatus === "running";
              return (
                <div key={item.id} className="v-grouped-row" style={{ alignItems: "flex-start", padding: "12px 15px" }}>
                  <div style={{ display: "flex", flexDirection: "column", gap: 4, minWidth: 0, flex: 1 }}>
                    <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                      {isTrig ? <AsymmetricInfinityMark size={14} active /> : null}
                      <span style={{ fontWeight: 600, fontSize: 13.5, color: "var(--text-primary)" }}>
                        {item.name}
                      </span>
                      <span className="v-usage-conn-tag v-tabular">{item.scheduleText}</span>
                      {linkedProject ? (
                        <span className="v-usage-role-tags">
                          <FolderIcon size={11} />
                          <span>{linkedProject.name}</span>
                        </span>
                      ) : null}
                      {item.nextRunAt && item.enabled ? (
                        <span className="v-tabular" style={{ fontSize: 11, color: "var(--text-muted)" }}>
                          下次：{formatClockTime(item.nextRunAt)}
                        </span>
                      ) : null}
                    </div>
                    <div style={{ fontSize: 12.5, color: "var(--text-secondary)", lineHeight: 1.5 }}>
                      {item.prompt}
                    </div>
                  </div>

                  <div style={{ display: "flex", alignItems: "center", gap: 8, flexShrink: 0 }}>
                    <button
                      type="button"
                      className="v-ghost-btn"
                      style={{ padding: "4px 9px", fontSize: 12, color: "var(--accent)" }}
                      disabled={isTrig}
                      onClick={() => void handleTriggerNow(item.id)}
                    >
                      {isTrig ? "试跑中…" : "立即试跑"}
                    </button>
                    <button
                      type="button"
                      className="v-ghost-btn"
                      style={{ padding: "4px 9px", fontSize: 12 }}
                      onClick={() => openEdit(item)}
                    >
                      编辑
                    </button>
                    <button
                      type="button"
                      className="v-ghost-btn"
                      style={{ padding: "4px 9px", fontSize: 12, color: "var(--danger)" }}
                      onClick={() => {
                        if (confirmDeleteId !== item.id) {
                          setConfirmDeleteId(item.id);
                          return;
                        }
                        setConfirmDeleteId(null);
                        void onDeleteAutomation(item.id);
                      }}
                    >
                      {confirmDeleteId === item.id ? "确认删除" : "删除"}
                    </button>
                    <button
                      type="button"
                      role="switch"
                      aria-label={`开关任务 ${item.name}`}
                      aria-checked={item.enabled}
                      className="v-switch"
                      data-checked={item.enabled ? "true" : "false"}
                      onClick={() =>
                        void onSaveAutomation({
                          id: item.id,
                          name: item.name,
                          prompt: item.prompt,
                          frequency: item.frequency,
                          scheduleText: item.scheduleText,
                          projectId: item.projectId,
                          enabled: !item.enabled,
                        })
                      }
                    >
                      <span className="v-switch-thumb" />
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
};
