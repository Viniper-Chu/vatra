import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { BranchSiblingInfo } from "../../shared/branch-tree";
import { baseFileName, fileExtBadge, isImagePath, safeJsonParseObj, shortenDisplayPath } from "../../shared/path-utils";
import type { ApprovalDecision, ChatMessage, InteractionTelemetryInput, PendingToolApproval, PendingUserQuestion, UserQuestionAnswer, WorkbenchArtifact, WorkspaceCheckpoint } from "../../shared/protocol";
import { renderMarkdownHtml } from "../lib/markdown";
import { AskUserQuestionCard, CompletedQuestionStrip } from "./AskUserQuestionCard";
import { AssistantTurnFooter } from "./chat/AssistantTurnFooter";
import { splitMessageForInterleaving } from "../../shared/turn-stream-split";
import { InterleavedTurnStream } from "./chat/InterleavedTurnStream";
import { TurnChangesReviewBar } from "./chat/TurnChangesReviewBar";
import { BlindVerificationsBlock, UserMessageItem } from "./chat/UserAndBlindBlocks";
import { ApprovalCard, CheckpointBar, extractSelectionWithLatex, resolveDeliverableImageUrl } from "./chat/ToolCallsTimeline";
import { openContextMenu, type ContextMenuItem } from "./ContextMenu";
import { DerivativeFieldCanvas, STARTER_DERIVATIVE_PROMPT } from "./DerivativeFieldCanvas";
import { HoverScrollLabel } from "./HoverScrollLabel";
import { ArrowRightMiniIcon, AsymmetricInfinityMark, BlindVerifyIcon, ChevronIcon, CloseIcon, CompassPlanIcon, CopyIcon, ExternalOpenIcon, FilePdfIcon, FileTextIcon, FolderOpenIcon, ImageFileIcon, MathCurveIcon, OpenInPanelIcon, QuoteAskIcon, RefreshIcon, VatraMark, ZoomExpandIcon } from "./Icons";

interface MessageListProps {
  messages: ChatMessage[];
  branchByMessageId: Record<string, BranchSiblingInfo>;
  checkpoints: WorkspaceCheckpoint[];
  artifacts: WorkbenchArtifact[];
  workspaceDir?: string | null;
  userAvatarDataUrl?: string | null;
  contextSummary?: string | null;
  pendingApproval: PendingToolApproval | null;
  pendingQuestion: PendingUserQuestion | null;
  modelLabel?: string;
  isRunning: boolean;
  onRegenerate: (assistantMessageId: string) => Promise<void>;
  onBlindVerify: (assistantMessageId: string) => Promise<void>;
  onEditAndResend: (userMessageId: string, newContent: string) => Promise<void>;
  onSwitchBranch: (targetMessageId: string) => Promise<void>;
  onResumeInterrupted: (assistantMessageId: string) => Promise<void>;
  onRespondApproval: (approvalId: string, decision: ApprovalDecision, feedback?: string) => Promise<void>;
  onRespondQuestion: (
    questionRequestId: string,
    answers: UserQuestionAnswer[],
    skipped?: boolean,
  ) => Promise<void>;
  onOpenArtifact: (artifact: WorkbenchArtifact) => void;
  onApprovePlan: (artifactId: string) => Promise<void>;
  onSaveCodeToWorkbench: (code: string, lang: string, messageId: string) => Promise<void>;
  onFileAction: (filePath: string, action: "preview" | "open" | "reveal", messageId?: string) => Promise<void>;
  onResolveImagePreview?: (filePath: string) => Promise<string | null>;
  onPreviewCheckpoint: (checkpointId: string) => Promise<void>;
  onRestoreCheckpoint: (checkpointId: string) => Promise<void>;
  onOpenWorkbenchDiff: () => void;
  onMessageFeedback: (messageId: string, vote: "up" | "down") => Promise<void>;
  onRecordTelemetry: (input: InteractionTelemetryInput) => Promise<unknown>;
  onQuoteSelection: (quotedText: string) => void;
  onExportSessionPdf?: () => Promise<void>;
  onFillStarterPrompt?: (promptText: string) => void;
  onSelectSession?: (sessionId: string) => void;
}


const EMPTY_CHECKPOINTS: WorkspaceCheckpoint[] = [];
const EMPTY_ARTIFACTS: WorkbenchArtifact[] = [];

function useLatestCallback<T extends (...args: never[]) => unknown>(fn: T): T {
  const ref = useRef(fn);
  ref.current = fn;
  return useCallback(((...args: never[]) => ref.current(...args)) as T, []);
}

const AssistantMessageItem: React.FC<{
  message: ChatMessage;
  userImageCount?: number;
  branchInfo?: BranchSiblingInfo;
  messageCheckpoints: WorkspaceCheckpoint[];
  messageArtifacts: WorkbenchArtifact[];
  workspaceDir?: string | null;
  pendingApproval: PendingToolApproval | null;
  pendingQuestion: PendingUserQuestion | null;
  isLastAssistant: boolean;
  isRunning: boolean;
  onRegenerate: (assistantMessageId: string) => Promise<void>;
  onBlindVerify: (assistantMessageId: string) => Promise<void>;
  onSwitchBranch: (targetMessageId: string) => Promise<void>;
  onResumeInterrupted: (assistantMessageId: string) => Promise<void>;
  onRespondApproval: (approvalId: string, decision: ApprovalDecision, feedback?: string) => Promise<void>;
  onRespondQuestion: (
    questionRequestId: string,
    answers: UserQuestionAnswer[],
    skipped?: boolean,
  ) => Promise<void>;
  onOpenArtifact: (artifact: WorkbenchArtifact) => void;
  onApprovePlan: (artifactId: string) => Promise<void>;
  onSaveCodeToWorkbench: (code: string, lang: string, messageId: string) => Promise<void>;
  onFileAction: (filePath: string, action: "preview" | "open" | "reveal", messageId?: string) => Promise<void>;
  onResolveImagePreview?: (filePath: string) => Promise<string | null>;
  onOpenLightbox: (img: { src: string; alt: string; localFile?: string }) => void;
  onPreviewCheckpoint: (checkpointId: string) => Promise<void>;
  onRestoreCheckpoint: (checkpointId: string) => Promise<void>;
  onOpenWorkbenchDiff: () => void;
  onMessageFeedback: (messageId: string, vote: "up" | "down") => Promise<void>;
  onRecordTelemetry: (input: InteractionTelemetryInput) => Promise<unknown>;
  onQuoteSelection: (quotedText: string) => void;
  onExportSessionPdf?: () => Promise<void>;
  onSelectSession?: (sessionId: string) => void;
}> = ({
  message,
  userImageCount = 0,
  branchInfo,
  messageCheckpoints,
  messageArtifacts,
  workspaceDir,
  pendingApproval,
  pendingQuestion,
  isLastAssistant,
  isRunning,
  onRegenerate,
  onBlindVerify,
  onSwitchBranch,
  onResumeInterrupted,
  onRespondApproval,
  onRespondQuestion,
  onOpenArtifact,
  onApprovePlan,
  onSaveCodeToWorkbench,
  onFileAction,
  onResolveImagePreview,
  onOpenLightbox,
  onPreviewCheckpoint,
  onRestoreCheckpoint,
  onOpenWorkbenchDiff,
  onMessageFeedback,
  onRecordTelemetry,
  onQuoteSelection,
  onExportSessionPdf,
  onSelectSession,
}) => {
  const [copiedReply, setCopiedReply] = useState(false);
  const [blindTriggering, setBlindTriggering] = useState(false);
  const isMsgStreaming = message.status === "streaming";
  const [processOpen, setProcessOpen] = useState<boolean>(() => isMsgStreaming);
  const wasMsgStreamingRef = useRef<boolean>(isMsgStreaming);
  const [resolvedThumbMap, setResolvedThumbMap] = useState<Record<string, string>>({});
  const proseRef = useRef<HTMLDivElement>(null);
  const msgRootRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const was = wasMsgStreamingRef.current;
    wasMsgStreamingRef.current = isMsgStreaming;
    if (!was && isMsgStreaming) {
      setProcessOpen(true);
    } else if (was && !isMsgStreaming) {
      setProcessOpen(false);
    }
  }, [isMsgStreaming]);

  const streamSplit = useMemo(() => splitMessageForInterleaving(message), [message]);
  const renderedHtml = useMemo(
    () => renderMarkdownHtml(streamSplit.concludingMarkdown, { workspaceDir }),
    [streamSplit.concludingMarkdown, workspaceDir],
  );
  const fileModInfo = useMemo(() => {
    let lastTs: number | null = null;
    for (const cp of messageCheckpoints) {
      if (cp.files.length > 0) {
        lastTs = Math.max(lastTs ?? 0, cp.createdAt);
      }
    }
    for (const tc of message.toolCalls ?? []) {
      if (
        tc.status === "completed" &&
        (tc.name === "write_file" || tc.name === "edit_file" || Boolean(tc.diffStat))
      ) {
        lastTs = Math.max(lastTs ?? 0, tc.endedAt ?? message.updatedAt);
      }
    }
    return {
      hasFileModifications: lastTs !== null,
      lastModifiedAt: lastTs,
    };
  }, [messageCheckpoints, message.toolCalls, message.updatedAt]);

  // 汇总本轮助手产出或修改的工作区图片与文件（仅在完全输出结束后计算，并与 TurnChangesReviewBar 去重）
  const deliverables = useMemo(() => {
    if (isMsgStreaming) return [];
    const seen = new Set<string>();
    const list: Array<{ path: string; isImage: boolean }> = [];
    const pushPath = (rawPath: string) => {
      const clean = rawPath.trim();
      if (!clean || seen.has(clean)) return;
      seen.add(clean);
      list.push({ path: clean, isImage: isImagePath(clean) });
    };
    for (const cp of messageCheckpoints) {
      for (const f of cp.files) {
        if (f.action !== "deleted") pushPath(f.relativePath);
      }
    }
    for (const tc of message.toolCalls ?? []) {
      if (
        (tc.name === "write_file" || tc.name === "edit_file" || tc.name === "office_document_tool") &&
        tc.status === "completed"
      ) {
        try {
          const parsed = JSON.parse(tc.argsJson || "{}") as { path?: unknown; outputPath?: unknown };
          const targetPath =
            typeof parsed.path === "string"
              ? parsed.path
              : typeof parsed.outputPath === "string"
                ? parsed.outputPath
                : tc.filePath;
          if (typeof targetPath === "string" && targetPath.trim()) pushPath(targetPath);
        } catch {
          if (tc.filePath) pushPath(tc.filePath);
        }
      }
    }
    return list;
  }, [isMsgStreaming, messageCheckpoints, message.toolCalls]);

  const deliverableImages = useMemo(
    () => (isMsgStreaming ? [] : deliverables.filter((d) => d.isImage)),
    [isMsgStreaming, deliverables],
  );
  const deliverableFiles = useMemo(() => {
    if (isMsgStreaming) return [];
    const coveredByReviewBar = new Set<string>();
    for (const cp of messageCheckpoints) {
      for (const f of cp.files) {
        coveredByReviewBar.add(f.relativePath);
      }
    }
    for (const tc of message.toolCalls ?? []) {
      if (tc.status !== "completed") continue;
      if (tc.name !== "write_file" && tc.name !== "edit_file") continue;
      const args = safeJsonParseObj(tc.argsJson);
      const rawPath = tc.filePath || (typeof args.path === "string" ? args.path : "");
      if (rawPath) coveredByReviewBar.add(rawPath);
    }
    return deliverables.filter((d) => !d.isImage && !coveredByReviewBar.has(d.path));
  }, [isMsgStreaming, deliverables, messageCheckpoints, message.toolCalls]);

  useEffect(() => {
    if (!onResolveImagePreview || deliverableImages.length === 0) return;
    let cancelled = false;
    for (const imgItem of deliverableImages) {
      if (resolvedThumbMap[imgItem.path]) continue;
      void onResolveImagePreview(imgItem.path)
        .then((url) => {
          if (!cancelled && url) {
            setResolvedThumbMap((prev) => (prev[imgItem.path] ? prev : { ...prev, [imgItem.path]: url }));
          }
        })
        .catch(() => undefined);
    }
    return () => {
      cancelled = true;
    };
  }, [deliverableImages, onResolveImagePreview, resolvedThumbMap]);

  const handleCopyReply = async () => {
    await navigator.clipboard.writeText(streamSplit.concludingMarkdown || message.content);
    setCopiedReply(true);
    window.setTimeout(() => setCopiedReply(false), 1500);
  };

  const handleProseClick = async (e: React.MouseEvent<HTMLDivElement>) => {
    const el = e.target as HTMLElement | null;
    const revealTarget = el?.closest<HTMLButtonElement>("[data-reveal-file]");
    if (revealTarget) {
      e.preventDefault();
      e.stopPropagation();
      const fp = revealTarget.getAttribute("data-reveal-file");
      if (fp) await onFileAction(fp, "reveal", message.id);
      return;
    }

    const zoomTarget = el?.closest<HTMLElement>("[data-zoom-src]");
    if (zoomTarget) {
      e.preventDefault();
      const src = zoomTarget.getAttribute("data-zoom-src") ?? "";
      const alt = zoomTarget.getAttribute("data-zoom-alt") ?? "";
      const localFile = zoomTarget.getAttribute("data-local-file") ?? undefined;
      if (src) {
        onOpenLightbox({ src, alt, localFile });
        if (localFile && onResolveImagePreview && !src.startsWith("data:")) {
          void onResolveImagePreview(localFile).then((dataUrl) => {
            if (dataUrl) onOpenLightbox({ src: dataUrl, alt, localFile });
          }).catch(() => undefined);
        }
      }
      return;
    }

    const fileLinkTarget = el?.closest<HTMLAnchorElement>("a[data-local-file]");
    if (fileLinkTarget) {
      e.preventDefault();
      const fp = fileLinkTarget.getAttribute("data-local-file");
      if (fp) {
        const jumpAction: "preview" | "open" | "reveal" =
          e.metaKey || e.ctrlKey ? "open" : e.altKey ? "reveal" : "preview";
        void onRecordTelemetry({
          eventType: "file_link_jump",
          sessionId: message.sessionId,
          messageId: message.id,
          detail: { action: jumpAction, filePath: fp },
        }).catch(() => undefined);
        await onFileAction(fp, jumpAction, message.id);
      }
      return;
    }

    const wbTarget = el?.closest<HTMLButtonElement>("[data-open-workbench]");
    if (wbTarget) {
      const code = wbTarget.getAttribute("data-open-workbench") ?? "";
      const lang = wbTarget.getAttribute("data-code-lang") ?? "markdown";
      await onSaveCodeToWorkbench(code, lang, message.id);
      return;
    }
    const target = el?.closest<HTMLButtonElement>("[data-copy-code]");
    if (!target) return;
    const code = target.getAttribute("data-copy-code") ?? "";
    await navigator.clipboard.writeText(code);
    const oldHtml = target.innerHTML;
    target.innerHTML =
      '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M5 13l4 4L19 7"/></svg>';
    window.setTimeout(() => {
      if (target.isConnected) target.innerHTML = oldHtml;
    }, 1500);
  };

  const handleProseImageError = (e: React.SyntheticEvent<HTMLDivElement>) => {
    const target = e.target as HTMLElement | null;
    if (!(target instanceof HTMLImageElement)) return;
    const localFile = target.getAttribute("data-local-file");
    if (!localFile || target.dataset.fallbackTried === "1" || !onResolveImagePreview) return;
    target.dataset.fallbackTried = "1";
    void onResolveImagePreview(localFile)
      .then((dataUrl) => {
        if (dataUrl && target.isConnected) {
          target.src = dataUrl;
          target.setAttribute("data-zoom-src", dataUrl);
        }
      })
      .catch(() => undefined);
  };

  const hasRunningBlind =
    blindTriggering || Boolean(message.blindVerifications?.some((b) => b.status === "running"));

  const showApprovalHere = pendingApproval && pendingApproval.messageId === message.id;
  const showQuestionHere = pendingQuestion && pendingQuestion.messageId === message.id;

  const handleAssistantContextMenu = (e: React.MouseEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.stopPropagation();
    const target = e.target as HTMLElement | null;
    const items: ContextMenuItem[] = [];

    // 1. 命中的代码块上下文
    const codeWrap = target?.closest<HTMLElement>(".v-code-wrap");
    if (codeWrap) {
      const wbBtn = codeWrap.querySelector<HTMLButtonElement>("[data-open-workbench]");
      const copyBtn = codeWrap.querySelector<HTMLButtonElement>("[data-copy-code]");
      const rawCode =
        wbBtn?.getAttribute("data-open-workbench") ??
        copyBtn?.getAttribute("data-copy-code") ??
        codeWrap.querySelector("pre")?.textContent ??
        "";
      const codeLang = wbBtn?.getAttribute("data-code-lang") ?? "code";
      if (rawCode) {
        items.push(
          {
            id: "a-code-copy",
            label: "复制代码块",
            icon: <CopyIcon size={13} />,
            onSelect: () => navigator.clipboard.writeText(rawCode),
          },
          {
            id: "a-code-wb",
            label: "发送到工作台预览",
            icon: <OpenInPanelIcon size={13} />,
            onSelect: () => onSaveCodeToWorkbench(rawCode, codeLang, message.id),
          },
          { id: "a-sep-code", separator: true },
        );
      }
    }

    // 2. 命中的本地文件 / 交付图片或文件卡片上下文
    const localEl = target?.closest<HTMLElement>("[data-local-file]");
    const localCard = target?.closest<HTMLElement>("[data-deliverable-path]");
    const targetFile = localEl?.getAttribute("data-local-file") || localCard?.getAttribute("data-deliverable-path");
    if (targetFile) {
      items.push(
        {
          id: "a-file-preview",
          label: "在右侧工作台预览",
          icon: <OpenInPanelIcon size={13} />,
          onSelect: () => onFileAction(targetFile, "preview", message.id),
        },
        {
          id: "a-file-open",
          label: "用系统默认应用打开",
          icon: <ExternalOpenIcon size={13} />,
          onSelect: () => onFileAction(targetFile, "open", message.id),
        },
        {
          id: "a-file-reveal",
          label: "在访达中显示",
          icon: <FolderOpenIcon size={13} />,
          onSelect: () => onFileAction(targetFile, "reveal", message.id),
        },
        {
          id: "a-file-copy-path",
          label: "复制文件路径",
          icon: <CopyIcon size={13} />,
          onSelect: () => navigator.clipboard.writeText(targetFile),
        },
        { id: "a-sep-file", separator: true },
      );
    }

    // 3. 选中文本或 KaTeX 公式选区
    const extracted = msgRootRef.current ? extractSelectionWithLatex(msgRootRef.current) : null;
    const plainSel = window.getSelection()?.toString().trim() ?? "";
    const selText = extracted?.text || plainSel;
    if (selText && selText.length >= 1) {
      items.push(
        {
          id: "a-sel-quote",
          label: "引用选中内容追问",
          icon: <QuoteAskIcon size={13} />,
          onSelect: () => {
            onQuoteSelection(selText);
            window.getSelection()?.removeAllRanges();
          },
        },
        {
          id: "a-sel-copy",
          label: extracted ? "复制选中内容（保留 LaTeX 公式）" : "复制选中文本",
          icon: <CopyIcon size={13} />,
          onSelect: () => navigator.clipboard.writeText(selText),
        },
        { id: "a-sep-sel", separator: true },
      );
    }

    // 4. 整条助手回答通用操作
    if (message.content) {
      items.push({
        id: "a-copy-md",
        label: "复制回答（Markdown 原文）",
        icon: <CopyIcon size={13} />,
        onSelect: () => handleCopyReply(),
      });
      if (proseRef.current?.innerText) {
        items.push({
          id: "a-copy-plain",
          label: "复制纯文本内容",
          icon: <FileTextIcon size={13} />,
          onSelect: () => navigator.clipboard.writeText(proseRef.current?.innerText ?? message.content),
        });
      }
      if (onExportSessionPdf) {
        items.push({
          id: "a-export-pdf",
          label: "导出整段对话为精排 PDF",
          icon: <FilePdfIcon size={13} />,
          onSelect: () => void onExportSessionPdf(),
        });
      }
      items.push({
        id: "a-blind-verify",
        label: hasRunningBlind ? "正在盲算复核…" : "独立盲算复核",
        icon: <BlindVerifyIcon size={13} />,
        disabled: isRunning || hasRunningBlind,
        onSelect: () => onBlindVerify(message.id),
      });
    }

    if (isLastAssistant && message.status !== "streaming" && message.status !== "interrupted") {
      items.push({
        id: "a-regen",
        label: "重新生成回答",
        icon: <RefreshIcon size={13} />,
        disabled: isRunning,
        onSelect: () => onRegenerate(message.id),
      });
    }

    openContextMenu(e.clientX, e.clientY, items);
  };

  return (
    <div ref={msgRootRef} className="v-msg-assistant" onContextMenu={handleAssistantContextMenu}>
      <InterleavedTurnStream
        message={message}
        workspaceDir={workspaceDir}
        userImageCount={userImageCount}
        split={streamSplit}
        processOpen={processOpen}
        onToggleProcess={() => setProcessOpen((v) => !v)}
        onFileAction={(filePath, action) => onFileAction(filePath, action, message.id)}
        onRecordTelemetry={(input) => {
          void onRecordTelemetry(input).catch(() => undefined);
        }}
        onSelectSession={onSelectSession}
      />

      <CompletedQuestionStrip records={message.questionRecords ?? []} />

      {showApprovalHere ? (
        <ApprovalCard approval={pendingApproval} onRespond={onRespondApproval} />
      ) : null}

      {showQuestionHere ? (
        <AskUserQuestionCard question={pendingQuestion} onRespond={onRespondQuestion} />
      ) : null}

      {streamSplit.concludingMarkdown ? (
        <div
          ref={proseRef}
          className={message.status === "streaming" ? "v-prose v-final-output v-prose-streaming" : "v-prose v-final-output"}
          data-after-process={
            processOpen && (userImageCount > 0 || streamSplit.hasProcessContent) ? "true" : "false"
          }
          onClick={(e) => void handleProseClick(e)}
          onErrorCapture={handleProseImageError}
          dangerouslySetInnerHTML={{ __html: renderedHtml }}
        />
      ) : message.status === "streaming" &&
        userImageCount === 0 &&
        !streamSplit.hasProcessContent &&
        !showApprovalHere &&
        !showQuestionHere ? (
        <div className="v-waiting-inline">
          <AsymmetricInfinityMark size={18} active />
          <span className="v-shimmer-text">正在组织回答</span>
        </div>
      ) : !isMsgStreaming &&
        streamSplit.hasProcessContent &&
        message.status !== "error" &&
        message.status !== "interrupted" ? (
        <div className="v-final-empty-note">
          {message.status === "stopped"
            ? "生成已停止，展开上方过程栏可查看已执行步骤。"
            : "已执行完成，展开上方「用时」可查看过程详情。"}
        </div>
      ) : null}

      {deliverableImages.length > 0 ? (
        <div className="v-deliverable-gallery">
          {deliverableImages.map((imgItem) => {
            const imgSrc = resolvedThumbMap[imgItem.path] || resolveDeliverableImageUrl(imgItem.path, workspaceDir);
            const fname = baseFileName(imgItem.path);
            return (
              <div key={imgItem.path} className="v-deliverable-img-card" data-deliverable-path={imgItem.path}>
                <button
                  type="button"
                  className="v-deliverable-img-thumb-btn"
                  title={`点击放大预览图片：${imgItem.path}`}
                  onClick={() =>
                    onOpenLightbox({ src: imgSrc, alt: fname, localFile: imgItem.path })
                  }
                >
                  <img src={imgSrc} alt={fname} className="v-deliverable-thumb" />
                  <span className="v-deliverable-zoom-badge">
                    <ZoomExpandIcon size={12} />
                  </span>
                </button>
                <div className="v-deliverable-img-foot">
                  <span className="v-deliverable-name" title={imgItem.path}>
                    <ImageFileIcon size={12} />
                    <HoverScrollLabel text={fname} title={imgItem.path} />
                  </span>
                  <div className="v-deliverable-btns">
                    <button
                      type="button"
                      className="v-ghost-btn v-icon-btn"
                      style={{ width: 22, height: 22 }}
                      title="在右侧工作台预览"
                      aria-label="在工作台预览"
                      onClick={() => void onFileAction(imgItem.path, "preview", message.id)}
                    >
                      <OpenInPanelIcon size={12} />
                    </button>
                    <button
                      type="button"
                      className="v-ghost-btn v-icon-btn"
                      style={{ width: 22, height: 22 }}
                      title="在访达中显示"
                      aria-label="在访达中显示"
                      onClick={() => void onFileAction(imgItem.path, "reveal", message.id)}
                    >
                      <FolderOpenIcon size={12} />
                    </button>
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      ) : null}

      {deliverableFiles.length > 0 ? (
        <div className="v-deliverable-files">
          {deliverableFiles.map((fileItem) => {
            const fname = baseFileName(fileItem.path);
            return (
              <div key={fileItem.path} className="v-deliverable-file-card" data-deliverable-path={fileItem.path}>
                <button
                  type="button"
                  className="v-ghost-btn v-deliverable-file-main"
                  title={`在工作台预览：${fileItem.path}`}
                  onClick={() => void onFileAction(fileItem.path, "preview", message.id)}
                >
                  <span className="v-attach-badge v-tabular">{fileExtBadge(fileItem.path)}</span>
                  <HoverScrollLabel className="v-deliverable-file-title" text={fname} title={`在工作台预览：${fileItem.path}`} />
                  <HoverScrollLabel className="v-deliverable-file-sub" text={shortenDisplayPath(fileItem.path, workspaceDir)} />
                </button>
                <div className="v-deliverable-btns">
                  <button
                    type="button"
                    className="v-ghost-btn v-icon-btn"
                    style={{ width: 24, height: 24 }}
                    title="默认应用打开"
                    aria-label="默认应用打开"
                    onClick={() => void onFileAction(fileItem.path, "open", message.id)}
                  >
                    <ExternalOpenIcon size={12} />
                  </button>
                  <button
                    type="button"
                    className="v-ghost-btn v-icon-btn"
                    style={{ width: 24, height: 24 }}
                    title="在访达中显示"
                    aria-label="在访达中显示"
                    onClick={() => void onFileAction(fileItem.path, "reveal", message.id)}
                  >
                    <FolderOpenIcon size={12} />
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      ) : null}

      {messageArtifacts.length > 0 ? (
        <div className="v-artifact-cards">
          {messageArtifacts.map((art) => (
            <div key={art.id} className="v-artifact-card">
              <button
                type="button"
                className="v-ghost-btn v-artifact-open-btn"
                onClick={() => onOpenArtifact(art)}
              >
                {art.kind === "plan" ? (
                  <CompassPlanIcon size={13} />
                ) : art.kind === "math-canvas" ? (
                  <MathCurveIcon size={13} />
                ) : (
                  <FileTextIcon size={13} />
                )}
                <HoverScrollLabel className="v-artifact-title" text={art.title} />
                <span className="v-artifact-kind-tag">
                  {art.kind === "plan"
                    ? art.meta?.approvalStatus === "awaiting_approval"
                      ? "待批准执行"
                      : art.meta?.approvalStatus === "incomplete"
                        ? "未确认完成"
                        : art.meta?.approvalStatus === "approved"
                          ? "执行中"
                          : art.meta?.approvalStatus === "completed"
                            ? "已完成"
                            : "计划"
                    : art.kind === "math-canvas"
                      ? "导数画板"
                      : art.kind === "svg"
                        ? "矢量图形"
                        : art.kind === "latex"
                          ? "LaTeX"
                          : art.kind === "doc-bundle"
                            ? "双版讲义"
                            : art.kind === "ocr-repair"
                              ? "对照修复"
                              : "工作台"}
                </span>
                <OpenInPanelIcon size={12} />
              </button>

              {art.kind === "plan" && art.meta?.approvalStatus === "awaiting_approval" ? (
                <button
                  type="button"
                  className="v-primary-btn"
                  style={{ padding: "4px 11px", fontSize: 12 }}
                  disabled={isRunning}
                  onClick={() => void onApprovePlan(art.id)}
                >
                  批准执行
                </button>
              ) : null}
            </div>
          ))}
        </div>
      ) : null}

      {!isMsgStreaming ? (
        <TurnChangesReviewBar
          message={message}
          messageCheckpoints={messageCheckpoints}
          isRunning={isRunning}
          onPreviewCheckpoint={onPreviewCheckpoint}
          onRestoreCheckpoint={onRestoreCheckpoint}
          onOpenWorkbenchDiff={onOpenWorkbenchDiff}
          onFileAction={(filePath, action) => onFileAction(filePath, action, message.id)}
          onRecordTelemetry={(input) => {
            void onRecordTelemetry(input).catch(() => undefined);
          }}
        />
      ) : null}

      {(message.blindVerifications?.length ?? 0) > 0 ? (
        <BlindVerificationsBlock records={message.blindVerifications!} />
      ) : null}

      {message.status === "error" && message.errorText ? (
        <div className="v-msg-error">{message.errorText}</div>
      ) : null}

      {message.status === "interrupted" ? (
        <div className="v-interrupted-bar">
          <span>上次退出前未完成生成</span>
          <button
            type="button"
            className="v-ghost-btn v-interrupted-btn"
            disabled={isRunning}
            onClick={() => void onResumeInterrupted(message.id)}
          >
            继续生成
          </button>
        </div>
      ) : null}

      <AssistantTurnFooter
        message={message}
        branchInfo={branchInfo}
        hasFileModifications={fileModInfo.hasFileModifications}
        lastModifiedAt={fileModInfo.lastModifiedAt}
        isLastAssistant={isLastAssistant}
        isRunning={isRunning}
        copiedReply={copiedReply}
        hasRunningBlind={hasRunningBlind}
        onCopyReply={handleCopyReply}
        onBlindVerify={async () => {
          setBlindTriggering(true);
          try {
            await onBlindVerify(message.id);
          } finally {
            setBlindTriggering(false);
          }
        }}
        onRegenerate={onRegenerate}
        onSwitchBranch={onSwitchBranch}
        onFeedback={(vote) => onMessageFeedback(message.id, vote)}
      />
    </div>
  );
};

const MemoAssistantMessageItem = React.memo(AssistantMessageItem);

export const MessageList: React.FC<MessageListProps> = ({
  messages,
  branchByMessageId,
  checkpoints,
  artifacts,
  workspaceDir,
  userAvatarDataUrl,
  contextSummary,
  pendingApproval,
  pendingQuestion,
  modelLabel,
  isRunning,
  onRegenerate,
  onBlindVerify,
  onEditAndResend,
  onSwitchBranch,
  onResumeInterrupted,
  onRespondApproval,
  onRespondQuestion,
  onOpenArtifact,
  onApprovePlan,
  onSaveCodeToWorkbench,
  onFileAction,
  onResolveImagePreview,
  onPreviewCheckpoint,
  onRestoreCheckpoint,
  onOpenWorkbenchDiff,
  onMessageFeedback,
  onRecordTelemetry,
  onQuoteSelection,
  onExportSessionPdf,
  onFillStarterPrompt,
  onSelectSession,
}) => {
  const areaRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const levelSliderRef = useRef<HTMLInputElement>(null);
  const stickToBottomRef = useRef(true);
  const [activeTurnIdx, setActiveTurnIdx] = useState(0);
  const [selectionBubble, setSelectionBubble] = useState<{
    text: string;
    x: number;
    y: number;
  } | null>(null);
  const [lightbox, setLightbox] = useState<{ src: string; alt: string; localFile?: string } | null>(null);
  const [summaryExpanded, setSummaryExpanded] = useState(false);

  useEffect(() => {
    if (!lightbox) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setLightbox(null);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [lightbox]);

  const currentSessionId = messages[0]?.sessionId ?? null;
  const userTurns = useMemo(() => messages.filter((m) => m.role === "user"), [messages]);
  const lastAssistantId = useMemo(
    () => messages.filter((m) => m.role === "assistant").at(-1)?.id ?? null,
    [messages],
  );
  const standaloneCheckpoints = useMemo(
    () => checkpoints.filter((cp) => cp.messageId === null),
    [checkpoints],
  );
  const checkpointsByMessageId = useMemo(() => {
    const map = new Map<string, WorkspaceCheckpoint[]>();
    for (const cp of checkpoints) {
      if (!cp.messageId) continue;
      const arr = map.get(cp.messageId);
      if (arr) arr.push(cp);
      else map.set(cp.messageId, [cp]);
    }
    return map;
  }, [checkpoints]);
  const artifactsByMessageId = useMemo(() => {
    const map = new Map<string, WorkbenchArtifact[]>();
    const pushTo = (msgId: string, art: WorkbenchArtifact) => {
      const arr = map.get(msgId);
      if (arr) {
        if (!arr.some((x) => x.id === art.id)) arr.push(art);
      } else {
        map.set(msgId, [art]);
      }
    };
    for (const art of artifacts) {
      if (art.messageId) pushTo(art.messageId, art);
    }
    for (const m of messages) {
      for (const aid of m.artifactIds ?? []) {
        const hit = artifacts.find((a) => a.id === aid);
        if (hit) pushTo(m.id, hit);
      }
    }
    return map;
  }, [artifacts, messages]);

  const stableOnRegenerate = useLatestCallback(onRegenerate);
  const stableOnBlindVerify = useLatestCallback(onBlindVerify);
  const stableOnSwitchBranch = useLatestCallback(onSwitchBranch);
  const stableOnResumeInterrupted = useLatestCallback(onResumeInterrupted);
  const stableOnRespondApproval = useLatestCallback(onRespondApproval);
  const stableOnRespondQuestion = useLatestCallback(onRespondQuestion);
  const stableOnOpenArtifact = useLatestCallback(onOpenArtifact);
  const stableOnApprovePlan = useLatestCallback(onApprovePlan);
  const stableOnSaveCodeToWorkbench = useLatestCallback(onSaveCodeToWorkbench);
  const stableOnFileAction = useLatestCallback(onFileAction);
  const resolveImageRef = useRef(onResolveImagePreview);
  resolveImageRef.current = onResolveImagePreview;
  const stableResolveImageFn = useMemo(
    () =>
      onResolveImagePreview
        ? (filePath: string) =>
            resolveImageRef.current ? resolveImageRef.current(filePath) : Promise.resolve(null)
        : undefined,
    [Boolean(onResolveImagePreview)],
  );
  const stableOnPreviewCheckpoint = useLatestCallback(onPreviewCheckpoint);
  const stableOnRestoreCheckpoint = useLatestCallback(onRestoreCheckpoint);
  const stableOnOpenWorkbenchDiff = useLatestCallback(onOpenWorkbenchDiff);
  const stableOnMessageFeedback = useLatestCallback(onMessageFeedback);
  const stableOnRecordTelemetry = useLatestCallback(onRecordTelemetry);
  const stableOnQuoteSelection = useLatestCallback(onQuoteSelection);
  const stableOnExportSessionPdf = useCallback(
    () => (exportPdfRef.current ? exportPdfRef.current() : Promise.resolve()),
    [],
  );
  const exportPdfRef = useRef(onExportSessionPdf);
  exportPdfRef.current = onExportSessionPdf;
  const stableExportPdfProp = onExportSessionPdf ? stableOnExportSessionPdf : undefined;
  const selectSessionRef = useRef(onSelectSession);
  selectSessionRef.current = onSelectSession;
  const stableOnSelectSession = useCallback((sid: string) => {
    selectSessionRef.current?.(sid);
  }, []);
  const stableSelectSessionProp = onSelectSession ? stableOnSelectSession : undefined;

  const updateActiveTurnFromScroll = () => {
    const el = scrollRef.current;
    if (!el || userTurns.length < 2) return;
    const anchors = el.querySelectorAll<HTMLElement>("[data-turn-anchor]");
    const containerTop = el.getBoundingClientRect().top + 88;
    let bestIdx = 0;
    anchors.forEach((node, idx) => {
      if (node.getBoundingClientRect().top <= containerTop) {
        bestIdx = idx;
      }
    });
    setActiveTurnIdx(bestIdx);
  };

  const handleScroll = () => {
    setSelectionBubble(null);
    const el = scrollRef.current;
    if (!el) return;
    const distance = el.scrollHeight - el.scrollTop - el.clientHeight;
    stickToBottomRef.current = distance < 72;
    updateActiveTurnFromScroll();
  };

  useEffect(() => {
    stickToBottomRef.current = true;
    const el = scrollRef.current;
    if (el) {
      el.scrollTop = el.scrollHeight;
      updateActiveTurnFromScroll();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [currentSessionId]);

  useEffect(() => {
    const el = scrollRef.current;
    if (!el || !stickToBottomRef.current) return;
    el.scrollTop = el.scrollHeight;
    updateActiveTurnFromScroll();
  }, [messages, pendingApproval, pendingQuestion]);

  useEffect(() => {
    const el = scrollRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => {
      if (!stickToBottomRef.current) return;
      el.scrollTop = el.scrollHeight;
      updateActiveTurnFromScroll();
    });
    ro.observe(el);
    if (el.firstElementChild) {
      ro.observe(el.firstElementChild);
    }
    return () => ro.disconnect();
  }, [messages.length]);

  useEffect(() => {
    const checkSelection = () => {
      const root = areaRef.current;
      if (!root) return;
      const extracted = extractSelectionWithLatex(root);
      if (!extracted) {
        setSelectionBubble(null);
        return;
      }
      const rootRect = root.getBoundingClientRect();
      const x = Math.max(
        56,
        Math.min(rootRect.width - 70, extracted.rect.left - rootRect.left + extracted.rect.width * 0.5),
      );
      const y = Math.max(54, extracted.rect.top - rootRect.top - 36);
      setSelectionBubble({ text: extracted.text, x, y });
    };

    const onMouseUp = () => window.setTimeout(checkSelection, 10);
    const onSelectionChange = () => {
      const sel = window.getSelection();
      if (!sel || sel.isCollapsed) setSelectionBubble(null);
    };

    window.addEventListener("mouseup", onMouseUp);
    document.addEventListener("selectionchange", onSelectionChange);
    return () => {
      window.removeEventListener("mouseup", onMouseUp);
      document.removeEventListener("selectionchange", onSelectionChange);
    };
  }, []);

  const scrollToTurn = (messageId: string, idx: number) => {
    const el = scrollRef.current;
    if (!el) return;
    const target = el.querySelector<HTMLElement>(`[data-turn-anchor="${messageId}"]`);
    if (target) {
      stickToBottomRef.current = false;
      setActiveTurnIdx(idx);
      target.scrollIntoView({ behavior: "smooth", block: "start" });
    }
  };

  if (messages.length === 0) {
    return (
      <div className="v-empty-stage">
        <DerivativeFieldCanvas sliderRef={levelSliderRef} />
        <div className="v-empty-fg">
          <span style={{ color: "var(--accent)", opacity: 0.96 }}>
            <VatraMark size={48} animated />
          </span>
          <h1 className="v-empty-title">准备就绪</h1>
          <p className="v-empty-sub">
            {modelLabel ? `当前模型：${modelLabel}` : "选择一个模型，开始新的数学或工程对话"}
          </p>
          <div className="v-field-tools">
            <input
              ref={levelSliderRef}
              type="range"
              min="-1.9"
              max="1.9"
              step="0.05"
              defaultValue="-0.25"
              className="v-level-slider"
              aria-label="调节水平参数 k 查看交点实根"
              title="拖动调节水平线 y = k，查看函数图像实根交点"
            />
            {onFillStarterPrompt ? (
              <button
                type="button"
                className="v-ghost-btn v-starter-btn"
                onClick={() => onFillStarterPrompt(STARTER_DERIVATIVE_PROMPT)}
              >
                <span>试一道导数题</span>
                <ArrowRightMiniIcon size={12} />
              </button>
            ) : null}
          </div>
        </div>
      </div>
    );
  }

  return (
    <div ref={areaRef} className="v-messages-area">
      {selectionBubble ? (
        <button
          type="button"
          className="v-selection-pill"
          style={{ left: selectionBubble.x, top: selectionBubble.y }}
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => {
            onQuoteSelection(selectionBubble.text);
            setSelectionBubble(null);
            window.getSelection()?.removeAllRanges();
          }}
        >
          <QuoteAskIcon size={12} />
          <span>引用追问</span>
        </button>
      ) : null}

      {userTurns.length >= 2 ? (
        <nav className="v-turn-rail" aria-label="对话轮次导轨">
          {userTurns.map((turn, idx) => {
            const clean = turn.content.replace(/[#>*_`~]+/gu, "").replace(/\s+/gu, " ").trim();
            const label = clean
              ? clean.length > 42
                ? `${clean.slice(0, 42)}…`
                : clean
              : turn.attachments?.[0]?.name || "图片或附件提问";
            return (
              <button
                key={turn.id}
                type="button"
                className="v-turn-tick"
                data-active={idx === activeTurnIdx ? "true" : "false"}
                aria-label={label}
                onClick={() => scrollToTurn(turn.id, idx)}
              >
                <span className="v-turn-dot" />
                <span className="v-turn-tooltip">{label}</span>
              </button>
            );
          })}
        </nav>
      ) : null}

      <div ref={scrollRef} className="v-messages-scroll v-scroll" onScroll={handleScroll}>
        <div className="v-messages-inner">
          {contextSummary ? (
            <div className="v-compact-summary-bar">
              <button
                type="button"
                className="v-ghost-btn v-thinking-toggle"
                onClick={() => setSummaryExpanded((o) => !o)}
              >
                <ChevronIcon size={12} rotated={summaryExpanded} />
                <span>已压缩早期对话记忆摘要</span>
              </button>
              {summaryExpanded ? (
                <div
                  className="v-thinking-body"
                  dangerouslySetInnerHTML={{ __html: renderMarkdownHtml(contextSummary, { workspaceDir }) }}
                />
              ) : null}
            </div>
          ) : null}
          {messages.map((msg, msgIdx) =>
            msg.role === "user" ? (
              <UserMessageItem
                key={msg.id}
                message={msg}
                branchInfo={branchByMessageId[msg.id]}
                userAvatarDataUrl={userAvatarDataUrl}
                isRunning={isRunning}
                onEditAndResend={onEditAndResend}
                onSwitchBranch={onSwitchBranch}
                onQuoteSelection={onQuoteSelection}
              />
            ) : (
              <MemoAssistantMessageItem
                key={msg.id}
                message={msg}
                userImageCount={
                  msgIdx > 0 && messages[msgIdx - 1]?.role === "user"
                    ? (messages[msgIdx - 1]?.attachments ?? []).filter((a) => a.kind === "image").length
                    : 0
                }
                branchInfo={branchByMessageId[msg.id]}
                messageCheckpoints={checkpointsByMessageId.get(msg.id) ?? EMPTY_CHECKPOINTS}
                messageArtifacts={artifactsByMessageId.get(msg.id) ?? EMPTY_ARTIFACTS}
                workspaceDir={workspaceDir}
                pendingApproval={pendingApproval?.messageId === msg.id ? pendingApproval : null}
                pendingQuestion={pendingQuestion?.messageId === msg.id ? pendingQuestion : null}
                isLastAssistant={msg.id === lastAssistantId}
                isRunning={isRunning}
                onRegenerate={stableOnRegenerate}
                onBlindVerify={stableOnBlindVerify}
                onSwitchBranch={stableOnSwitchBranch}
                onResumeInterrupted={stableOnResumeInterrupted}
                onRespondApproval={stableOnRespondApproval}
                onRespondQuestion={stableOnRespondQuestion}
                onOpenArtifact={stableOnOpenArtifact}
                onApprovePlan={stableOnApprovePlan}
                onSaveCodeToWorkbench={stableOnSaveCodeToWorkbench}
                onFileAction={stableOnFileAction}
                onResolveImagePreview={stableResolveImageFn}
                onOpenLightbox={setLightbox}
                onPreviewCheckpoint={stableOnPreviewCheckpoint}
                onRestoreCheckpoint={stableOnRestoreCheckpoint}
                onOpenWorkbenchDiff={stableOnOpenWorkbenchDiff}
                onMessageFeedback={stableOnMessageFeedback}
                onRecordTelemetry={stableOnRecordTelemetry}
                onQuoteSelection={stableOnQuoteSelection}
                onExportSessionPdf={stableExportPdfProp}
                onSelectSession={stableSelectSessionProp}
              />
            ),
          )}

          {standaloneCheckpoints.map((cp) => (
            <CheckpointBar
              key={cp.id}
              checkpoint={cp}
              isRunning={isRunning}
              onPreview={onPreviewCheckpoint}
              onRestore={onRestoreCheckpoint}
            />
          ))}
        </div>
      </div>

      {lightbox ? (
        <div
          className="v-lightbox-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label="图片放大预览"
          onClick={() => setLightbox(null)}
        >
          <div className="v-lightbox-panel" onClick={(e) => e.stopPropagation()}>
            <div className="v-lightbox-head">
              <span className="v-lightbox-title">{lightbox.alt || "图片预览"}</span>
              <div className="v-lightbox-actions">
                {lightbox.localFile ? (
                  <>
                    <button
                      type="button"
                      className="v-ghost-btn"
                      style={{ padding: "4px 9px", fontSize: 12 }}
                      onClick={() => {
                        const fp = lightbox.localFile!;
                        setLightbox(null);
                        void onFileAction(fp, "preview");
                      }}
                    >
                      <OpenInPanelIcon size={12} />
                      <span>工作台</span>
                    </button>
                    <button
                      type="button"
                      className="v-ghost-btn"
                      style={{ padding: "4px 9px", fontSize: 12 }}
                      onClick={() => void onFileAction(lightbox.localFile!, "open")}
                    >
                      <ExternalOpenIcon size={12} />
                      <span>打开</span>
                    </button>
                    <button
                      type="button"
                      className="v-ghost-btn"
                      style={{ padding: "4px 9px", fontSize: 12 }}
                      onClick={() => void onFileAction(lightbox.localFile!, "reveal")}
                    >
                      <FolderOpenIcon size={12} />
                      <span>访达</span>
                    </button>
                  </>
                ) : null}
                <button
                  type="button"
                  className="v-ghost-btn v-icon-btn"
                  style={{ width: 28, height: 28 }}
                  title="关闭 (Esc)"
                  aria-label="关闭大图"
                  onClick={() => setLightbox(null)}
                >
                  <CloseIcon size={14} />
                </button>
              </div>
            </div>
            <div className="v-lightbox-stage">
              <img src={lightbox.src} alt={lightbox.alt} className="v-lightbox-img" />
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
};
