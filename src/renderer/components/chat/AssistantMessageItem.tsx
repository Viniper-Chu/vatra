import React, { useEffect, useMemo, useRef, useState } from "react";
import type { BranchSiblingInfo } from "../../../shared/branch-tree";
import { baseFileName, fileExtBadge, isImagePath, shortenDisplayPath } from "../../../shared/path-utils";
import type {
  ApprovalDecision,
  ChatMessage,
  InteractionTelemetryInput,
  PendingToolApproval,
  PendingUserQuestion,
  UserQuestionAnswer,
  WorkbenchArtifact,
  WorkspaceCheckpoint,
} from "../../../shared/protocol";
import { listMarkdownImagePaths, rememberImageSize } from "../../lib/markdown";
import { AskUserQuestionCard, CompletedQuestionStrip } from "../AskUserQuestionCard";
import { AssistantTurnFooter } from "./AssistantTurnFooter";
import { splitMessageForInterleaving } from "../../../shared/turn-stream-split";
import { MarkdownView } from "./MarkdownView";
import { InterleavedTurnStream } from "./InterleavedTurnStream";
import { TurnChangesReviewBar } from "./TurnChangesReviewBar";
import { BlindVerificationsBlock } from "./UserAndBlindBlocks";
import { ApprovalCard, extractSelectionWithLatex } from "./ToolCallsTimeline";
import { openContextMenu, type ContextMenuItem } from "../ContextMenu";
import { HoverScrollLabel } from "../HoverScrollLabel";
import {
  AsymmetricInfinityMark,
  BlindVerifyIcon,
  CompassPlanIcon,
  CopyIcon,
  ExternalOpenIcon,
  FilePdfIcon,
  FileTextIcon,
  FolderOpenIcon,
  ImageFileIcon,
  MathCurveIcon,
  OpenInPanelIcon,
  QuoteAskIcon,
  RefreshIcon,
  ZoomExpandIcon,
} from "../Icons";
import { resolveFileUrl } from "../../../shared/file-url";
import { isArtifactHeld } from "../../../shared/artifact-visibility";
import { FILE_MUTATE_TOOLS } from "../../../shared/tool-taxonomy";
import { collectChangedFiles } from "../../../shared/file-changes";

/** 消息列表透传给每条助手消息的共享状态与操作回调（列表与条目共用的唯一声明）。 */
export interface AssistantMessageSharedProps {
  workspaceDir?: string | null;
  pendingApproval: PendingToolApproval | null;
  pendingQuestion: PendingUserQuestion | null;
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
  onPreviewCheckpoint: (checkpointId: string) => Promise<void>;
  onRestoreCheckpoint: (checkpointId: string) => Promise<void>;
  onOpenWorkbenchDiff: () => void;
  onMessageFeedback: (messageId: string, vote: "up" | "down") => Promise<void>;
  onRecordTelemetry: (input: InteractionTelemetryInput) => Promise<unknown>;
  onQuoteSelection: (quotedText: string) => void;
  onExportSessionPdf?: () => Promise<void>;
  onSelectSession?: (sessionId: string) => void;
}

const AssistantMessageItem: React.FC<AssistantMessageSharedProps & {
  message: ChatMessage;
  userImageCount?: number;
  branchInfo?: BranchSiblingInfo;
  messageCheckpoints: WorkspaceCheckpoint[];
  messageArtifacts: WorkbenchArtifact[];
  isLastAssistant: boolean;
  onOpenLightbox: (img: { src: string; alt: string; localFile?: string }) => void;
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
        (FILE_MUTATE_TOOLS.has(tc.name) || Boolean(tc.diffStat))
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
        (FILE_MUTATE_TOOLS.has(tc.name) || tc.name === "office_document_tool") &&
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

  // 过程中展示过的图片会随过程栏收起，输出结束后补到图库；正文已内嵌的不重复
  const deliverableImages = useMemo(() => {
    if (isMsgStreaming) return [];
    const inline = listMarkdownImagePaths(streamSplit.concludingMarkdown, workspaceDir);
    const isInline = (p: string) => inline.some((i) => i === p || i.endsWith(`/${p}`) || p.endsWith(`/${i}`));
    const fromProcess = streamSplit.interleavedSteps.flatMap((st) =>
      listMarkdownImagePaths(st.narration ?? "", workspaceDir),
    );
    const paths = [...deliverables.filter((d) => d.isImage).map((d) => d.path), ...fromProcess];
    return [...new Set(paths)].filter((p) => !isInline(p)).map((path) => ({ path }));
  }, [isMsgStreaming, deliverables, streamSplit, workspaceDir]);
  const deliverableFiles = useMemo(() => {
    if (isMsgStreaming) return [];
    const coveredByReviewBar = new Set(
      collectChangedFiles(messageCheckpoints, message.toolCalls ?? []).map((f) => f.path),
    );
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

  const handleContentClick = async (e: React.MouseEvent<HTMLDivElement>) => {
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

  const handleImageLoad = (e: React.SyntheticEvent<HTMLDivElement>) => {
    const img = e.target;
    if (!(img instanceof HTMLImageElement)) return;
    const key = img.getAttribute("data-img-key");
    if (!key) return;
    img.setAttribute("data-loaded", "true");
    rememberImageSize(key, img.naturalWidth, img.naturalHeight);
  };

  const handleImageError = (e: React.SyntheticEvent<HTMLDivElement>) => {
    const target = e.target as HTMLElement | null;
    if (!(target instanceof HTMLImageElement)) return;
    const localFile = target.getAttribute("data-local-file");
    if (!target.hasAttribute("data-img-key")) return;
    if (!localFile || target.dataset.fallbackTried === "1" || !onResolveImagePreview) {
      target.setAttribute("data-loaded", "error");
      return;
    }
    target.dataset.fallbackTried = "1";
    void onResolveImagePreview(localFile)
      .then((dataUrl) => {
        if (dataUrl && target.isConnected) {
          target.src = dataUrl;
          target.setAttribute("data-zoom-src", dataUrl);
        } else {
          target.setAttribute("data-loaded", "error");
        }
      })
      .catch(() => target.setAttribute("data-loaded", "error"));
  };

  const hasRunningBlind =
    blindTriggering || Boolean(message.blindVerifications?.some((b) => b.status === "running"));

  const shownArtifacts = messageArtifacts.filter((art) => !isArtifactHeld(art, isMsgStreaming ? message.id : null));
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
    <div
      ref={msgRootRef}
      className="v-msg-assistant"
      onContextMenu={handleAssistantContextMenu}
      onClick={(e) => void handleContentClick(e)}
      onLoadCapture={handleImageLoad}
      onErrorCapture={handleImageError}
    >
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
        <MarkdownView
          rootRef={proseRef}
          source={streamSplit.concludingMarkdown}
          workspaceDir={workspaceDir}
          streaming={isMsgStreaming}
          className={isMsgStreaming ? "v-prose v-final-output v-prose-streaming" : "v-prose v-final-output"}
          afterProcess={processOpen && (userImageCount > 0 || streamSplit.hasProcessContent)}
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
            const imgSrc = resolvedThumbMap[imgItem.path] || resolveFileUrl(imgItem.path, workspaceDir);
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

      {shownArtifacts.length > 0 ? (
        <div className="v-artifact-cards">
          {shownArtifacts.map((art) => (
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

export const MemoAssistantMessageItem = React.memo(AssistantMessageItem);
