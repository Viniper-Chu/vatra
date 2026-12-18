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
  McpTransport,
  ModelCombo,
  ModelComboSaveInput,
  OcrRepairTargetWriteback,
  SessionDetail,
  SessionSearchHit,
  SessionSummary,
  AppSettings,
  DraftModelConfig,
  MainSurface,
  UserQuestionAnswer,
  WorkbenchArtifact,
  WorkbenchArtifactMeta,
  WorkbenchTab,
  WorkflowMode,
} from "../../shared/protocol";
import { callRpc } from "../lib/desktop-api";
import { upsertArtifact, upsertCheckpoint, upsertSessionSummary } from "./session-stream-reducer";
import { errorMessage } from "../../shared/errors";

export interface CompactFeedbackState {
  busy: boolean;
  text: string;
  isError?: boolean;
}

export interface UseVatraDomainActionsParams {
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
    showCompactNotice({ busy: true, text: "正在压缩对话上下文…" });
    try {
      const res = await callRpc("chat.compact", {
        sessionId: activeSession.summary.id,
        ...(focusHint?.trim() ? { focusHint: focusHint.trim() } : {}),
      });
      setActiveSession(res.session);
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

  const handleExportSessionMarkdown = async (sessionId: string) => {
    const res = await callRpc("sessions.exportMarkdown", { sessionId });
    if (activeSession?.summary.id !== sessionId) {
      await onSelectSession(sessionId);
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
      await onSelectSession(sessionId);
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
                ? `文件 \`${res.name}\`（${Math.max(1, Math.round(res.sizeBytes / 1024))} KB）为二进制格式，可通过工具栏按钮用系统默认应用打开或在访达中定位。`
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
    return res.connection;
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

  const handleRecordTelemetry = useCallback(async (input: InteractionTelemetryInput) => {
    return callRpc("telemetry.record", input);
  }, []);

  const handleQueryTelemetrySummary = useCallback(async (rangeDays = 14) => {
    return callRpc("telemetry.summary", { rangeDays });
  }, []);

  const handleMessageFeedback = useCallback(
    async (messageId: string, vote: "up" | "down") => {
      const current = activeSession?.messages.find((m) => m.id === messageId)?.feedback ?? null;
      const clear = current === vote;
      const res = await callRpc("telemetry.record", {
        eventType: vote === "up" ? "feedback_up" : "feedback_down",
        sessionId: activeSession?.summary.id ?? null,
        messageId,
        detail: clear ? { clear: true } : {},
      });
      const nextFeedback = res.feedback !== undefined ? res.feedback : clear ? null : vote;
      setActiveSession((prev) =>
        prev
          ? {
              ...prev,
              messages: prev.messages.map((m) =>
                m.id === messageId ? { ...m, feedback: nextFeedback } : m,
              ),
              allMessages: prev.allMessages.map((m) =>
                m.id === messageId ? { ...m, feedback: nextFeedback } : m,
              ),
            }
          : null,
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
