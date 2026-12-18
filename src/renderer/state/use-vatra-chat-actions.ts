import { useCallback } from "react";
import type React from "react";
import type {
  AppSettings,
  ChatAttachment,
  DraftModelConfig,
  PermissionMode,
  SessionDetail,
  SessionSummary,
  WorkflowMode,
} from "../../shared/protocol";
import { parseCompactCommand } from "../../shared/path-utils";
import { callRpc } from "../lib/desktop-api";
import { replaceSessionSummary } from "./session-stream-reducer";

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

interface UseVatraChatActionsParams {
  activeSession: SessionDetail | null;
  activeSessionId: string | null;
  setActiveSession: React.Dispatch<React.SetStateAction<SessionDetail | null>>;
  setSessions: React.Dispatch<React.SetStateAction<SessionSummary[]>>;
  setSettings: React.Dispatch<React.SetStateAction<AppSettings>>;
  setAttachmentBusy: React.Dispatch<React.SetStateAction<boolean>>;
  setDraftAttachments: React.Dispatch<React.SetStateAction<ChatAttachment[]>>;
  draftText: string;
  draftSelection: DraftModelConfig;
  draftPermissionMode: PermissionMode;
  draftWorkflowMode: WorkflowMode;
  setDraftWorkflowMode: React.Dispatch<React.SetStateAction<WorkflowMode>>;
  draftTimerRef: React.MutableRefObject<number | null>;
  latestDraftRef: React.MutableRefObject<{ sessionId: string | null; text: string }>;
  handleDraftChange: (nextText: string) => void;
  onCompactSession?: (focusHint?: string) => Promise<void>;
}

export function useVatraChatActions({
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
  onCompactSession,
}: UseVatraChatActionsParams) {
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
    const compactCmd = parseCompactCommand(content);
    if (compactCmd.isCompact) {
      if (draftTimerRef.current !== null) {
        window.clearTimeout(draftTimerRef.current);
        draftTimerRef.current = null;
      }
      if (activeSession?.summary.id) {
        await callRpc("sessions.saveDraft", { sessionId: activeSession.summary.id, draftText: "" });
        latestDraftRef.current = { sessionId: activeSession.summary.id, text: "" };
      } else {
        await callRpc("sessions.saveDraft", { sessionId: null, draftText: "" });
        latestDraftRef.current = { sessionId: null, text: "" };
      }
      await onCompactSession?.(compactCmd.focusHint);
      return;
    }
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
    // 请求期间用户可能已切到别的会话：只在仍是同一会话时整体替换
    setActiveSession((prev) => (prev && prev.summary.id === updatedDetail.summary.id ? updatedDetail : prev));
    setSessions((prev) => replaceSessionSummary(prev, updatedDetail.summary));
  };

  const handleResumeInterrupted = async (assistantMessageId: string) => {
    if (!activeSession) return;
    await callRpc("chat.resumeInterrupted", {
      sessionId: activeSession.summary.id,
      assistantMessageId,
    });
  };

  return {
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
  };
}
