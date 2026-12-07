import React, { useEffect, useMemo, useRef, useState } from "react";
import type { BranchSiblingInfo } from "../../../shared/branch-tree";
import { baseFileName, fileExtBadge, isImagePath, safeJsonParseObj } from "../../../shared/path-utils";
import type {
  ApprovalDecision,
  MultiAgentCollaborationTrace,
  PendingToolApproval,
  PlanHandoffRecord,
  SubagentRunRecord,
  TaskStepItem,
  ThinkingSegment,
  ToolCallRecord,
  WorkspaceCheckpoint,
} from "../../../shared/protocol";
import { renderMarkdownHtml } from "../../lib/markdown";
import { openContextMenu, type ContextMenuItem } from "../ContextMenu";
import { ArrowRightMiniIcon, AsymmetricInfinityMark, BookOpenIcon, ChevronIcon, ChevronLeftIcon, ChevronRightIcon, CodeOpenIcon, CopyIcon, ExternalOpenIcon, FileTextIcon, FolderIcon, FolderOpenIcon, HistoryUndoIcon, ImageFileIcon, MathDifferentialIcon, OpenInPanelIcon, SearchGlassIcon, ShieldIcon, SplitModelIcon, StepCheckIcon, StepDashedCircleIcon, StepFailedCircleIcon, TerminalIcon } from "../Icons";

// 从用户划选的 Range 中精准提取含 KaTeX 原始 LaTeX 的文本，避免双层 MathML 重复
export function extractSelectionWithLatex(containerRoot: HTMLElement): { text: string; rect: DOMRect } | null {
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

export function formatDuration(ms: number): string {
  const sec = Math.max(0.1, ms / 1000);
  return `${sec.toFixed(1)}s`;
}

export function formatStepElapsed(ms: number): string {
  const totalSec = Math.max(1, Math.round(ms / 1000));
  if (totalSec < 60) return `${totalSec}秒`;
  const mins = Math.floor(totalSec / 60);
  return `${mins}分`;
}

export function resolveDeliverableImageUrl(filePath: string, workspaceDir?: string | null): string {
  if (/^(data:|https?:|file:)/iu.test(filePath)) return filePath;
  const norm = filePath.replace(/\\/gu, "/");
  if (norm.startsWith("/")) return `file://${encodeURI(norm)}`;
  if (workspaceDir) {
    const base = workspaceDir.replace(/[/\\]+$/u, "");
    return `file://${encodeURI(`${base}/${norm.replace(/^\.\//u, "")}`)}`;
  }
  return filePath;
}

export function useLiveElapsedMs(startedAt: number | null): number | null {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (startedAt === null) return;
    const id = window.setInterval(() => setNow(Date.now()), 120);
    return () => window.clearInterval(id);
  }, [startedAt]);
  if (startedAt === null) return null;
  return Math.max(0, now - startedAt);
}


export const BranchSwitcher: React.FC<{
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

export const LivePreviewBox: React.FC<{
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

export const ThinkingBlock: React.FC<{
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

export const PlanHandoffsBlock: React.FC<{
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

export const FileTypeGlyph: React.FC<{ filePath: string }> = ({ filePath }) => {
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

export const ToolCallsBlock: React.FC<{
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
    } else if (tc.name === "code_intelligence") {
      if (tc.diffStat) writeCount++;
      else searchCount++;
    } else if (
      tc.name === "run_command" ||
      tc.name === "job_start" ||
      tc.name === "job_output" ||
      tc.name === "job_list" ||
      tc.name === "job_kill"
    ) {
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
            const parsedArgs = !tc.filePath || !tc.searchQuery ? safeJsonParseObj(tc.argsJson) : null;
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
              } else if (tc.name === "code_intelligence") {
                leadingIcon = tc.diffStat ? <FileTextIcon size={12} /> : <SearchGlassIcon size={12} />;
              } else if (tc.name === "browser_automate") {
                leadingIcon = <ExternalOpenIcon size={12} />;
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

function formatCrossStepDependencies(
  dependsOn: string[] | undefined,
  stepIdx: number,
  allSteps: TaskStepItem[],
): string | null {
  if (!dependsOn || dependsOn.length === 0) return null;
  const resolved = dependsOn.map((depId) => {
    const idx = allSteps.findIndex((s) => s.id === depId);
    if (idx >= 0) return { label: `#${idx + 1}`, targetNum: idx + 1 };
    const m = /(?:step_|s)(\d+)$/iu.exec(depId.trim());
    if (m) return { label: `#${m[1]}`, targetNum: Number(m[1]) };
    return { label: depId, targetNum: -1 };
  });
  if (resolved.length === 1 && resolved[0]!.targetNum === stepIdx) {
    return null;
  }
  return `前置 ${resolved.map((r) => r.label).join(", ")}`;
}

export const TaskStepsBlock: React.FC<{
  steps: TaskStepItem[];
  planRevisions?: Array<{ revision: number; reason: string; updatedAt: number }>;
  isStreaming: boolean;
  createdAt: number;
  updatedAt: number;
  hideElapsed?: boolean;
}> = ({ steps, isStreaming }) => {
  const [collapsed, setCollapsed] = useState(false);
  if (!steps || steps.length === 0) return null;

  const doneCount = steps.filter((s) => s.status === "done" || s.status === "skipped").length;
  const failedCount = steps.filter((s) => s.status === "failed").length;
  const allDone = doneCount === steps.length && failedCount === 0;
  const activeStep = steps.find((s) => s.status === "in_progress") ?? steps.find((s) => s.status === "pending");
  const pct = Math.max(0, Math.min(100, Math.round((doneCount / steps.length) * 100)));

  return (
    <div className="v-steps-block v-steps-claude-list">
      <button
        type="button"
        className="v-steps-collapse-head"
        aria-expanded={!collapsed}
        data-running={isStreaming && !allDone ? "true" : "false"}
        data-done={allDone ? "true" : "false"}
        data-failed={failedCount > 0 ? "true" : "false"}
        onClick={() => setCollapsed((v) => !v)}
      >
        <span className="v-steps-icon" aria-hidden="true">
          {failedCount > 0 ? (
            <StepFailedCircleIcon size={13} />
          ) : allDone ? (
            <StepCheckIcon size={13} />
          ) : (
            <StepDashedCircleIcon
              size={13}
              className={isStreaming ? "v-step-dash-active" : undefined}
            />
          )}
        </span>
        <span className="v-steps-collapse-title">执行规划</span>
        <span className="v-steps-progress-pill v-tabular">
          {doneCount}/{steps.length}
        </span>
        <span className="v-steps-mini-bar" aria-hidden="true">
          <span className="v-steps-mini-fill" style={{ width: `${pct}%` }} />
        </span>
        {collapsed ? (
          <span className="v-steps-collapsed-current">
            {failedCount > 0
              ? "存在未通过步骤"
              : allDone
                ? "全部步骤已完成"
                : activeStep
                  ? `正在进行：${activeStep.title}`
                  : "待继续推进"}
          </span>
        ) : null}
        <span className="v-link-affordance">
          <ChevronIcon size={11} rotated={!collapsed} />
        </span>
      </button>

      {!collapsed ? (
        <div className="v-steps-panel">
          {steps.map((step, idx) => {
            const depsText = formatCrossStepDependencies(step.dependsOn, idx, steps);
            return (
              <div key={step.id} className="v-steps-claude-row" data-status={step.status}>
                <span className="v-steps-icon" aria-hidden="true">
                  {step.status === "done" ? (
                    <StepCheckIcon size={13} />
                  ) : step.status === "in_progress" ? (
                    <StepDashedCircleIcon
                      size={13}
                      className={isStreaming ? "v-step-dash-active" : undefined}
                    />
                  ) : step.status === "failed" ? (
                    <StepFailedCircleIcon size={13} />
                  ) : step.status === "skipped" ? (
                    <span className="v-step-skip-dot" />
                  ) : (
                    <StepDashedCircleIcon size={13} />
                  )}
                </span>
                <span className="v-steps-title-wrap">
                  <span className="v-steps-title">{step.title}</span>
                  {depsText ? <span className="v-steps-deps v-tabular">{depsText}</span> : null}
                  {step.note ? <span className="v-steps-note">{step.note}</span> : null}
                </span>
              </div>
            );
          })}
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

export const SubagentBoard: React.FC<{
  runs: SubagentRunRecord[];
  multiAgent?: MultiAgentCollaborationTrace;
  isStreaming: boolean;
}> = ({ runs, multiAgent, isStreaming }) => {
  const [expanded, setExpanded] = useState(true);
  const [openSummaries, setOpenSummaries] = useState<Record<string, boolean>>({});
  const [boardOpen, setBoardOpen] = useState(false);
  if (runs.length === 0) return null;

  const doneCount = runs.filter((r) => r.status === "completed").length;
  const activeCount = runs.filter((r) => r.status === "running" || r.status === "queued").length;
  const running = isStreaming && activeCount > 0;
  const hasBlackboard = Boolean(
    multiAgent && (multiAgent.sharedBlackboard.length > 0 || multiAgent.crossReviewSummary),
  );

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
          {multiAgent && multiAgent.waves > 1 ? ` - 第 ${multiAgent.waves} 波` : ""}
        </span>
      </button>

      {expanded ? (
        <div className="v-subagent-list">
          {multiAgent?.partialFailureNote ? (
            <div className="v-steps-revision-banner" data-tone="warn">
              {multiAgent.partialFailureNote}
            </div>
          ) : null}
          {runs.map((r) => {
            const hasSummary = Boolean(r.outputSummary?.trim());
            const isOpen = openSummaries[r.id] ?? r.status === "completed";
            return (
              <div key={r.id} className="v-subagent-card" data-status={r.status}>
                <div className="v-subagent-card-head">
                  <div style={{ display: "flex", alignItems: "center", gap: 6, minWidth: 0, flex: 1 }}>
                    <span className="v-subagent-role-badge">{r.roleLabel}</span>
                    {r.readOnly ? <span className="v-subagent-readonly-tag">只读</span> : null}
                    {(r.wave ?? 1) > 1 ? (
                      <span className="v-subagent-readonly-tag v-tabular">第 {r.wave} 波</span>
                    ) : null}
                    {r.retried ? <span className="v-subagent-readonly-tag">已自动重试</span> : null}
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

                {(r.toolSummaries?.length ?? 0) > 0 ? (
                  <div className="v-subagent-tools">
                    {(r.toolSummaries ?? []).slice(-4).map((t, i) => (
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
          {hasBlackboard && multiAgent ? (
            <div className="v-subagent-blackboard">
              <button
                type="button"
                className="v-ghost-btn"
                style={{ padding: "2px 6px", fontSize: 11.5, color: "var(--text-muted)" }}
                onClick={() => setBoardOpen((v) => !v)}
              >
                <ChevronIcon size={10} rotated={boardOpen} />
                <span>
                  {boardOpen ? "收起共享上下文与交叉审查" : "查看共享上下文与交叉审查"}
                </span>
              </button>
              {boardOpen ? (
                <div className="v-pattern-card-body">
                  {multiAgent.sharedBlackboard.map((b, i) => (
                    <div key={i} className="v-pattern-stage-summary">
                      [{b.roleLabel}] {b.title}：{b.summary}
                    </div>
                  ))}
                  {multiAgent.crossReviewSummary ? (
                    <div className="v-pattern-stage-note">
                      集成与交叉审查：{multiAgent.crossReviewSummary}
                    </div>
                  ) : null}
                </div>
              ) : null}
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
};

export const ApprovalCard: React.FC<{
  approval: PendingToolApproval;
  onRespond: (approvalId: string, decision: ApprovalDecision, feedback?: string) => Promise<void>;
}> = ({ approval, onRespond }) => {
  const [submitting, setSubmitting] = useState(false);
  const [revising, setRevising] = useState(false);
  const [feedbackDraft, setFeedbackDraft] = useState("");

  const act = async (decision: ApprovalDecision, feedback?: string) => {
    setSubmitting(true);
    try {
      await onRespond(approval.id, decision, feedback);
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

      {revising ? (
        <div className="v-approval-revise-box">
          <input
            type="text"
            className="v-row-input v-approval-revise-input"
            value={feedbackDraft}
            placeholder="输入修改要求或参数调整意见，发回 Vatra 调整后再审核…"
            disabled={submitting}
            onChange={(e) => setFeedbackDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && feedbackDraft.trim() && !submitting) {
                e.preventDefault();
                void act("revise", feedbackDraft);
              }
            }}
          />
          <button
            type="button"
            className="v-ghost-btn"
            style={{ padding: "5px 10px", fontSize: 12 }}
            disabled={submitting}
            onClick={() => setRevising(false)}
          >
            取消
          </button>
          <button
            type="button"
            className="v-primary-btn"
            style={{ padding: "5px 12px", fontSize: 12 }}
            disabled={submitting || !feedbackDraft.trim()}
            onClick={() => void act("revise", feedbackDraft)}
          >
            发回修改
          </button>
        </div>
      ) : null}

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
          onClick={() => setRevising((v) => !v)}
        >
          修改方案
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

export const CheckpointBar: React.FC<{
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
