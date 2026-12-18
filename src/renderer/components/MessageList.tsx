import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { BranchSiblingInfo } from "../../shared/branch-tree";
import type { ApprovalDecision, ChatMessage, InteractionTelemetryInput, PendingToolApproval, PendingUserQuestion, UserQuestionAnswer, WorkbenchArtifact, WorkspaceCheckpoint } from "../../shared/protocol";
import { renderMarkdownHtml } from "../lib/markdown";
import { UserMessageItem } from "./chat/UserAndBlindBlocks";
import { CheckpointBar, extractSelectionWithLatex } from "./chat/ToolCallsTimeline";
import { DerivativeFieldCanvas, STARTER_DERIVATIVE_PROMPT } from "./DerivativeFieldCanvas";
import { ArrowRightMiniIcon, ChevronIcon, CloseIcon, ExternalOpenIcon, FolderOpenIcon, OpenInPanelIcon, QuoteAskIcon, VatraMark } from "./Icons";
import { MemoAssistantMessageItem } from "./chat/AssistantMessageItem";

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
