import React, { useEffect, useMemo, useRef, useState } from "react";
import type { BranchSiblingInfo } from "../../shared/branch-tree";
import type {
  ApprovalDecision,
  BlindVerificationRecord,
  ChatMessage,
  PendingToolApproval,
  PendingUserQuestion,
  PlanHandoffRecord,
  SubagentRunRecord,
  TaskStepItem,
  ThinkingSegment,
  ToolCallRecord,
  UserQuestionAnswer,
  WorkbenchArtifact,
  WorkspaceCheckpoint,
} from "../../shared/protocol";
import { renderMarkdownHtml } from "../lib/markdown";
import { AskUserQuestionCard, CompletedQuestionStrip } from "./AskUserQuestionCard";
import { openContextMenu, type ContextMenuItem } from "./ContextMenu";
import { DerivativeFieldCanvas, STARTER_DERIVATIVE_PROMPT } from "./DerivativeFieldCanvas";
import {
  ArrowRightMiniIcon,
  AsymmetricInfinityMark,
  BlindVerifyIcon,
  BookOpenIcon,
  CheckIcon,
  ChevronIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  CloseIcon,
  CodeOpenIcon,
  CompassPlanIcon,
  CopyIcon,
  EditPencilIcon,
  ExternalOpenIcon,
  FilePdfIcon,
  FileTextIcon,
  FolderIcon,
  FolderOpenIcon,
  HistoryUndoIcon,
  ImageFileIcon,
  MathCurveIcon,
  MathDifferentialIcon,
  OpenInPanelIcon,
  QuoteAskIcon,
  RefreshIcon,
  SearchGlassIcon,
  ShieldIcon,
  SplitModelIcon,
  StepDoneCircleIcon,
  StepFailedCircleIcon,
  StepPendingCircleIcon,
  TerminalIcon,
  VatreMark,
  ZoomExpandIcon,
} from "./Icons";

interface MessageListProps {
  messages: ChatMessage[];
  branchByMessageId: Record<string, BranchSiblingInfo>;
  checkpoints: WorkspaceCheckpoint[];
  artifacts: WorkbenchArtifact[];
  workspaceDir?: string | null;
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
  onRespondApproval: (approvalId: string, decision: ApprovalDecision) => Promise<void>;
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
  onQuoteSelection: (quotedText: string) => void;
  onExportSessionPdf?: () => Promise<void>;
  onFillStarterPrompt?: (promptText: string) => void;
}

function formatDuration(ms: number): string {
  const sec = Math.max(0.1, ms / 1000);
  return `${sec.toFixed(1)}s`;
}

function formatStepElapsed(ms: number): string {
  const totalSec = Math.max(1, Math.round(ms / 1000));
  if (totalSec < 60) return `${totalSec}秒`;
  const mins = Math.floor(totalSec / 60);
  return `${mins}分`;
}

const IMAGE_FILE_EXTS = [".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp", ".svg"];

function isImagePath(p: string): boolean {
  const lower = p.toLowerCase();
  return IMAGE_FILE_EXTS.some((ext) => lower.endsWith(ext));
}

function baseFileName(p: string): string {
  const clean = p.replace(/[/\\]+$/u, "");
  const parts = clean.split(/[/\\]/u);
  return parts[parts.length - 1] || clean;
}

function fileExtBadge(p: string): string {
  const name = baseFileName(p);
  const dot = name.lastIndexOf(".");
  if (dot < 0 || dot === name.length - 1) return "FILE";
  return name.slice(dot + 1).toUpperCase().slice(0, 6);
}

function resolveDeliverableImageUrl(filePath: string, workspaceDir?: string | null): string {
  if (/^(data:|https?:|file:)/iu.test(filePath)) return filePath;
  const norm = filePath.replace(/\\/gu, "/");
  if (norm.startsWith("/")) return `file://${encodeURI(norm)}`;
  if (workspaceDir) {
    const base = workspaceDir.replace(/[/\\]+$/u, "");
    return `file://${encodeURI(`${base}/${norm.replace(/^\.\//u, "")}`)}`;
  }
  return filePath;
}

function useLiveElapsedMs(startedAt: number | null): number | null {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (startedAt === null) return;
    const id = window.setInterval(() => setNow(Date.now()), 120);
    return () => window.clearInterval(id);
  }, [startedAt]);
  if (startedAt === null) return null;
  return Math.max(0, now - startedAt);
}

// 从用户划选的 Range 中精准提取含 KaTeX 原始 LaTeX 的文本，避免双层 MathML 重复
function extractSelectionWithLatex(containerRoot: HTMLElement): { text: string; rect: DOMRect } | null {
  const sel = window.getSelection();
  if (!sel || sel.isCollapsed || sel.rangeCount === 0) return null;
  const range = sel.getRangeAt(0);
  const ancestor = range.commonAncestorContainer;
  const ancestorEl = ancestor.nodeType === Node.ELEMENT_NODE ? (ancestor as HTMLElement) : ancestor.parentElement;
  if (!ancestorEl || !containerRoot.contains(ancestorEl)) return null;
  const msgScope = ancestorEl.closest(".v-prose, .v-msg-user");
  if (!msgScope) return null;

  const holder = document.createElement("div");
  holder.appendChild(range.cloneContents());

  for (const displayEl of holder.querySelectorAll(".katex-display")) {
    const tex = displayEl.querySelector('annotation[encoding="application/x-tex"]')?.textContent?.trim();
    if (tex) {
      displayEl.replaceWith(document.createTextNode(`\n$$\n${tex}\n$$\n`));
    }
  }
  for (const inlineEl of holder.querySelectorAll(".katex")) {
    const tex = inlineEl.querySelector('annotation[encoding="application/x-tex"]')?.textContent?.trim();
    if (tex) {
      inlineEl.replaceWith(document.createTextNode(`$${tex}$`));
    }
  }

  const text = (holder.textContent ?? "").replace(/\n{3,}/gu, "\n\n").trim();
  if (text.length < 2) return null;

  const rect = range.getBoundingClientRect();
  if (rect.width === 0 && rect.height === 0) return null;
  return { text, rect };
}

const BranchSwitcher: React.FC<{
  info: BranchSiblingInfo;
  disabled?: boolean;
  onSwitch: (targetId: string) => void;
}> = ({ info, disabled, onSwitch }) => (
  <span className="v-branch-switcher v-tabular" aria-label="分支切换">
    <button
      type="button"
      className="v-ghost-btn v-branch-btn"
      disabled={disabled || !info.prevMessageId}
      title="上一分支"
      aria-label="上一分支"
      onClick={() => info.prevMessageId && onSwitch(info.prevMessageId)}
    >
      <ChevronLeftIcon size={12} />
    </button>
    <span className="v-branch-count">
      {info.index + 1} / {info.total}
    </span>
    <button
      type="button"
      className="v-ghost-btn v-branch-btn"
      disabled={disabled || !info.nextMessageId}
      title="下一分支"
      aria-label="下一分支"
      onClick={() => info.nextMessageId && onSwitch(info.nextMessageId)}
    >
      <ChevronRightIcon size={12} />
    </button>
  </span>
);

const LivePreviewBox: React.FC<{
  text: string;
  label?: string;
  markdown?: boolean;
}> = ({ text, label, markdown = true }) => {
  const viewportRef = useRef<HTMLDivElement>(null);
  const pinnedRef = useRef(true);
  const renderedHtml = useMemo(() => (markdown ? renderMarkdownHtml(text) : ""), [markdown, text]);

  useEffect(() => {
    const el = viewportRef.current;
    if (!el || !pinnedRef.current) return;
    el.scrollTop = el.scrollHeight;
  }, [text]);

  return (
    <div className="v-codex-live-preview">
      <div
        ref={viewportRef}
        className="v-codex-live-scroll v-scroll"
        onScroll={() => {
          const el = viewportRef.current;
          if (!el) return;
          pinnedRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 20;
        }}
      >
        {label ? <div className="v-codex-live-tag">{label}</div> : null}
        {markdown ? (
          <div
            className="v-prose v-codex-live-prose v-prose-streaming"
            dangerouslySetInnerHTML={{ __html: renderedHtml }}
          />
        ) : (
          <pre className="v-codex-live-text">
            {text}
            <span className="v-stream-cursor" aria-hidden="true" />
          </pre>
        )}
      </div>
    </div>
  );
};

const ThinkingBlock: React.FC<{
  segments: ThinkingSegment[];
  isStreaming: boolean;
}> = ({ segments, isStreaming }) => {
  const [expanded, setExpanded] = useState(false);

  const liveTickMs = useLiveElapsedMs(
    isStreaming && segments.some((s) => s.endedAt == null)
      ? segments.find((s) => s.endedAt == null)?.startedAt ?? null
      : null,
  );

  if (segments.length === 0) return null;

  const activeSeg = isStreaming ? segments.find((s) => s.endedAt == null) : undefined;
  const totalTokens = segments.reduce((sum, seg) => sum + seg.tokens, 0);
  const totalMs = segments.reduce((sum, seg) => {
    if (seg.endedAt != null) return sum + seg.durationMs;
    return sum + (liveTickMs ?? seg.durationMs);
  }, 0);

  const headText = activeSeg
    ? activeSeg.phase === "plan"
      ? "正在规划思考"
      : activeSeg.phase === "execute"
        ? "正在执行思考"
        : "正在思考"
    : segments.length === 1
      ? "思考了"
      : `思考了 ${segments.length} 段`;

  return (
    <div className="v-thinking-block">
      <button
        type="button"
        className="v-ghost-btn v-thinking-toggle v-tabular"
        onClick={() => setExpanded((prev) => !prev)}
      >
        <ChevronIcon size={12} rotated={expanded} />
        <AsymmetricInfinityMark size={16} active={Boolean(activeSeg)} />
        <span style={{ display: "inline-flex", alignItems: "center", gap: 8 }}>
          <span className={activeSeg ? "v-shimmer-text" : undefined}>{headText}</span>
          <span>{formatDuration(totalMs)}</span>
          <span>{totalTokens} tokens</span>
        </span>
      </button>

      {activeSeg && !expanded ? (
        <LivePreviewBox
          text={activeSeg.text || "正在推理推演中…"}
          label={activeSeg.modelLabel ? `${activeSeg.modelLabel}` : undefined}
        />
      ) : null}

      {expanded ? (
        <div className="v-thinking-body">
          {segments.map((seg) => {
            const segMs = seg.endedAt != null ? seg.durationMs : (liveTickMs ?? seg.durationMs);
            const phaseLabel =
              seg.phase === "plan" ? "规划思考" : seg.phase === "execute" ? "执行思考" : null;
            return (
              <div key={seg.index}>
                {segments.length > 1 || phaseLabel ? (
                  <div className="v-thinking-seg-tag v-tabular" style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                    {phaseLabel ? <span style={{ color: "var(--accent)", fontWeight: 500 }}>{phaseLabel}</span> : null}
                    {seg.modelLabel ? <span>{seg.modelLabel}</span> : null}
                    {segments.length > 1 ? <span>第 {seg.index + 1} 段</span> : null}
                    <span>{formatDuration(segMs)}</span>
                    <span>{seg.tokens} tokens</span>
                  </div>
                ) : null}
                <div className="v-thinking-seg-text">{seg.text}</div>
              </div>
            );
          })}
        </div>
      ) : null}
    </div>
  );
};

const PlanHandoffsBlock: React.FC<{
  handoffs: PlanHandoffRecord[];
  isStreaming: boolean;
}> = ({ handoffs, isStreaming }) => {
  const [expanded, setExpanded] = useState(false);
  if (handoffs.length === 0) return null;

  const latest = handoffs[handoffs.length - 1];
  const active = isStreaming && latest.status !== "completed";

  return (
    <div className="v-plan-block">
      <button
        type="button"
        className="v-ghost-btn v-thinking-toggle"
        onClick={() => setExpanded((o) => !o)}
      >
        <ChevronIcon size={12} rotated={expanded} />
        {active ? <AsymmetricInfinityMark size={15} active /> : <SplitModelIcon size={12} />}
        <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
          <span className={active ? "v-shimmer-text" : undefined}>
            {latest.status === "planning"
              ? "正在规划"
              : handoffs.length > 1
                ? `规划与重审 (${handoffs.length})`
                : "规划方案"}
          </span>
          <span style={{ display: "inline-flex", alignItems: "center", gap: 4, color: "var(--text-secondary)" }}>
            <span>{latest.plannerModelLabel}</span>
            <ArrowRightMiniIcon size={11} />
            <span>{latest.executorModelLabel}</span>
          </span>
        </span>
      </button>

      {active && !expanded && latest.plan ? (
        <LivePreviewBox text={latest.plan} label={`${latest.plannerModelLabel} 规划草案`} />
      ) : null}

      {expanded ? (
        <div className="v-plan-body">
          {handoffs.map((h) => (
            <div key={h.index} className="v-plan-item">
              <div className="v-plan-item-head">
                <span style={{ fontWeight: 500, color: "var(--text-primary)" }}>
                  {h.replanReason ? `第 ${h.index + 1} 轮重审` : "规划移交"}
                </span>
                <span style={{ display: "inline-flex", alignItems: "center", gap: 4, color: "var(--text-muted)" }}>
                  <span>{h.plannerModelLabel}</span>
                  <ArrowRightMiniIcon size={10} />
                  <span>{h.executorModelLabel}</span>
                </span>
              </div>
              {h.replanReason ? (
                <div className="v-plan-replan-reason">重审原因：{h.replanReason}</div>
              ) : null}
              {h.plan ? (
                <div
                  className="v-prose v-plan-prose"
                  dangerouslySetInnerHTML={{ __html: renderMarkdownHtml(h.plan) }}
                />
              ) : (
                <div style={{ fontSize: 12.5, color: "var(--text-muted)" }}>规划模型正在梳理步骤…</div>
              )}
            </div>
          ))}
        </div>
      ) : null}
    </div>
  );
};

const TOOL_STATUS_LABELS: Record<ToolCallRecord["status"], string> = {
  running: "执行中",
  awaiting_approval: "待确认",
  completed: "完成",
  denied: "已拒绝",
  error: "失败",
};

const FileTypeGlyph: React.FC<{ filePath: string }> = ({ filePath }) => {
  const ext = fileExtBadge(filePath).toLowerCase();
  if (ext === "tsx" || ext === "jsx") {
    return (
      <span className="v-trace-ext-pill" data-tone="react" aria-hidden="true">
        TSX
      </span>
    );
  }
  if (ext === "ts" || ext === "js" || ext === "mjs" || ext === "cjs") {
    return (
      <span className="v-trace-ext-pill" data-tone="ts" aria-hidden="true">
        {ext.toUpperCase()}
      </span>
    );
  }
  if (ext === "css" || ext === "scss") {
    return (
      <span className="v-trace-ext-pill" data-tone="css" aria-hidden="true">
        {ext.toUpperCase()}
      </span>
    );
  }
  if (ext === "tex") {
    return (
      <span className="v-trace-ext-pill" data-tone="tex" aria-hidden="true">
        TEX
      </span>
    );
  }
  if (ext === "py") {
    return (
      <span className="v-trace-ext-pill" data-tone="py" aria-hidden="true">
        PY
      </span>
    );
  }
  if (isImagePath(filePath)) {
    return <ImageFileIcon size={12} />;
  }
  return <FileTextIcon size={12} />;
};

function parseArgsFallback(argsJson: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(argsJson || "{}");
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

const ToolCallsBlock: React.FC<{
  toolCalls: ToolCallRecord[];
  userImageCount?: number;
  onFileAction?: (filePath: string, action: "preview" | "open" | "reveal") => Promise<void>;
}> = ({ toolCalls, userImageCount = 0, onFileAction }) => {
  const activeTool = toolCalls.find((tc) => tc.status === "running" || tc.status === "awaiting_approval");
  const hasIssue = toolCalls.some((tc) => tc.status === "error" || tc.status === "denied");
  const [expanded, setExpanded] = useState<boolean>(() => Boolean(activeTool || hasIssue));
  const [userToggled, setUserToggled] = useState(false);
  const [openOutputs, setOpenOutputs] = useState<Record<string, boolean>>({});

  useEffect(() => {
    if (!userToggled && (activeTool || hasIssue)) {
      setExpanded(true);
    }
  }, [activeTool, hasIssue, userToggled]);

  if (toolCalls.length === 0) return null;

  const toggleRowOutput = (id: string) => {
    setOpenOutputs((prev) => ({ ...prev, [id]: !prev[id] }));
  };

  let readCount = 0;
  let searchCount = 0;
  let listCount = 0;
  let writeCount = 0;
  let cmdCount = 0;
  let mathOrOtherCount = 0;
  let toolImageCount = 0;

  for (const tc of toolCalls) {
    if (tc.name === "read_file") {
      readCount++;
      const fp = tc.filePath || tc.target;
      if (fp && isImagePath(fp)) toolImageCount++;
    } else if (tc.name === "search_text" || tc.name === "search_question_bank" || tc.name === "web_search") {
      searchCount++;
    } else if (tc.name === "list_files") {
      listCount++;
    } else if (tc.name === "write_file" || tc.name === "edit_file") {
      writeCount++;
    } else if (tc.name === "run_command" || tc.name === "job_start") {
      cmdCount++;
    } else {
      mathOrOtherCount++;
    }
  }

  const onlyExploration =
    readCount + searchCount + listCount === toolCalls.length && toolCalls.length > 0;

  let summaryLabel = `已执行 ${toolCalls.length} 项工作区操作`;
  if (activeTool) {
    const activeFp = activeTool.filePath || activeTool.target;
    if (activeTool.name === "read_file" && activeFp) {
      summaryLabel = `正在分析 ${baseFileName(activeFp)}${activeTool.lineRange ? ` #${activeTool.lineRange}` : ""}`;
    } else if (activeTool.name === "search_text") {
      const q = activeTool.searchQuery || "";
      summaryLabel = `正在 ${baseFileName(activeFp || "工作区")} 中搜索${q ? `「${q.slice(0, 20)}」` : ""}`;
    } else {
      summaryLabel = activeTool.title;
    }
  } else if (onlyExploration) {
    const expParts: string[] = [];
    if (readCount > 0) expParts.push(`已分析 ${readCount} 个文件`);
    if (searchCount > 0) expParts.push(`搜索 ${searchCount} 次`);
    if (listCount > 0) expParts.push(`列出 ${listCount} 个目录`);
    summaryLabel = toolCalls.length >= 2 ? `探索文件（${expParts.join("，")}）` : expParts[0] || "探索文件";
  } else {
    const parts: string[] = [];
    if (readCount > 0) parts.push(`分析 ${readCount} 个文件`);
    if (searchCount > 0) parts.push(`搜索 ${searchCount} 次`);
    if (listCount > 0) parts.push(`列目录 ${listCount} 次`);
    if (writeCount > 0) parts.push(`变更 ${writeCount} 个文件`);
    if (cmdCount > 0) parts.push(`运行 ${cmdCount} 条命令`);
    if (mathOrOtherCount > 0) parts.push(`专业协同 ${mathOrOtherCount} 项`);
    summaryLabel = `已读取文件与执行动作（${parts.join("，")}）`;
  }

  const viewedImageCount = toolImageCount > 0 || userImageCount > 0 ? Math.max(toolImageCount, userImageCount) : 0;

  return (
    <div className="v-tools-block">
      <button
        type="button"
        className="v-ghost-btn v-thinking-toggle"
        onClick={() => {
          setUserToggled(true);
          setExpanded((o) => !o);
        }}
      >
        <ChevronIcon size={12} rotated={expanded} />
        {activeTool ? <AsymmetricInfinityMark size={15} active /> : null}
        <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
          <span className={activeTool ? "v-shimmer-text" : undefined}>{summaryLabel}</span>
        </span>
      </button>

      {activeTool && !expanded && activeTool.output ? (
        <LivePreviewBox text={activeTool.output} label={activeTool.title} markdown={false} />
      ) : null}

      {expanded ? (
        <div className="v-trace-list">
          {toolCalls.map((tc) => {
            const parsedArgs = !tc.filePath || !tc.searchQuery ? parseArgsFallback(tc.argsJson) : null;
            const filePath =
              tc.filePath ||
              (typeof parsedArgs?.path === "string" ? parsedArgs.path : "") ||
              (typeof parsedArgs?.filePath === "string" ? parsedArgs.filePath : "") ||
              (tc.target && tc.name !== "run_command" ? tc.target : "");
            const searchQuery =
              tc.searchQuery || (typeof parsedArgs?.pattern === "string" ? parsedArgs.pattern : "");
            const lineRange = tc.lineRange;
            const hasOutput = Boolean(tc.output?.trim());
            const isRowOpen =
              openOutputs[tc.id] ?? (tc.status === "error" || tc.status === "denied");
            const fileDisplay = filePath === "." || !filePath ? "工作区" : baseFileName(filePath);
            const canPreviewFile =
              Boolean(onFileAction) &&
              Boolean(filePath) &&
              filePath !== "." &&
              filePath !== "根目录" &&
              filePath !== "工作区";

            const isInlineGlyphTool =
              tc.name === "read_file" || tc.name === "write_file" || tc.name === "edit_file";

            let leadingIcon: React.ReactNode = null;
            if (tc.status === "running" || tc.status === "awaiting_approval") {
              leadingIcon = <AsymmetricInfinityMark size={13} active />;
            } else if (!isInlineGlyphTool) {
              if (tc.name === "search_text" || tc.name === "search_question_bank" || tc.name === "web_search") {
                leadingIcon = <SearchGlassIcon size={12} />;
              } else if (tc.name === "list_files") {
                leadingIcon = <FolderIcon size={12} />;
              } else if (tc.name === "run_command" || tc.name === "job_start" || tc.name === "job_output" || tc.name === "job_list" || tc.name === "job_kill") {
                leadingIcon = <TerminalIcon size={12} />;
              } else if (tc.name === "math_sympy_solve" || tc.name === "math_generate_plot") {
                leadingIcon = <MathDifferentialIcon size={12} />;
              } else if (tc.name === "math_doc_manage") {
                leadingIcon = <BookOpenIcon size={12} />;
              } else if (tc.name === "delegate_subagents") {
                leadingIcon = <SplitModelIcon size={12} />;
              } else if (tc.name === "mcp_call_tool") {
                leadingIcon = <CodeOpenIcon size={12} />;
              } else if (tc.name === "office_document_tool" && filePath) {
                leadingIcon = <FileTypeGlyph filePath={filePath} />;
              } else {
                leadingIcon = <FileTextIcon size={12} />;
              }
            }

            const renderFileTrigger = (label: string) =>
              canPreviewFile ? (
                <button
                  type="button"
                  className="v-trace-file-btn"
                  title={`点击在工作台预览：${filePath}`}
                  onClick={(e) => {
                    e.stopPropagation();
                    void onFileAction?.(filePath, "preview");
                  }}
                >
                  {label}
                </button>
              ) : (
                <span className="v-trace-target-name">{label}</span>
              );

            return (
              <div
                key={tc.id}
                className="v-trace-row"
                data-status={tc.status}
                onContextMenu={(e) => {
                  e.preventDefault();
                  e.stopPropagation();
                  const items: ContextMenuItem[] = [];
                  if (canPreviewFile && onFileAction) {
                    items.push(
                      {
                        id: "trace-preview",
                        label: "在右侧工作台预览",
                        icon: <OpenInPanelIcon size={13} />,
                        onSelect: () => onFileAction(filePath, "preview"),
                      },
                      {
                        id: "trace-open",
                        label: "用默认应用打开",
                        icon: <ExternalOpenIcon size={13} />,
                        onSelect: () => onFileAction(filePath, "open"),
                      },
                      {
                        id: "trace-reveal",
                        label: "在访达中显示",
                        icon: <FolderOpenIcon size={13} />,
                        onSelect: () => onFileAction(filePath, "reveal"),
                      },
                      {
                        id: "trace-copy-path",
                        label: "复制文件路径",
                        icon: <CopyIcon size={13} />,
                        onSelect: () => navigator.clipboard.writeText(filePath),
                      },
                    );
                  } else if (tc.target) {
                    items.push({
                      id: "trace-copy-cmd",
                      label: tc.name === "run_command" || tc.name === "job_start" ? "复制命令" : "复制目标文本",
                      icon: <TerminalIcon size={13} />,
                      onSelect: () => navigator.clipboard.writeText(tc.target || tc.title),
                    });
                  }
                  if (tc.output?.trim()) {
                    if (items.length > 0) items.push({ id: "trace-sep", separator: true });
                    items.push({
                      id: "trace-copy-out",
                      label: "复制工具输出",
                      icon: <CopyIcon size={13} />,
                      onSelect: () => navigator.clipboard.writeText(tc.output!),
                    });
                  }
                  openContextMenu(e.clientX, e.clientY, items);
                }}
              >
                <div
                  className="v-trace-row-head"
                  role={hasOutput ? "button" : undefined}
                  tabIndex={hasOutput ? 0 : undefined}
                  onClick={() => {
                    if (hasOutput) toggleRowOutput(tc.id);
                  }}
                  onKeyDown={(e) => {
                    if (hasOutput && (e.key === "Enter" || e.key === " ")) {
                      e.preventDefault();
                      toggleRowOutput(tc.id);
                    }
                  }}
                >
                  {leadingIcon ? <span className="v-trace-icon">{leadingIcon}</span> : null}

                  <span className="v-trace-content">
                    {tc.name === "read_file" ? (
                      <>
                        <span className="v-trace-verb">
                          {tc.status === "running" ? "正在分析" : "已分析"}
                        </span>
                        <FileTypeGlyph filePath={filePath} />
                        {renderFileTrigger(fileDisplay)}
                        {lineRange ? <span className="v-trace-range">#{lineRange}</span> : null}
                      </>
                    ) : tc.name === "search_text" ? (
                      <>
                        <span className="v-trace-verb">已在</span>
                        {renderFileTrigger(fileDisplay)}
                        <span className="v-trace-verb">中搜索</span>
                        {searchQuery ? (
                          <code className="v-trace-query">{searchQuery.slice(0, 48)}</code>
                        ) : null}
                      </>
                    ) : tc.name === "list_files" ? (
                      <>
                        <span className="v-trace-verb">已列出</span>
                        <span className="v-trace-target-name">{fileDisplay}</span>
                        <span className="v-trace-verb">中的文件</span>
                      </>
                    ) : tc.name === "write_file" || tc.name === "edit_file" ? (
                      <>
                        <span className="v-trace-verb">
                          {tc.name === "write_file"
                            ? tc.status === "running"
                              ? "正在写入"
                              : "已写入"
                            : tc.status === "running"
                              ? "正在修改"
                              : "已修改"}
                        </span>
                        <FileTypeGlyph filePath={filePath} />
                        {renderFileTrigger(fileDisplay)}
                        {tc.diffStat && (tc.diffStat.added > 0 || tc.diffStat.removed > 0) ? (
                          <span className="v-trace-diff v-tabular">
                            {tc.diffStat.added > 0 ? (
                              <span className="v-trace-diff-add">+{tc.diffStat.added}</span>
                            ) : null}
                            {tc.diffStat.removed > 0 ? (
                              <span className="v-trace-diff-del">-{tc.diffStat.removed}</span>
                            ) : null}
                          </span>
                        ) : null}
                      </>
                    ) : tc.name === "run_command" || tc.name === "job_start" ? (
                      <>
                        <span className="v-trace-verb">
                          {tc.status === "running" ? "正在执行" : "已执行"}
                        </span>
                        <code className="v-trace-cmd" title={tc.target || tc.title}>
                          {tc.target || tc.title}
                        </code>
                      </>
                    ) : (
                      <>
                        <span className="v-trace-text">{tc.title}</span>
                        {canPreviewFile ? renderFileTrigger(fileDisplay) : null}
                      </>
                    )}
                  </span>

                  <span className="v-trace-trail">
                    {tc.status !== "completed" ? (
                      <span className="v-tool-status" data-status={tc.status}>
                        {TOOL_STATUS_LABELS[tc.status]}
                      </span>
                    ) : null}
                    {hasOutput ? (
                      <ChevronRightIcon
                        size={11}
                        className={isRowOpen ? "v-trace-chev is-open" : "v-trace-chev"}
                      />
                    ) : null}
                  </span>
                </div>

                {isRowOpen && tc.output ? (
                  <pre className="v-tool-output v-scroll">{tc.output.slice(0, 1200)}</pre>
                ) : null}
              </div>
            );
          })}

          {viewedImageCount > 0 ? (
            <div className="v-trace-image-row">
              <ImageFileIcon size={12} />
              <span>已查看 {viewedImageCount} 张图像</span>
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
};

const TaskStepsBlock: React.FC<{
  steps: TaskStepItem[];
  isStreaming: boolean;
  createdAt: number;
  updatedAt: number;
}> = ({ steps, isStreaming, createdAt, updatedAt }) => {
  const hasActive = steps.some((s) => s.status === "in_progress" || s.status === "pending");
  const [expanded, setExpanded] = useState<boolean>(() => isStreaming || hasActive);
  const [userToggled, setUserToggled] = useState(false);

  const liveMs = useLiveElapsedMs(isStreaming ? createdAt : null);

  useEffect(() => {
    if (!userToggled && (isStreaming || hasActive)) {
      setExpanded(true);
    }
  }, [hasActive, isStreaming, userToggled]);

  if (!steps || steps.length === 0) return null;

  const doneCount = steps.filter((s) => s.status === "done" || s.status === "skipped").length;
  const total = steps.length;
  const totalMs = isStreaming
    ? (liveMs ?? Math.max(1000, updatedAt - createdAt))
    : Math.max(1000, updatedAt - createdAt);
  const activeStep = steps.find((s) => s.status === "in_progress");
  const isRunningStep = isStreaming && (Boolean(activeStep) || steps.some((s) => s.status === "pending"));

  return (
    <div className="v-steps-block">
      <button
        type="button"
        className="v-ghost-btn v-steps-head v-tabular"
        onClick={() => {
          setUserToggled(true);
          setExpanded((prev) => !prev);
        }}
        title={expanded ? "收起分步执行表单" : "展开查看分步执行表单"}
      >
        <span className="v-steps-time">用时 {formatStepElapsed(totalMs)}</span>
        <ChevronRightIcon size={11} className={expanded ? "v-steps-chev is-open" : "v-steps-chev"} />
        <span className="v-steps-head-progress" data-running={isRunningStep ? "true" : "false"}>
          {isRunningStep ? (
            <AsymmetricInfinityMark size={13} active />
          ) : doneCount === total ? (
            <StepDoneCircleIcon size={14} />
          ) : (
            <StepPendingCircleIcon size={14} />
          )}
          <span>
            {doneCount}/{total} 步
          </span>
        </span>
        {activeStep ? (
          <span className="v-steps-current">正在执行：{activeStep.title}</span>
        ) : null}
      </button>

      {expanded ? (
        <div className="v-steps-card">
          {steps.map((step) => (
            <div
              key={step.id}
              className="v-steps-row"
              data-status={step.status}
              data-tip={step.title}
            >
              <span className="v-steps-icon" aria-hidden="true">
                {step.status === "done" ? (
                  <StepDoneCircleIcon size={16} />
                ) : step.status === "in_progress" ? (
                  <AsymmetricInfinityMark size={15} active />
                ) : step.status === "failed" ? (
                  <StepFailedCircleIcon size={16} />
                ) : step.status === "skipped" ? (
                  <span className="v-step-skip-dot" />
                ) : (
                  <StepPendingCircleIcon size={16} />
                )}
              </span>
              <span className="v-steps-title">{step.title}</span>
            </div>
          ))}
        </div>
      ) : null}
    </div>
  );
};

const SUBAGENT_STATUS_LABELS: Record<SubagentRunRecord["status"], string> = {
  queued: "排队中",
  running: "协同运行中",
  completed: "已完成",
  error: "失败",
  stopped: "已停止",
};

const SubagentBoard: React.FC<{
  runs: SubagentRunRecord[];
  isStreaming: boolean;
}> = ({ runs, isStreaming }) => {
  const [expanded, setExpanded] = useState(true);
  const [openSummaries, setOpenSummaries] = useState<Record<string, boolean>>({});
  if (runs.length === 0) return null;

  const doneCount = runs.filter((r) => r.status === "completed").length;
  const activeCount = runs.filter((r) => r.status === "running" || r.status === "queued").length;
  const running = isStreaming && activeCount > 0;

  return (
    <div className="v-subagent-board">
      <button
        type="button"
        className="v-ghost-btn v-thinking-toggle"
        onClick={() => setExpanded((o) => !o)}
      >
        <ChevronIcon size={12} rotated={expanded} />
        {running ? <AsymmetricInfinityMark size={15} active /> : <SplitModelIcon size={13} />}
        <span className={running ? "v-shimmer-text" : undefined}>
          {running
            ? `多子智能体协同中 (${doneCount}/${runs.length} 完成)`
            : `多子智能体协同已完成 (${doneCount}/${runs.length})`}
        </span>
      </button>

      {expanded ? (
        <div className="v-subagent-list">
          {runs.map((r) => {
            const hasSummary = Boolean(r.outputSummary?.trim());
            const isOpen = openSummaries[r.id] ?? r.status === "completed";
            return (
              <div key={r.id} className="v-subagent-card" data-status={r.status}>
                <div className="v-subagent-card-head">
                  <div style={{ display: "flex", alignItems: "center", gap: 6, minWidth: 0, flex: 1 }}>
                    <span className="v-subagent-role-badge">{r.roleLabel}</span>
                    {r.readOnly ? <span className="v-subagent-readonly-tag">只读</span> : null}
                    <span className="v-subagent-title" title={r.title}>
                      {r.title}
                    </span>
                  </div>
                  <div style={{ display: "inline-flex", alignItems: "center", gap: 6, flexShrink: 0 }}>
                    {r.toolCallCount > 0 ? (
                      <span className="v-tabular" style={{ fontSize: 11, color: "var(--text-muted)" }}>
                        {r.toolCallCount} 次工具
                      </span>
                    ) : null}
                    <span className="v-subagent-status" data-status={r.status}>
                      {r.status === "running" ? <AsymmetricInfinityMark size={13} active /> : null}
                      <span>{SUBAGENT_STATUS_LABELS[r.status]}</span>
                    </span>
                  </div>
                </div>

                {r.toolSummaries.length > 0 ? (
                  <div className="v-subagent-tools">
                    {r.toolSummaries.slice(-4).map((t, i) => (
                      <span key={i} className="v-mcp-tool-pill">
                        {t}
                      </span>
                    ))}
                  </div>
                ) : null}

                {hasSummary ? (
                  <div className="v-subagent-summary-wrap">
                    <button
                      type="button"
                      className="v-ghost-btn"
                      style={{ padding: "2px 6px", fontSize: 11.5, color: "var(--text-muted)" }}
                      onClick={() =>
                        setOpenSummaries((prev) => ({ ...prev, [r.id]: !isOpen }))
                      }
                    >
                      <ChevronIcon size={10} rotated={isOpen} />
                      <span>{isOpen ? "收起结果" : "查看子智能体结果"}</span>
                    </button>
                    {isOpen ? (
                      <div
                        className="v-prose v-subagent-prose"
                        dangerouslySetInnerHTML={{ __html: renderMarkdownHtml(r.outputSummary) }}
                      />
                    ) : null}
                  </div>
                ) : null}
              </div>
            );
          })}
        </div>
      ) : null}
    </div>
  );
};

const ApprovalCard: React.FC<{
  approval: PendingToolApproval;
  onRespond: (approvalId: string, decision: ApprovalDecision) => Promise<void>;
}> = ({ approval, onRespond }) => {
  const [submitting, setSubmitting] = useState(false);

  const act = async (decision: ApprovalDecision) => {
    setSubmitting(true);
    try {
      await onRespond(approval.id, decision);
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="v-approval-card">
      <div className="v-approval-head">
        <span style={{ display: "inline-flex", alignItems: "center", gap: 7, fontWeight: 600 }}>
          <ShieldIcon size={14} />
          <span>{approval.title}</span>
        </span>
        <span className="v-approval-risk" data-risk={approval.riskLevel}>
          {approval.riskLevel === "sensitive" ? "敏感路径/高风险" : approval.riskLevel === "command" ? "终端命令" : "文件修改"}
        </span>
      </div>
      <pre className="v-approval-preview v-scroll">{approval.preview}</pre>
      <div className="v-approval-actions">
        <button
          type="button"
          className="v-ghost-btn"
          style={{ padding: "5px 11px", fontSize: 12.5, color: "var(--danger)" }}
          disabled={submitting}
          onClick={() => void act("deny")}
        >
          拒绝
        </button>
        <button
          type="button"
          className="v-ghost-btn"
          style={{ padding: "5px 11px", fontSize: 12.5 }}
          disabled={submitting}
          onClick={() => void act("approve_session")}
        >
          本会话允许此类
        </button>
        <button
          type="button"
          className="v-primary-btn"
          style={{ padding: "5px 13px", fontSize: 12.5 }}
          disabled={submitting}
          onClick={() => void act("approve_once")}
        >
          允许一次
        </button>
      </div>
    </div>
  );
};

const CheckpointBar: React.FC<{
  checkpoint: WorkspaceCheckpoint;
  isRunning: boolean;
  onPreview: (checkpointId: string) => Promise<void>;
  onRestore: (checkpointId: string) => Promise<void>;
}> = ({ checkpoint, isRunning, onPreview, onRestore }) => {
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);

  const totalAdd = checkpoint.files.reduce((s, f) => s + f.addedLines, 0);
  const totalDel = checkpoint.files.reduce((s, f) => s + f.removedLines, 0);

  const handleRestore = async () => {
    if (!confirming) {
      setConfirming(true);
      return;
    }
    setBusy(true);
    try {
      await onRestore(checkpoint.id);
      setConfirming(false);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="v-checkpoint-bar" data-reverted={checkpoint.reverted ? "true" : "false"}>
      <div className="v-checkpoint-info">
        <HistoryUndoIcon size={13} />
        <span>{checkpoint.label}</span>
        <span className="v-tabular v-checkpoint-counts">
          <span style={{ color: "var(--success)" }}>+{totalAdd}</span>
          <span style={{ color: "var(--danger)" }}>-{totalDel}</span>
        </span>
      </div>

      <div className="v-checkpoint-actions">
        <button
          type="button"
          className="v-ghost-btn"
          style={{ padding: "2px 8px", fontSize: 12 }}
          onClick={() => void onPreview(checkpoint.id)}
        >
          查看改动
        </button>
        {checkpoint.reverted ? (
          <span style={{ fontSize: 11.5, color: "var(--text-muted)", padding: "0 6px" }}>已撤回</span>
        ) : (
          <button
            type="button"
            className="v-ghost-btn"
            style={{
              padding: "2px 8px",
              fontSize: 12,
              color: confirming ? "var(--danger)" : "var(--accent)",
            }}
            disabled={isRunning || busy}
            onClick={() => void handleRestore()}
          >
            {confirming ? "确认恢复" : "撤回修改"}
          </button>
        )}
      </div>
    </div>
  );
};

const UserMessageItem: React.FC<{
  message: ChatMessage;
  branchInfo?: BranchSiblingInfo;
  isRunning: boolean;
  onEditAndResend: (userMessageId: string, newContent: string) => Promise<void>;
  onSwitchBranch: (targetMessageId: string) => Promise<void>;
  onQuoteSelection: (quotedText: string) => void;
}> = ({ message, branchInfo, isRunning, onEditAndResend, onSwitchBranch, onQuoteSelection }) => {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(message.content);
  const [copied, setCopied] = useState(false);
  const [submitting, setSubmitting] = useState(false);

  const handleCopy = async () => {
    await navigator.clipboard.writeText(message.content);
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1400);
  };

  const submitEdit = async () => {
    const trimmed = draft.trim();
    if (!trimmed || isRunning || submitting) return;
    setSubmitting(true);
    try {
      await onEditAndResend(message.id, trimmed);
      setEditing(false);
    } finally {
      setSubmitting(false);
    }
  };

  if (editing) {
    return (
      <div className="v-msg-user-wrap" style={{ flexDirection: "column", alignItems: "flex-end" }}>
        <div className="v-msg-user-edit">
          <textarea
            autoFocus
            rows={3}
            className="v-textarea v-scroll"
            style={{ fontSize: 14 }}
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape") {
                setEditing(false);
                setDraft(message.content);
              } else if (e.key === "Enter" && (e.metaKey || e.ctrlKey) && !e.nativeEvent.isComposing) {
                e.preventDefault();
                void submitEdit();
              }
            }}
          />
          <div className="v-msg-edit-foot">
            <button
              type="button"
              className="v-ghost-btn"
              style={{ padding: "4px 10px", fontSize: 12.5 }}
              onClick={() => {
                setEditing(false);
                setDraft(message.content);
              }}
            >
              取消
            </button>
            <button
              type="button"
              className="v-primary-btn"
              style={{ padding: "4px 12px", fontSize: 12.5 }}
              disabled={!draft.trim() || isRunning || submitting}
              onClick={() => void submitEdit()}
            >
              重新发送
            </button>
          </div>
        </div>
      </div>
    );
  }

  const userGroupRef = useRef<HTMLDivElement>(null);

  const handleUserContextMenu = (e: React.MouseEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.stopPropagation();
    const selExtracted = userGroupRef.current ? extractSelectionWithLatex(userGroupRef.current) : null;
    const rawSel = window.getSelection()?.toString().trim() ?? "";
    const selectedText = selExtracted?.text || rawSel;
    const items: ContextMenuItem[] = [];
    if (selectedText) {
      items.push(
        {
          id: "u-quote-sel",
          label: "引用选中内容追问",
          icon: <QuoteAskIcon size={13} />,
          onSelect: () => {
            onQuoteSelection(selectedText);
            window.getSelection()?.removeAllRanges();
          },
        },
        {
          id: "u-copy-sel",
          label: "复制选中内容",
          icon: <CopyIcon size={13} />,
          onSelect: () => navigator.clipboard.writeText(selectedText),
        },
        { id: "u-sep-sel", separator: true },
      );
    }
    items.push(
      {
        id: "u-copy-all",
        label: "复制提问全文",
        icon: <CopyIcon size={13} />,
        onSelect: () => navigator.clipboard.writeText(message.content),
      },
      {
        id: "u-edit-resend",
        label: "编辑并分叉重发",
        icon: <EditPencilIcon size={13} />,
        disabled: isRunning,
        onSelect: () => {
          setDraft(message.content);
          setEditing(true);
        },
      },
    );
    openContextMenu(e.clientX, e.clientY, items);
  };

  return (
    <div
      ref={userGroupRef}
      className="v-msg-user-group"
      data-turn-anchor={message.id}
      onContextMenu={handleUserContextMenu}
    >
      {message.quotedText ? (
        <div className="v-msg-quote" title={message.quotedText}>
          <QuoteAskIcon size={11} />
          <span>{message.quotedText.replace(/\s+/gu, " ")}</span>
        </div>
      ) : null}

      <div className="v-msg-user-wrap">
        <div className="v-msg-user-actions">
          <button
            type="button"
            className="v-ghost-btn v-icon-btn"
            style={{ width: 26, height: 26 }}
            title="复制提问"
            aria-label="复制提问"
            onClick={() => void handleCopy()}
          >
            {copied ? <CheckIcon size={12} /> : <CopyIcon size={12} />}
          </button>
          <button
            type="button"
            className="v-ghost-btn v-icon-btn"
            style={{ width: 26, height: 26 }}
            disabled={isRunning}
            title={isRunning ? "生成中暂不可编辑" : "编辑并创建新分支"}
            aria-label="编辑并重新发送"
            onClick={() => {
              setDraft(message.content);
              setEditing(true);
            }}
          >
            <EditPencilIcon size={12} />
          </button>
        </div>
        <div className="v-msg-user">{message.content}</div>
      </div>

      {message.attachments && message.attachments.length > 0 ? (
        <div className="v-msg-attach-row">
          {message.attachments.map((att) => (
            <div key={att.id} className="v-msg-attach-chip" title={att.name}>
              {att.kind === "image" && att.previewDataUrl ? (
                <img src={att.previewDataUrl} alt={att.name} className="v-msg-attach-img" />
              ) : null}
              <span className="v-msg-attach-name">{att.name}</span>
              {att.pageCount ? (
                <span className="v-msg-attach-meta v-tabular">{att.pageCount} 页</span>
              ) : att.formulaCount ? (
                <span className="v-msg-attach-meta v-tabular">{att.formulaCount} 式</span>
              ) : null}
            </div>
          ))}
        </div>
      ) : null}

      {message.referencedFiles && message.referencedFiles.length > 0 ? (
        <div className="v-msg-ref-row">
          {message.referencedFiles.map((file) => (
            <span key={file} className="v-msg-ref-chip">
              @{file}
            </span>
          ))}
        </div>
      ) : null}

      {branchInfo ? (
        <div style={{ display: "flex", justifyContent: "flex-end", marginTop: 4 }}>
          <BranchSwitcher
            info={branchInfo}
            disabled={isRunning}
            onSwitch={(id) => void onSwitchBranch(id)}
          />
        </div>
      ) : null}
    </div>
  );
};

const BlindVerificationsBlock: React.FC<{ records: BlindVerificationRecord[] }> = ({
  records,
}) => {
  const [expandedId, setExpandedId] = useState<string | null>(() => records.at(-1)?.id ?? null);
  const latestId = records.at(-1)?.id ?? null;

  useEffect(() => {
    if (latestId) setExpandedId(latestId);
  }, [latestId]);

  if (!records || records.length === 0) return null;

  return (
    <div className="v-blind-list">
      {records.map((rec) => {
        const isOpen = expandedId === rec.id;
        const badgeLabel =
          rec.status === "running"
            ? "独立盲算中"
            : rec.status === "matched"
              ? "盲算一致"
              : rec.status === "diverged"
                ? "发现分歧"
                : "复核异常";
        return (
          <div key={rec.id} className="v-blind-card" data-status={rec.status}>
            <button
              type="button"
              className="v-ghost-btn v-blind-head"
              onClick={() => setExpandedId(isOpen ? null : rec.id)}
            >
              <ChevronIcon size={12} rotated={isOpen} />
              {rec.status === "running" ? (
                <AsymmetricInfinityMark size={14} active />
              ) : (
                <BlindVerifyIcon size={13} />
              )}
              <span className="v-blind-badge" data-status={rec.status}>
                {badgeLabel}
              </span>
              <span className="v-blind-summary">{rec.comparisonSummary}</span>
              <span className="v-blind-model v-tabular">{rec.verifierModelLabel}</span>
            </button>

            {isOpen ? (
              <div className="v-blind-body">
                {rec.sympySummary ? (
                  <pre className="v-tool-output v-scroll" style={{ marginBottom: 8 }}>
                    SymPy 核验记录：{rec.sympySummary}
                  </pre>
                ) : null}
                {rec.blindAnswer ? (
                  <div
                    className="v-prose v-blind-prose"
                    dangerouslySetInnerHTML={{ __html: renderMarkdownHtml(rec.blindAnswer) }}
                  />
                ) : (
                  <div style={{ fontSize: 12.5, color: "var(--text-muted)" }}>
                    {rec.reasoning ? rec.reasoning.slice(-360) : "正在独立从零推演原题…"}
                  </div>
                )}
              </div>
            ) : null}
          </div>
        );
      })}
    </div>
  );
};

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
  onRespondApproval: (approvalId: string, decision: ApprovalDecision) => Promise<void>;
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
  onQuoteSelection: (quotedText: string) => void;
  onExportSessionPdf?: () => Promise<void>;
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
  onQuoteSelection,
  onExportSessionPdf,
}) => {
  const [copiedReply, setCopiedReply] = useState(false);
  const [blindTriggering, setBlindTriggering] = useState(false);
  const [resolvedThumbMap, setResolvedThumbMap] = useState<Record<string, string>>({});
  const proseRef = useRef<HTMLDivElement>(null);
  const msgRootRef = useRef<HTMLDivElement>(null);

  const renderedHtml = useMemo(
    () => renderMarkdownHtml(message.content, { workspaceDir }),
    [message.content, workspaceDir],
  );

  // 汇总本轮助手产出或修改的工作区图片与文件（供回答下方 Codex 式画廊与打开/访达交互）
  const deliverables = useMemo(() => {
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
  }, [messageCheckpoints, message.toolCalls]);

  const deliverableImages = useMemo(() => deliverables.filter((d) => d.isImage), [deliverables]);
  const deliverableFiles = useMemo(() => deliverables.filter((d) => !d.isImage), [deliverables]);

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
    await navigator.clipboard.writeText(message.content);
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
      if (fp) await onFileAction(fp, "preview", message.id);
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

  const usageParts: string[] = [];
  if (message.usage) {
    if (message.usage.outputTokens > 0) usageParts.push(`${message.usage.outputTokens} tokens`);
    if (message.usage.cacheHitRate !== null) {
      usageParts.push(`缓存 ${(message.usage.cacheHitRate * 100).toFixed(1)}%`);
    }
    if (message.usage.tokensPerSecond !== null) {
      usageParts.push(`${message.usage.tokensPerSecond} tok/s`);
    }
  }

  const alwaysShowFoot =
    message.status === "stopped" ||
    message.status === "interrupted" ||
    Boolean(branchInfo) ||
    Boolean(message.steered) ||
    Boolean(message.blindVerifications?.length);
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
      <PlanHandoffsBlock
        handoffs={message.planHandoffs ?? []}
        isStreaming={message.status === "streaming"}
      />

      <ThinkingBlock
        segments={message.thinkingSegments}
        isStreaming={message.status === "streaming"}
      />

      <TaskStepsBlock
        steps={message.taskSteps ?? []}
        isStreaming={message.status === "streaming"}
        createdAt={message.createdAt}
        updatedAt={message.updatedAt}
      />

      <SubagentBoard
        runs={message.subagentRuns ?? []}
        isStreaming={message.status === "streaming"}
      />

      <ToolCallsBlock
        toolCalls={message.toolCalls ?? []}
        userImageCount={userImageCount}
        onFileAction={(filePath, action) => onFileAction(filePath, action, message.id)}
      />

      <CompletedQuestionStrip records={message.questionRecords ?? []} />

      {showApprovalHere ? (
        <ApprovalCard approval={pendingApproval} onRespond={onRespondApproval} />
      ) : null}

      {showQuestionHere ? (
        <AskUserQuestionCard question={pendingQuestion} onRespond={onRespondQuestion} />
      ) : null}

      {message.content ? (
        <div
          ref={proseRef}
          className={message.status === "streaming" ? "v-prose v-prose-streaming" : "v-prose"}
          onClick={(e) => void handleProseClick(e)}
          onErrorCapture={handleProseImageError}
          dangerouslySetInnerHTML={{ __html: renderedHtml }}
        />
      ) : message.status === "streaming" &&
        (message.planHandoffs?.length ?? 0) === 0 &&
        message.thinkingSegments.length === 0 &&
        (message.taskSteps?.length ?? 0) === 0 &&
        (message.subagentRuns?.length ?? 0) === 0 &&
        (message.toolCalls?.length ?? 0) === 0 &&
        !showApprovalHere &&
        !showQuestionHere ? (
        <div className="v-waiting-inline">
          <AsymmetricInfinityMark size={16} active />
          <span className="v-shimmer-text">正在组织回答</span>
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
                    <span>{fname}</span>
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
                  <span className="v-deliverable-file-title">{fname}</span>
                  <span className="v-deliverable-file-sub">{fileItem.path}</span>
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
                <span className="v-artifact-title">{art.title}</span>
                <span className="v-artifact-kind-tag">
                  {art.kind === "plan"
                    ? art.meta?.approvalStatus === "awaiting_approval"
                      ? "待批准执行"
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

      {messageCheckpoints.map((cp) => (
        <CheckpointBar
          key={cp.id}
          checkpoint={cp}
          isRunning={isRunning}
          onPreview={onPreviewCheckpoint}
          onRestore={onRestoreCheckpoint}
        />
      ))}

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

      {message.status !== "streaming" ? (
        <div className="v-msg-foot v-tabular" data-always={alwaysShowFoot ? "true" : "false"}>
          {message.content ? (
            <button
              type="button"
              className="v-ghost-btn v-icon-btn"
              style={{ width: 26, height: 26 }}
              title="复制回答"
              aria-label="复制回答"
              onClick={() => void handleCopyReply()}
            >
              {copiedReply ? <CheckIcon size={13} /> : <CopyIcon size={13} />}
            </button>
          ) : null}

          {message.content ? (
            <button
              type="button"
              className="v-ghost-btn v-blind-trigger"
              disabled={isRunning || hasRunningBlind}
              title="剥离原答案上下文独立盲算重解并比对结论"
              aria-label="盲算复核"
              onClick={async () => {
                setBlindTriggering(true);
                try {
                  await onBlindVerify(message.id);
                } finally {
                  setBlindTriggering(false);
                }
              }}
            >
              <BlindVerifyIcon size={13} />
              <span>{hasRunningBlind ? "盲算中…" : "盲算复核"}</span>
            </button>
          ) : null}

          {isLastAssistant && message.status !== "interrupted" ? (
            <button
              type="button"
              className="v-ghost-btn v-icon-btn"
              style={{ width: 26, height: 26 }}
              disabled={isRunning}
              title="重新生成回答"
              aria-label="重新生成"
              onClick={() => void onRegenerate(message.id)}
            >
              <RefreshIcon size={13} />
            </button>
          ) : null}

          {branchInfo ? (
            <BranchSwitcher
              info={branchInfo}
              disabled={isRunning}
              onSwitch={(id) => void onSwitchBranch(id)}
            />
          ) : null}

          {message.steered ? <span className="v-steered-tag">已按新指令转向</span> : null}
          {message.status === "stopped" && !message.steered ? <span>已停止生成</span> : null}

          {usageParts.map((part, idx) => (
            <span key={idx}>{part}</span>
          ))}
        </div>
      ) : null}
    </div>
  );
};

export const MessageList: React.FC<MessageListProps> = ({
  messages,
  branchByMessageId,
  checkpoints,
  artifacts,
  workspaceDir,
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
  onQuoteSelection,
  onExportSessionPdf,
  onFillStarterPrompt,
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

  const userTurns = useMemo(() => messages.filter((m) => m.role === "user"), [messages]);
  const lastAssistantId = useMemo(
    () => messages.filter((m) => m.role === "assistant").at(-1)?.id ?? null,
    [messages],
  );
  const standaloneCheckpoints = useMemo(
    () => checkpoints.filter((cp) => cp.messageId === null),
    [checkpoints],
  );

  const updateActiveTurnFromScroll = () => {
    const el = scrollRef.current;
    if (!el || userTurns.length < 3) return;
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
            <VatreMark size={48} animated />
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

      {userTurns.length >= 3 ? (
        <nav className="v-turn-rail" aria-label="对话轮次导轨">
          {userTurns.map((turn, idx) => (
            <button
              key={turn.id}
              type="button"
              className="v-turn-tick"
              data-active={idx === activeTurnIdx ? "true" : "false"}
              aria-label={`跳至第 ${idx + 1} 轮提问`}
              onClick={() => scrollToTurn(turn.id, idx)}
            >
              <span className="v-turn-dot" />
              <span className="v-turn-tooltip">
                第 {idx + 1} 轮 {turn.content.replace(/\s+/gu, " ").slice(0, 30)}
              </span>
            </button>
          ))}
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
                isRunning={isRunning}
                onEditAndResend={onEditAndResend}
                onSwitchBranch={onSwitchBranch}
                onQuoteSelection={onQuoteSelection}
              />
            ) : (
                <AssistantMessageItem
                key={msg.id}
                message={msg}
                userImageCount={
                  msgIdx > 0 && messages[msgIdx - 1]?.role === "user"
                    ? (messages[msgIdx - 1]?.attachments ?? []).filter((a) => a.kind === "image").length
                    : 0
                }
                branchInfo={branchByMessageId[msg.id]}
                messageCheckpoints={checkpoints.filter((cp) => cp.messageId === msg.id)}
                messageArtifacts={artifacts.filter(
                  (a) => a.messageId === msg.id || (msg.artifactIds?.includes(a.id) ?? false),
                )}
                workspaceDir={workspaceDir}
                pendingApproval={pendingApproval}
                pendingQuestion={pendingQuestion}
                isLastAssistant={msg.id === lastAssistantId}
                isRunning={isRunning}
                onRegenerate={onRegenerate}
                onBlindVerify={onBlindVerify}
                onSwitchBranch={onSwitchBranch}
                onResumeInterrupted={onResumeInterrupted}
                onRespondApproval={onRespondApproval}
                onRespondQuestion={onRespondQuestion}
                onOpenArtifact={onOpenArtifact}
                onApprovePlan={onApprovePlan}
                onSaveCodeToWorkbench={onSaveCodeToWorkbench}
                onFileAction={onFileAction}
                onResolveImagePreview={onResolveImagePreview}
                onOpenLightbox={setLightbox}
                onPreviewCheckpoint={onPreviewCheckpoint}
                onRestoreCheckpoint={onRestoreCheckpoint}
                onQuoteSelection={onQuoteSelection}
                onExportSessionPdf={onExportSessionPdf}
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
