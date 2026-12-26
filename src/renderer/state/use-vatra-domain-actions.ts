import { useCallback, useEffect, useRef, useState } from "react";
import type React from "react";
import type {
  ApprovalDecision,
  ArtifactKind,
  AutomationItem,
  AutomationRunItem,
  AutomationSaveInput,
  BackgroundJobItem,
  CheckpointDetail,
  ConnectionConfig,
  ConnectionSaveInput,
  CustomSlashCommandItem,
  DiscoveredSkillItem,
  GitWorkspaceStatus,
  InteractionTelemetryInput,
  LocalModelStatus,
  McpServerConfig,
  ModelCombo,
  ModelComboSaveInput,
  SessionDetail,
  SessionSearchHit,
  SessionSummary,
  AppSettings,
  DraftModelConfig,
  MainSurface,
  UserQuestionAnswer,
  WorkbenchArtifact,
  WorkbenchTab,
  WorkflowMode,
  RpcResult,
  RpcParams,
} from "../../shared/protocol";
import { callRpc } from "../lib/desktop-api";
import { workbenchTabForArtifact } from "../../shared/artifact-visibility";
import { formatByteSize } from "../../shared/display-units";
import { toFileUrl } from "../../shared/file-url";
import {
  patchActiveSession,
  replaceSessionSummary,
  upsertArtifact,
  upsertCheckpoint,
  upsertSessionSummary,
  withSessionSummary,
} from "./session-stream-reducer";
import { errorMessage } from "../../shared/errors";
import { comboDraftSelection } from "../../shared/model-combo";
import { nearestSupportedEffort } from "../../shared/model-presets";

interface CompactFeedbackState {
  busy: boolean;
  text: string;
  isError?: boolean;
}

interface UseVatraDomainActionsParams {
  ready: boolean;
  mainSurface: MainSurface;
  settings: AppSettings;
  setSettings: React.Dispatch<React.SetStateAction<AppSettings>>;
  setConnections: React.Dispatch<React.SetStateAction<ConnectionConfig[]>>;
  setModelStatuses: React.Dispatch<React.SetStateAction<Record<string, LocalModelStatus>>>;
  setModelCombos: React.Dispatch<React.SetStateAction<ModelCombo[]>>;
  setAutomations: React.Dispatch<React.SetStateAction<AutomationItem[]>>;
  setAutomationRuns: React.Dispatch<React.SetStateAction<AutomationRunItem[]>>;
  setBackgroundJobs: React.Dispatch<React.SetStateAction<BackgroundJobItem[]>>;
  setSkills: React.Dispatch<React.SetStateAction<DiscoveredSkillItem[]>>;
  setCustomCommands: React.Dispatch<React.SetStateAction<CustomSlashCommandItem[]>>;
  setMcpServers: React.Dispatch<React.SetStateAction<McpServerConfig[]>>;
  setSkillsLoading: React.Dispatch<React.SetStateAction<boolean>>;
  setGitStatus: React.Dispatch<React.SetStateAction<GitWorkspaceStatus | null>>;
  setGitSelectedPath: React.Dispatch<React.SetStateAction<string | null>>;
  setGitDiffText: React.Dispatch<React.SetStateAction<string>>;
  setSessions: React.Dispatch<React.SetStateAction<SessionSummary[]>>;
  activeSession: SessionDetail | null;
  setActiveSession: React.Dispatch<React.SetStateAction<SessionDetail | null>>;
  activeSessionId: string | null;
  effectiveWorkspaceDir: string | null;
  draftSelection: DraftModelConfig;
  setDraftSelection: React.Dispatch<React.SetStateAction<DraftModelConfig>>;
  setDraftWorkflowMode: React.Dispatch<React.SetStateAction<WorkflowMode>>;
  setDiffDetail: React.Dispatch<React.SetStateAction<CheckpointDetail | null>>;
  workbenchOpen: boolean;
  workbenchTab: WorkbenchTab;
  setWorkbenchOpen: React.Dispatch<React.SetStateAction<boolean>>;
  setWorkbenchTab: React.Dispatch<React.SetStateAction<WorkbenchTab>>;
  selectedArtifactId: string | null;
  setSelectedArtifactId: React.Dispatch<React.SetStateAction<string | null>>;
  setMainSurface: React.Dispatch<React.SetStateAction<MainSurface>>;
  onSelectSession: (sessionId: string) => Promise<void>;
  openInBrowser: (url: string) => void;
}

export function useVatraDomainActions({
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
  onSelectSession,
  openInBrowser,
}: UseVatraDomainActionsParams) {
  const handleRespondApproval = async (
    approvalId: string,
    decision: ApprovalDecision,
    feedback?: string,
  ) => {
    if (!activeSession) return;
    await callRpc("tools.respondApproval", {
      sessionId: activeSession.summary.id,
      approvalId,
      decision,
      ...(feedback?.trim() ? { feedback: feedback.trim() } : {}),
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
    setSessions((prev) => replaceSessionSummary(prev, updated));
    setActiveSession((prev) => withSessionSummary(prev, updated));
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

  const activeSessionIdRef = useRef<string | null>(activeSessionId);
  activeSessionIdRef.current = activeSessionId;

  const handleSaveArtifact = async (input: Omit<RpcParams<"artifacts.save">, "sessionId">) => {
    if (!activeSession) return;
    const sid = activeSession.summary.id;
    const res = await callRpc("artifacts.save", {
      sessionId: sid,
      ...input,
    });
    setActiveSession((prev) =>
      prev && prev.summary.id === res.summary.id ? { ...prev, artifacts: res.artifacts, summary: res.summary } : prev,
    );
    setSessions((prev) => replaceSessionSummary(prev, res.summary));
    if (activeSessionIdRef.current === sid) {
      setSelectedArtifactId(res.artifact.id);
      setWorkbenchTab(workbenchTabForArtifact(res.artifact));
      setWorkbenchOpen(true);
    }
  };

  const handleDeleteArtifact = async (artifactId: string) => {
    if (!activeSession) return;
    const sid = activeSession.summary.id;
    const res = await callRpc("artifacts.delete", {
      sessionId: sid,
      artifactId,
    });
    setActiveSession((prev) =>
      prev && prev.summary.id === res.summary.id ? { ...prev, artifacts: res.artifacts, summary: res.summary } : prev,
    );
    setSessions((prev) => replaceSessionSummary(prev, res.summary));
    if (activeSessionIdRef.current === sid && selectedArtifactId === artifactId) {
      setSelectedArtifactId(res.artifacts[0]?.id ?? null);
    }
  };

  const handleApprovePlan = async (artifactId: string, note?: string) => {
    if (!activeSession) return;
    const sid = activeSession.summary.id;
    const res = await callRpc("plans.approve", {
      sessionId: sid,
      artifactId,
      ...(note ? { note } : {}),
    });
    setActiveSession((prev) =>
      patchActiveSession(prev, sid, (cur) => ({
        ...cur,
        artifacts: upsertArtifact(cur.artifacts, res.artifact),
      })),
    );
  };

  const handleNormalizeOcr = async (
    text: string,
    mode: "text" | "formula" | "table" = "text",
  ) => {
    return callRpc("shuyanqiao.normalize", { text, mode });
  };

  const handleApplyOcrRepair = async (input: Omit<RpcParams<"shuyanqiao.applyRepair">, "sessionId">) => {
    if (!activeSession) {
      throw new Error("当前没有选中的对话会话。");
    }
    const sid = activeSession.summary.id;
    const res = await callRpc("shuyanqiao.applyRepair", {
      sessionId: sid,
      artifactId: input.artifactId,
      repairedText: input.repairedText,
      ...(input.targetWriteback ? { targetWriteback: input.targetWriteback } : {}),
    });
    setActiveSession((prev) =>
      patchActiveSession(prev, sid, (cur) => ({
        ...cur,
        artifacts: res.artifacts,
        checkpoints: res.checkpoint ? [res.checkpoint, ...cur.checkpoints] : cur.checkpoints,
      })),
    );
    return {
      ok: res.ok,
      ...(res.writtenTarget ? { writtenTarget: res.writtenTarget } : {}),
    };
  };

  const handleOpenArtifact = (artifact: WorkbenchArtifact) => {
    setSelectedArtifactId(artifact.id);
    setWorkbenchTab(workbenchTabForArtifact(artifact));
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

  const [compactStatus, setCompactStatus] = useState<CompactFeedbackState | null>(null);
  const compactTimerRef = useRef<number | null>(null);

  const showCompactNotice = useCallback((next: CompactFeedbackState, autoHideMs?: number) => {
    if (compactTimerRef.current !== null) {
      window.clearTimeout(compactTimerRef.current);
      compactTimerRef.current = null;
    }
    setCompactStatus(next);
    if (autoHideMs && autoHideMs > 0) {
      compactTimerRef.current = window.setTimeout(() => {
        compactTimerRef.current = null;
        setCompactStatus(null);
      }, autoHideMs);
    }
  }, []);

  const dismissCompactStatus = useCallback(() => {
    if (compactTimerRef.current !== null) {
      window.clearTimeout(compactTimerRef.current);
      compactTimerRef.current = null;
    }
    setCompactStatus(null);
  }, []);

  useEffect(() => () => {
    if (compactTimerRef.current !== null) window.clearTimeout(compactTimerRef.current);
  }, []);

  const handleCompactSession = async (focusHint?: string) => {
    if (!activeSession || activeSession.messages.filter((m) => !m.id.startsWith("ctx_sum_")).length === 0) {
      showCompactNotice({ busy: false, text: "当前对话暂无可压缩的历史消息", isError: true }, 4200);
      return;
    }
    if (activeSession.summary.isRunning) {
      showCompactNotice({ busy: false, text: "当前对话正在生成中，请先停止或等待完成后再压缩", isError: true }, 4200);
      return;
    }
    const sid = activeSession.summary.id;
    showCompactNotice({ busy: true, text: "正在压缩对话上下文…" });
    try {
      const res = await callRpc("chat.compact", {
        sessionId: sid,
        ...(focusHint?.trim() ? { focusHint: focusHint.trim() } : {}),
      });
      setActiveSession((prev) => patchActiveSession(prev, sid, () => res.session));
      setSessions((prev) => upsertSessionSummary(prev, res.session.summary));
      showCompactNotice(
        {
          busy: false,
          text: res.compactedCount > 0
            ? `已将早期 ${res.compactedCount} 条消息浓缩为上下文记忆摘要`
            : "已更新当前上下文记忆摘要",
        },
        5200,
      );
    } catch (err) {
      showCompactNotice(
        { busy: false, text: errorMessage(err, "上下文压缩失败"), isError: true },
        5200,
      );
    }
  };

  const exportSessionAndOpen = async (
    sessionId: string,
    kind: "sessions.exportMarkdown" | "sessions.exportPdf",
  ) => {
    const res = await callRpc(kind, { sessionId });
    if (activeSessionIdRef.current !== sessionId) {
      await onSelectSession(sessionId);
    } else {
      setActiveSession((prev) =>
        patchActiveSession(prev, sessionId, (cur) => {
          const nextArts = upsertArtifact(cur.artifacts, res.artifact);
          return {
            ...cur,
            artifacts: nextArts,
            summary: { ...cur.summary, artifactCount: nextArts.length },
          };
        }),
      );
    }
    setSelectedArtifactId(res.artifact.id);
    setMainSurface("chat");
    setWorkbenchTab("preview");
    setWorkbenchOpen(true);
  };

  const handleExportSessionMarkdown = (sessionId: string) =>
    exportSessionAndOpen(sessionId, "sessions.exportMarkdown");

  const handleExportSessionPdf = (sessionId: string) =>
    exportSessionAndOpen(sessionId, "sessions.exportPdf");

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
    if (action !== "preview") return;
    if (/\.html?$/iu.test(res.absPath)) {
      openInBrowser(toFileUrl(res.absPath));
      return;
    }
    if (!activeSession) return;

    if (res.fileKind === "pdf" && res.previewPages && res.previewPages.length > 0) {
      const existing = activeSession.artifacts.find((a) => a.meta?.filePath === res.absPath);
      await handleSaveArtifact({
        ...(existing ? { id: existing.id } : {}),
        messageId: messageId ?? existing?.messageId ?? null,
        kind: "doc-bundle",
        title: res.name,
        content: res.textContent ?? "",
        meta: {
          language: "pdf",
          filePath: res.absPath,
          ...(res.previewDataUrl ? { previewDataUrl: res.previewDataUrl } : {}),
          docBundle: {
            editions: [
              {
                id: "single",
                label: `${res.name} (${res.pageCount ?? res.previewPages.length} 页)`,
                pdfPath: res.absPath,
                pageCount: res.pageCount ?? res.previewPages.length,
                pagePreviews: res.previewPages,
              },
            ],
            tableMarkdown: res.textContent ?? "",
          },
        },
      });
      return;
    }

    const kind: ArtifactKind =
      res.fileKind === "image"
        ? "image"
        : res.fileKind === "svg"
          ? "svg"
          : res.fileKind === "latex"
            ? "latex"
            : "markdown";
    const lineComment =
      res.focusLineRange && res.fileKind === "code" ? `// 定位行区：#${res.focusLineRange}\n` : "";
    const content =
      res.fileKind === "svg"
        ? res.textContent ?? ""
        : res.fileKind === "image"
          ? res.previewDataUrl ?? res.absPath
          : res.fileKind === "pdf" || res.fileKind === "docx"
            ? `### ${res.name}${res.pageCount ? `（${res.pageCount} 页）` : ""}\n\n${res.textContent ?? ""}`
            : res.fileKind === "code"
              ? `\`\`\`${res.ext.replace(/^\./u, "") || "text"}\n${lineComment}${res.textContent ?? ""}\n\`\`\``
              : res.fileKind === "binary"
                ? `文件 \`${res.name}\`（${formatByteSize(res.sizeBytes)}）为二进制格式，可通过工具栏按钮用系统默认应用打开或在访达中定位。`
                : res.textContent ?? "";

    const existing = activeSession.artifacts.find((a) => a.meta?.filePath === res.absPath);
    await handleSaveArtifact({
      ...(existing ? { id: existing.id } : {}),
      messageId: messageId ?? existing?.messageId ?? null,
      kind,
      title: res.focusLineRange ? `${res.name} #${res.focusLineRange}` : res.name,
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
      patchActiveSession(prev, res.checkpoint.sessionId, (cur) => ({
        ...cur,
        checkpoints: upsertCheckpoint(cur.checkpoints, res.checkpoint),
      })),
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
    return res.connection;
  };

  const handleDeleteConnection = async (id: string) => {
    const res = await callRpc("connections.delete", { id });
    setConnections(res.nextConnections);
    // P-19：后端已原子重绑会话/组合/默认设置，立即刷新前端缓存与草稿模型选择
    const snap = await callRpc("bootstrap.load", {});
    setModelCombos(snap.modelCombos);
    setSettings(snap.settings);
    setSessions(snap.sessions);
    const curId = activeSessionIdRef.current;
    const updatedActive = curId ? snap.sessions.find((s) => s.id === curId) : undefined;
    if (updatedActive) {
      setActiveSession((prev) => withSessionSummary(prev, updatedActive));
      setDraftSelection({
        comboId: updatedActive.comboId ?? null,
        connectionId: updatedActive.connectionId,
        modelId: updatedActive.modelId,
        reasoningEffort: updatedActive.reasoningEffort,
        dualModelEnabled: updatedActive.dualModelEnabled,
        plannerConnectionId: updatedActive.plannerConnectionId,
        plannerModelId: updatedActive.plannerModelId,
        plannerReasoningEffort: updatedActive.plannerReasoningEffort,
        executorConnectionId: updatedActive.executorConnectionId,
        executorModelId: updatedActive.executorModelId,
        executorReasoningEffort: updatedActive.executorReasoningEffort,
      });
    } else if (
      draftSelection.connectionId === id ||
      draftSelection.plannerConnectionId === id ||
      draftSelection.executorConnectionId === id
    ) {
      const defaultCombo =
        snap.settings.defaultDualModelEnabled && snap.settings.defaultComboId
          ? snap.modelCombos.find((c) => c.id === snap.settings.defaultComboId)
          : undefined;
      if (defaultCombo) {
        setDraftSelection(comboDraftSelection(defaultCombo));
      } else {
        const fallbackConn = res.nextConnections.find((c) => c.enabled) ?? res.nextConnections[0];
        const fallbackModel = fallbackConn?.models.find((m) => m.id === fallbackConn.defaultModelId) ?? fallbackConn?.models[0];
        setDraftSelection((prev) => ({
          ...prev,
          comboId: null,
          connectionId: fallbackConn?.id ?? snap.settings.defaultPlannerConnectionId,
          modelId: fallbackModel?.id ?? snap.settings.defaultPlannerModelId,
          reasoningEffort: fallbackModel ? nearestSupportedEffort(fallbackModel.supportedEfforts, prev.reasoningEffort) : prev.reasoningEffort,
          dualModelEnabled: snap.settings.defaultDualModelEnabled,
          plannerConnectionId: snap.settings.defaultPlannerConnectionId,
          plannerModelId: snap.settings.defaultPlannerModelId,
          plannerReasoningEffort: snap.settings.defaultPlannerEffort,
          executorConnectionId: snap.settings.defaultExecutorConnectionId,
          executorModelId: snap.settings.defaultExecutorModelId,
          executorReasoningEffort: snap.settings.defaultExecutorEffort,
        }));
      }
    }
  };

  /** 组合增删后同步组合、设置、会话列表与当前会话摘要；返回更新后的当前会话摘要。 */
  const applyComboMutation = (res: Pick<RpcResult<"combos.save">, "combos" | "settings" | "sessions">) => {
    setModelCombos(res.combos);
    setSettings(res.settings);
    setSessions(res.sessions);
    const updatedActive = activeSessionId ? res.sessions.find((s) => s.id === activeSessionId) : undefined;
    if (updatedActive) setActiveSession((prev) => withSessionSummary(prev, updatedActive));
    return updatedActive;
  };

  const handleSaveCombo = async (input: ModelComboSaveInput): Promise<ModelCombo> => {
    const res = await callRpc("combos.save", input);
    const updatedActive = applyComboMutation(res);
    if (activeSessionId) {
      if (updatedActive?.comboId === res.combo.id) {
        setDraftSelection((prev) => ({ ...prev, ...comboDraftSelection(res.combo) }));
      }
    } else if (draftSelection.comboId === res.combo.id || input.setAsDefault) {
      setDraftSelection((prev) => ({ ...prev, ...comboDraftSelection(res.combo) }));
    }
    return res.combo;
  };

  const handleDeleteCombo = async (id: string) => {
    const res = await callRpc("combos.delete", { id });
    const updatedActive = applyComboMutation(res);
    if (activeSessionId) {
      if (updatedActive && draftSelection.comboId === res.deletedId) {
        setDraftSelection((prev) => ({
          ...prev,
          comboId: updatedActive.comboId ?? null,
          dualModelEnabled: updatedActive.dualModelEnabled,
        }));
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

  const handleSaveCustomCommand = async (input: RpcParams<"commands.save">) => {
    const res = await callRpc("commands.save", input);
    setCustomCommands(res.commands);
  };

  const handleDeleteCustomCommand = async (input: RpcParams<"commands.delete">) => {
    const res = await callRpc("commands.delete", input);
    setCustomCommands(res.commands);
  };

  const handleVoiceTranscribe = async (wavBase64: string) => {
    return callRpc("voice.transcribe", { wavBase64 });
  };

  const gitStatusSeqRef = useRef(0);
  const gitDiffSeqRef = useRef(0);

  useEffect(() => {
    gitStatusSeqRef.current += 1;
    gitDiffSeqRef.current += 1;
  }, [activeSessionId, effectiveWorkspaceDir]);

  const handleRefreshGitStatus = useCallback(async () => {
    const seq = ++gitStatusSeqRef.current;
    const res = await callRpc("git.status", {
      sessionId: activeSessionId,
      workspaceDir: effectiveWorkspaceDir,
    });
    if (seq !== gitStatusSeqRef.current) return;
    setGitStatus(res);
    setGitSelectedPath((prev) =>
      prev && res.files.some((f) => f.relativePath === prev) ? prev : null,
    );
  }, [activeSessionId, effectiveWorkspaceDir]);

  const handleSelectGitFileDiff = async (relativePath: string) => {
    const seq = ++gitDiffSeqRef.current;
    setGitSelectedPath(relativePath);
    const res = await callRpc("git.diff", {
      sessionId: activeSessionId,
      workspaceDir: effectiveWorkspaceDir,
      relativePath,
    });
    if (seq !== gitDiffSeqRef.current) return;
    setGitDiffText(res.diff);
  };

  const handleCommitGitChanges = async (message: string, paths?: string[]) => {
    const res = await callRpc("git.commit", {
      sessionId: activeSessionId,
      workspaceDir: effectiveWorkspaceDir,
      message,
      ...(paths && paths.length > 0 ? { paths } : {}),
    });
    gitStatusSeqRef.current += 1;
    gitDiffSeqRef.current += 1;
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

  const handleSaveRuleOrSkill = async (input: RpcParams<"extensions.saveRuleOrSkill">) => {
    const res = await callRpc("extensions.saveRuleOrSkill", input);
    setSkills(res.skills);
    return res.filePath;
  };

  const handleSaveMcp = async (input: RpcParams<"mcp.save">) => {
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

  const handleRecordTelemetry = useCallback(async (input: InteractionTelemetryInput) => {
    return callRpc("telemetry.record", input);
  }, []);

  const handleQueryTelemetrySummary = useCallback(async (rangeDays = 14) => {
    return callRpc("telemetry.summary", { rangeDays });
  }, []);

  const handleMessageFeedback = useCallback(
    async (messageId: string, vote: "up" | "down") => {
      const sid = activeSession?.summary.id;
      const current = activeSession?.messages.find((m) => m.id === messageId)?.feedback ?? null;
      const clear = current === vote;
      const res = await callRpc("telemetry.record", {
        eventType: vote === "up" ? "feedback_up" : "feedback_down",
        sessionId: sid ?? null,
        messageId,
        detail: clear ? { clear: true } : {},
      });
      const nextFeedback = res.feedback !== undefined ? res.feedback : clear ? null : vote;
      if (!sid) return;
      setActiveSession((prev) =>
        patchActiveSession(prev, sid, (cur) => ({
          ...cur,
          messages: cur.messages.map((m) =>
            m.id === messageId ? { ...m, feedback: nextFeedback } : m,
          ),
          allMessages: cur.allMessages.map((m) =>
            m.id === messageId ? { ...m, feedback: nextFeedback } : m,
          ),
        })),
      );
    },
    [activeSession, setActiveSession],
  );

  useEffect(() => {
    if (!ready || mainSurface !== "extensions") return;
    void refreshExtensions(effectiveWorkspaceDir);
  }, [ready, mainSurface, effectiveWorkspaceDir, refreshExtensions]);

  return {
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
  };
}
