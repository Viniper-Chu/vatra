import { SubagentBoard } from "./SubagentBoard";
import { WebActivity } from "./WebActivity";
import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  baseFileName,
  extractListFilesEntries,
  formatCleanToolPreview,
  HIDDEN_ORCHESTRATION_TOOLS,
  RAW_ACTION_TARGETS,
  safeJsonParseObj,
  shortenDisplayPath,
} from "../../../shared/path-utils";
import type { ChatMessage, InteractionTelemetryInput, ThinkingSegment, ToolCallRecord } from "../../../shared/protocol";
import {
  aggregateDiffStats,
  deriveLiveStreamingVerb,
  describePreparingTool,
  formatClaudeDuration,
  formatThoughtDuration,
  summarizeClaudeActionBatch,
  summarizeTurnActions,
  type StreamSplitResult,
} from "../../../shared/turn-stream-split";
import { renderMarkdownHtml } from "../../lib/markdown";
import { openContextMenu, type ContextMenuItem } from "../ContextMenu";
import {
  AsymmetricInfinityMark,
  ChevronIcon,
  CloseIcon,
  CopyIcon,
  ExternalOpenIcon,
  FolderOpenIcon,
  OpenInPanelIcon,
  SplitModelIcon,
  TerminalIcon,
  ToolCreateSparkIcon,
  ToolDirTreeIcon,
  ToolEditDiffIcon,
  ToolMcpCubeIcon,
  ToolMemoryPinIcon,
  ToolReadEyeIcon,
  ToolSearchRadarIcon,
  ToolShellBoxIcon,
  ToolShellFailIcon,
  ToolWebGlobeIcon,
} from "../Icons";
import { HoverScrollLabel } from "../HoverScrollLabel";
import {
  formatDuration,
  PlanHandoffsBlock,
  TaskStepsBlock,
} from "./ToolCallsTimeline";
import { UnifiedDiffView } from "./UnifiedDiffView";

export interface InterleavedTurnStreamProps {
  message: ChatMessage;
  workspaceDir?: string | null;
  userImageCount?: number;
  split: StreamSplitResult;
  processOpen: boolean;
  onToggleProcess: () => void;
  onFileAction: (filePath: string, action: "preview" | "open" | "reveal", messageId?: string) => void;
  onRecordTelemetry?: (input: InteractionTelemetryInput) => void;
  onSelectSession?: (sessionId: string) => void;
}

function formatTurnWallDuration(ms: number): string {
  const safeMs = Math.max(0, ms);
  if (safeMs < 60_000) {
    return formatDuration(safeMs);
  }
  return formatClaudeDuration(safeMs);
}

const EXPLORATION_TOOLS = new Set(["read_file", "search_text", "list_files", "search_question_bank"]);
const FILE_MUTATE_TOOLS = new Set(["write_file", "edit_file"]);
const SHELL_TOOLS = new Set(["run_command", "job_start", "job_list", "job_output", "job_kill"]);
const SESSION_MCP_TOOLS = new Set([
  "list_sessions",
  "read_session",
  "configure_session",
  "create_session",
  "send_session_message",
]);

function isExploreTraceTool(tc: ToolCallRecord): boolean {
  if (EXPLORATION_TOOLS.has(tc.name)) return true;
  return tc.name === "code_intelligence" && tc.riskLevel === "read" && !tc.diffStat && !tc.diffPatch;
}

function isFileMutateTraceTool(tc: ToolCallRecord): boolean {
  if (FILE_MUTATE_TOOLS.has(tc.name)) return true;
  return tc.name === "code_intelligence" && Boolean(tc.diffStat || tc.diffPatch || tc.riskLevel === "write");
}

function renderToolIcon(tc: ToolCallRecord): React.ReactNode {
  if (tc.name === "write_file") {
    return tc.fileActionKind === "created" ? <ToolCreateSparkIcon size={13} /> : <ToolEditDiffIcon size={13} />;
  }
  if (tc.name === "edit_file") {
    return <ToolEditDiffIcon size={13} />;
  }
  if (tc.name === "code_intelligence") {
    return isFileMutateTraceTool(tc) ? <ToolEditDiffIcon size={13} /> : <ToolSearchRadarIcon size={13} />;
  }
  if (SHELL_TOOLS.has(tc.name)) {
    return tc.status === "error" || tc.isError ? (
      <ToolShellFailIcon size={13} />
    ) : (
      <ToolShellBoxIcon size={13} />
    );
  }
  if (tc.name === "read_file") return <ToolReadEyeIcon size={13} />;
  if (tc.name === "list_files") return <ToolDirTreeIcon size={13} />;
  if (tc.name === "search_text" || tc.name === "search_question_bank") return <ToolSearchRadarIcon size={13} />;
  if (tc.name === "web_search" || tc.name === "web_fetch" || tc.name === "browser_automate") return <ToolWebGlobeIcon size={13} />;
  if (tc.name === "memory_manage") return <ToolMemoryPinIcon size={13} />;
  if (SESSION_MCP_TOOLS.has(tc.name)) return <SplitModelIcon size={13} />;
  return <ToolMcpCubeIcon size={13} />;
}

function extractShellCommand(tc: ToolCallRecord): string {
  const args = safeJsonParseObj(tc.argsJson);
  const cmd = String(args.command ?? tc.target ?? tc.title ?? "").trim();
  return cmd || tc.name;
}

function summarizeConciseError(output?: string, workspaceDir?: string | null): string {
  const firstLine = (output ?? "").split(/\r?\n/u)[0]?.trim() ?? "";
  if (!firstLine) return "未完成";
  if (/文件不存在/u.test(firstLine)) return "文件不存在";
  if (/目录不存在/u.test(firstLine)) return "目录不存在";
  if (/超出.*工作区|拦截/u.test(firstLine)) return "超出范围已拦截";
  return shortenDisplayPath(firstLine, workspaceDir).slice(0, 48);
}

function summarizeExploreBatch(items: ToolCallRecord[]): string {
  const reads = items.filter((t) => t.name === "read_file").length;
  const searches = items.filter((t) => t.name === "search_text" || t.name === "search_question_bank").length;
  const lists = items.filter((t) => t.name === "list_files").length;
  const codeOps = items.filter((t) => t.name === "code_intelligence").length;
  const parts: string[] = [];
  if (reads > 0) parts.push(`已读取 ${reads} 个文件`);
  if (codeOps > 0) parts.push(`解析代码 ${codeOps} 次`);
  if (searches > 0) parts.push(`检索 ${searches} 次`);
  if (lists > 0) parts.push(`列出 ${lists} 个目录`);
  return parts.join(" ");
}

type ToolRenderSegment =
  | { kind: "explore_group"; items: ToolCallRecord[] }
  | { kind: "single"; item: ToolCallRecord };

function segmentToolsChronologically(items: ToolCallRecord[]): ToolRenderSegment[] {
  const out: ToolRenderSegment[] = [];
  let exploreBuf: ToolCallRecord[] = [];
  const flushExplore = () => {
    if (exploreBuf.length === 0) return;
    if (exploreBuf.length >= 2) {
      out.push({ kind: "explore_group", items: exploreBuf });
    } else {
      out.push({ kind: "single", item: exploreBuf[0]! });
    }
    exploreBuf = [];
  };

  for (const tc of items) {
    if (isExploreTraceTool(tc)) {
      exploreBuf.push(tc);
    } else {
      flushExplore();
      out.push({ kind: "single", item: tc });
    }
  }
  flushExplore();
  return out;
}

const LiveClockTicker: React.FC<{ startedAt: number }> = React.memo(({ startedAt }) => {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [startedAt]);
  return (
    <span className="v-live-run-clock v-tabular">
      {formatClaudeDuration(Math.max(0, now - startedAt))}
    </span>
  );
});

function thoughtDurationMs(seg: ThinkingSegment): number {
  return seg.endedAt ? Math.max(0, seg.endedAt - seg.startedAt) : Math.max(0, seg.durationMs);
}

function thoughtSummaryPreview(text: string): string {
  const flat = text
    .replace(/```[\s\S]*?```/gu, " ")
    .replace(/[#>*`]+/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
  if (!flat) return "";
  return flat.length > 64 ? `${flat.slice(0, 64)}…` : flat;
}

/**
 * Claude 式思考行：完成后折叠为「思考了 N 秒」+ 单行摘要，点击展开为无框弱化正文；
 * 进行中自动展开为底部锚定的短窗口（顶部渐隐），结束后自动收起。
 */
const ThoughtRow: React.FC<{
  segment: ThinkingSegment;
  live: boolean;
  showPhase: boolean;
  onToggle: (expanded: boolean) => void;
}> = React.memo(({ segment, live, showPhase, onToggle }) => {
  const [userOpen, setUserOpen] = useState<boolean | null>(null);
  const open = userOpen ?? live;
  const bodyRef = useRef<HTMLDivElement>(null);
  const [overflowing, setOverflowing] = useState(false);
  const textLen = segment.text.length;

  useEffect(() => {
    if (!live || !open) return;
    const el = bodyRef.current;
    if (!el) return;
    el.scrollTop = el.scrollHeight;
    const next = el.scrollHeight - el.clientHeight > 2;
    if (next !== overflowing) setOverflowing(next);
  }, [live, open, textLen, overflowing]);

  const phaseLabel =
    showPhase && segment.phase === "plan" ? "规划" : showPhase && segment.phase === "execute" ? "执行" : null;
  const label = live ? "正在思考" : formatThoughtDuration(thoughtDurationMs(segment));
  const summaryPreview = !open && !live ? thoughtSummaryPreview(segment.text) : "";

  return (
    <div className="v-thought-row" data-live={live ? "true" : "false"} data-open={open ? "true" : "false"}>
      <button
        type="button"
        className="v-thought-head"
        aria-expanded={open}
        onClick={() => {
          const next = !open;
          setUserOpen(next);
          onToggle(next);
        }}
      >
        {live ? <AsymmetricInfinityMark size={14} active /> : null}
        <span className={live ? "v-shimmer-text" : undefined}>{label}</span>
        {phaseLabel || (showPhase && segment.modelLabel) ? (
          <span className="v-thought-tag">{[phaseLabel, segment.modelLabel].filter(Boolean).join(" ")}</span>
        ) : null}
        {summaryPreview ? <span className="v-thought-summary">{summaryPreview}</span> : null}
        <ChevronIcon size={11} rotated={open} />
      </button>
      {open && segment.text.trim() ? (
        <div
          ref={bodyRef}
          className="v-thought-body v-scroll"
          data-live={live ? "true" : "false"}
          data-overflow={live && overflowing ? "true" : "false"}
        >
          {segment.text}
          {live ? <span className="v-stream-cursor" aria-hidden="true" /> : null}
        </div>
      ) : null}
    </div>
  );
});

/** 中途叙述：与 Claude 一致直接以正文呈现在时间线里，不再加折叠箭头。 */
const TimelineNarration: React.FC<{ text: string; workspaceDir?: string | null }> = React.memo(
  ({ text, workspaceDir }) => {
    const html = useMemo(() => renderMarkdownHtml(text, { workspaceDir }), [text, workspaceDir]);
    return <div className="v-prose v-tl-narration" dangerouslySetInnerHTML={{ __html: html }} />;
  },
);

type TimelineIconKind = "thought" | "narration" | "read" | "search" | "edit" | "shell" | "web" | "plan" | "agents" | "error" | "other";

function iconKindForTools(items: ToolCallRecord[]): TimelineIconKind {
  const visible = items.filter((tc) => !HIDDEN_ORCHESTRATION_TOOLS.has(tc.name));
  if (visible.some((tc) => tc.status === "error" || tc.isError) && visible.every((tc) => tc.status !== "running")) {
    if (visible.every((tc) => tc.status === "error" || tc.isError)) return "error";
  }
  if (visible.some((tc) => isFileMutateTraceTool(tc))) return "edit";
  if (visible.some((tc) => SHELL_TOOLS.has(tc.name))) return "shell";
  if (visible.some((tc) => tc.name === "web_search" || tc.name === "web_fetch" || tc.name === "browser_automate")) return "web";
  if (visible.some((tc) => tc.name === "search_text" || tc.name === "search_question_bank")) return "search";
  if (visible.some((tc) => isExploreTraceTool(tc))) return "read";
  return "other";
}

const TimelineItem: React.FC<{ kind: TimelineIconKind; live?: boolean; children: React.ReactNode }> = ({
  kind,
  live,
  children,
}) => (
  <div className="v-tl-item" data-kind={kind} data-live={live ? "true" : "false"}>
    <div className="v-tl-body">{children}</div>
  </div>
);

export const InterleavedTurnStream: React.FC<InterleavedTurnStreamProps> = ({
  message,
  workspaceDir,
  userImageCount = 0,
  split,
  processOpen,
  onToggleProcess,
  onFileAction,
  onRecordTelemetry,
  onSelectSession,
}) => {
  const [expandedToolIds, setExpandedToolIds] = useState<Record<string, boolean>>({});
  const [expandedGroups, setExpandedGroups] = useState<Record<string, boolean>>({});
  const [expandedRollups, setExpandedRollups] = useState<Record<string, boolean>>({});

  const isStreaming = message.status === "streaming";
  const thinkingSegments = message.thinkingSegments;
  const visibleThoughts = useMemo(
    () => thinkingSegments.filter((s) => s.text.trim().length > 0 || (!s.endedAt && isStreaming)),
    [thinkingSegments, isStreaming],
  );
  // 旧数据只有 reasoningRaw、没有分段时，合成一个只读分段以便统一渲染
  const legacyThought = useMemo<ThinkingSegment | null>(() => {
    if (thinkingSegments.length > 0) return null;
    const raw = (message.reasoningRaw ?? "").trim();
    if (!raw) return null;
    return { index: 0, text: raw, startedAt: message.createdAt, endedAt: message.createdAt, durationMs: 0, tokens: 0 };
  }, [thinkingSegments.length, message.reasoningRaw, message.createdAt]);
  const showPhaseTags = useMemo(
    () => new Set(visibleThoughts.map((s) => `${s.phase ?? ""}|${s.modelLabel ?? ""}`)).size > 1,
    [visibleThoughts],
  );

  const diffTotals = useMemo(
    () => aggregateDiffStats(message.toolCalls ?? []),
    [message.toolCalls],
  );
  const liveVerb = useMemo(() => deriveLiveStreamingVerb(message), [message]);
  const actionSummary = useMemo(() => summarizeTurnActions(message.toolCalls ?? []), [message.toolCalls]);

  const headerLabel = useMemo(() => {
    if (isStreaming) return { title: liveVerb, meta: "" };
    const wallMs = Math.max(0, message.updatedAt - message.createdAt);
    const thoughtMs = thinkingSegments.reduce((sum, seg) => sum + thoughtDurationMs(seg), 0);
    const displayMs = wallMs >= 100 ? wallMs : thoughtMs > 0 ? thoughtMs : wallMs;
    const stoppedNote = message.status === "stopped" ? "（已停止）" : "";
    if (actionSummary) {
      return { title: `${actionSummary}${stoppedNote}`, meta: formatTurnWallDuration(displayMs) };
    }
    if (thoughtMs > 0 || legacyThought) {
      return { title: `${formatThoughtDuration(thoughtMs || displayMs)}${stoppedNote}`, meta: "" };
    }
    return { title: `用时 ${formatTurnWallDuration(displayMs)}${stoppedNote}`, meta: "" };
  }, [
    isStreaming,
    liveVerb,
    actionSummary,
    legacyThought,
    message.updatedAt,
    message.createdAt,
    message.status,
    thinkingSegments,
  ]);

  const handleToggleThoughtTelemetry = (expanded: boolean) => {
    onRecordTelemetry?.({
      eventType: "thinking_toggle",
      sessionId: message.sessionId,
      messageId: message.id,
      detail: { expanded },
    });
  };

  const toggleDiffOrOutput = (tc: ToolCallRecord, isDiffRow: boolean) => {
    const currentlyOpen = expandedToolIds[tc.id] ?? (tc.isError && SHELL_TOOLS.has(tc.name));
    const next = !currentlyOpen;
    setExpandedToolIds((prev) => ({ ...prev, [tc.id]: next }));
    if (isDiffRow) {
      onRecordTelemetry?.({
        eventType: "inline_diff_toggle",
        sessionId: message.sessionId,
        messageId: message.id,
        detail: { toolId: tc.id, filePath: tc.filePath ?? tc.target, expanded: next },
      });
    }
  };

  const openRowMenu = (e: React.MouseEvent, tc: ToolCallRecord) => {
    e.preventDefault();
    e.stopPropagation();
    const args = safeJsonParseObj(tc.argsJson);
    const fp = tc.filePath || (typeof args.path === "string" ? args.path : "");
    const items: ContextMenuItem[] = [];
    if (fp && (tc.name === "read_file" || isFileMutateTraceTool(tc) || tc.name === "browser_automate")) {
      items.push(
        {
          id: "it-preview",
          label: "在右侧工作台预览",
          icon: <OpenInPanelIcon size={13} />,
          onSelect: () => onFileAction(fp, "preview", message.id),
        },
        {
          id: "it-open",
          label: "用系统默认应用打开",
          icon: <ExternalOpenIcon size={13} />,
          onSelect: () => onFileAction(fp, "open", message.id),
        },
        {
          id: "it-reveal",
          label: "在访达中显示",
          icon: <FolderOpenIcon size={13} />,
          onSelect: () => onFileAction(fp, "reveal", message.id),
        },
        {
          id: "it-copy-fp",
          label: "复制文件路径",
          icon: <CopyIcon size={13} />,
          onSelect: () => navigator.clipboard.writeText(fp),
        },
      );
    } else if (SHELL_TOOLS.has(tc.name)) {
      const cmd = extractShellCommand(tc);
      items.push({
        id: "it-copy-cmd",
        label: "复制命令",
        icon: <TerminalIcon size={13} />,
        onSelect: () => navigator.clipboard.writeText(cmd),
      });
    }
    if (tc.output?.trim()) {
      if (items.length > 0) items.push({ id: "it-sep", separator: true });
      items.push({
        id: "it-copy-out",
        label: "复制工具输出",
        icon: <CopyIcon size={13} />,
        onSelect: () => navigator.clipboard.writeText(tc.output!),
      });
    }
    if (items.length > 0) openContextMenu(e.clientX, e.clientY, items);
  };

  const renderSingleTool = (tc: ToolCallRecord) => {
    const args = safeJsonParseObj(tc.argsJson);
    const filePath = tc.filePath || (typeof args.path === "string" ? args.path : tc.target || "");
    const displayFile = filePath ? baseFileName(filePath) : tc.target;
    const isFileEdit = isFileMutateTraceTool(tc);
    const isShell = SHELL_TOOLS.has(tc.name);

    if (isShell) {
      const rawCmd = extractShellCommand(tc);
      const firstLine =
        rawCmd
          .split(/\r?\n/u)
          .map((line) => line.trim())
          .find((line) => line && !line.startsWith("#!")) ?? rawCmd;
      const displayCmd = shortenDisplayPath(firstLine, workspaceDir);
      const failed = tc.status === "error" || Boolean(tc.isError);
      const running = tc.status === "running";
      const expanded = expandedToolIds[tc.id] ?? false;
      const cleanOut = formatCleanToolPreview({
        name: tc.name,
        output: tc.output,
        target: tc.target,
        workspaceDir,
      });

      return (
        <div
          key={tc.id}
          className="v-shell-card"
          data-status={failed ? "error" : running ? "running" : "ok"}
          data-expanded={expanded ? "true" : "false"}
          onContextMenu={(e) => openRowMenu(e, tc)}
        >
          <button
            type="button"
            className="v-shell-head"
            onClick={() => cleanOut && toggleDiffOrOutput(tc, false)}
            aria-expanded={expanded}
          >
            <span className="v-trace-tool-badge" data-kind={failed ? "error" : "shell"}>
              {renderToolIcon(tc)}
            </span>
            <code className="v-shell-cmd" title={rawCmd}>$ {displayCmd}</code>
            <span className="v-shell-meta v-tabular">
              {running ? (
                <span className="v-shell-pill" data-tone="running">运行中…</span>
              ) : failed ? (
                <span className="v-shell-pill" data-tone="error">
                  <CloseIcon size={10} />
                  <span>失败</span>
                </span>
              ) : null}
              {cleanOut ? (
                <span className="v-shell-chevron">
                  <ChevronIcon size={12} rotated={expanded} />
                </span>
              ) : null}
            </span>
          </button>
          {expanded && cleanOut ? (
            <pre className="v-shell-out v-scroll">{cleanOut}</pre>
          ) : null}
        </div>
      );
    }

    if (isFileEdit) {
      const hasDiffContent = Boolean(tc.diffPatch || tc.output?.trim());
      const expanded = Boolean(expandedToolIds[tc.id]);
      const verb =
        tc.status === "running"
          ? tc.name === "write_file"
            ? "正在写入"
            : "正在编辑"
          : tc.fileActionKind === "created"
            ? "已新建"
            : tc.name === "write_file"
              ? "已更新"
              : "已编辑";

      return (
        <div key={tc.id} className="v-edit-trace-item" onContextMenu={(e) => openRowMenu(e, tc)}>
          <div className="v-edit-trace-row">
            <span className="v-trace-tool-badge" data-kind={tc.fileActionKind === "created" ? "create" : "edit"}>
              {renderToolIcon(tc)}
            </span>
            <span className="v-trace-verb">{verb}</span>
            {filePath ? (
              <button
                type="button"
                className="v-trace-file-btn"
                title={`点击在工作台预览：${filePath}`}
                onClick={(e) => {
                  e.stopPropagation();
                  onFileAction(filePath, "preview", message.id);
                }}
              >
                <HoverScrollLabel text={displayFile || ""} />
              </button>
            ) : (
              <HoverScrollLabel className="v-trace-target-name" text={displayFile || ""} />
            )}
            {tc.diffStat && (tc.diffStat.added > 0 || tc.diffStat.removed > 0) ? (
              <span className="v-trace-diff v-tabular">
                {tc.diffStat.added > 0 ? <span className="v-diff-add">+{tc.diffStat.added}</span> : null}
                {tc.diffStat.removed > 0 ? <span className="v-diff-del">-{tc.diffStat.removed}</span> : null}
              </span>
            ) : null}
            {hasDiffContent ? (
              <button
                type="button"
                className="v-edit-diff-toggle"
                aria-expanded={expanded}
                title={expanded ? "收起行级变更" : "展开查看 +/- 变更"}
                onClick={() => toggleDiffOrOutput(tc, true)}
              >
                <ChevronIcon size={12} rotated={expanded} />
              </button>
            ) : null}
          </div>
          {expanded ? (
            <div className="v-inline-diff-panel">
              {tc.diffPatch ? (
                <UnifiedDiffView diffPatch={tc.diffPatch} filePath={filePath} maxHeight={260} />
              ) : tc.output ? (
                <pre className="v-trace-output v-scroll">{tc.output}</pre>
              ) : null}
            </div>
          ) : null}
        </div>
      );
    }

    const isReadFile = tc.name === "read_file";
    const isRowError = tc.status === "error" || Boolean(tc.isError);
    const canJumpFile = Boolean(filePath) && (isReadFile || tc.name === "search_text");
    const listEntries =
      tc.name === "list_files" && tc.output ? extractListFilesEntries(tc.output, filePath || tc.target) : [];
    const cleanOut =
      isReadFile || !tc.output?.trim()
        ? ""
        : formatCleanToolPreview({
            name: tc.name,
            output: tc.output,
            target: tc.target,
            filePath,
            workspaceDir,
          });
    const expanded = Boolean(expandedToolIds[tc.id]);
    const hasOut = Boolean(cleanOut);

    const labelNode = (() => {
      if (isReadFile) {
        return (
          <>
            <span className="v-trace-verb">
              {tc.status === "running" ? "正在读取" : isRowError ? "未读取" : "已读取"}
            </span>
            {canJumpFile && !isRowError ? (
              <button
                type="button"
                className="v-trace-file-btn"
                title={`点击在工作台预览：${filePath}`}
                onClick={(e) => {
                  e.stopPropagation();
                  onFileAction(filePath, "preview", message.id);
                }}
              >
                <HoverScrollLabel text={displayFile || ""} />
              </button>
            ) : (
              <HoverScrollLabel className="v-trace-target-name" text={displayFile || ""} title={shortenDisplayPath(filePath, workspaceDir)} />
            )}
            {tc.lineRange && !isRowError ? <span className="v-trace-range v-tabular">#{tc.lineRange}</span> : null}
            {isRowError ? (
              <span className="v-trace-err-note" title={shortenDisplayPath(tc.output ?? "", workspaceDir)}>
                {summarizeConciseError(tc.output, workspaceDir)}
              </span>
            ) : null}
          </>
        );
      }
      if (tc.name === "search_text") {
        const q = tc.searchQuery || (typeof args.query === "string" ? args.query : "");
        return (
          <>
            <span className="v-trace-verb">已在</span>
            {canJumpFile ? (
              <button
                type="button"
                className="v-trace-file-btn"
                title={shortenDisplayPath(filePath, workspaceDir)}
                onClick={(e) => {
                  e.stopPropagation();
                  onFileAction(filePath, "preview", message.id);
                }}
              >
                <HoverScrollLabel text={displayFile || "工作区"} />
              </button>
            ) : (
              <HoverScrollLabel className="v-trace-target-name" text={displayFile || "工作区"} />
            )}
            <span className="v-trace-verb">中搜索</span>
            {q ? <code className="v-trace-query">{q.slice(0, 44)}</code> : null}
          </>
        );
      }
      if (tc.name === "list_files") {
        return (
          <>
            <span className="v-trace-verb">已列出</span>
            <span className="v-trace-target-name" title={shortenDisplayPath(filePath || tc.target || "", workspaceDir)}>
              {displayFile || "根目录"}
            </span>
            {listEntries.length > 0 ? (
              <span className="v-trace-count-note v-tabular">（{listEntries.length} 项）</span>
            ) : null}
          </>
        );
      }
      if (tc.name === "web_search" || tc.name === "web_fetch") {
        const targetText = String(args.query ?? args.url ?? tc.target ?? "").slice(0, 60);
        return (
          <>
            <span className="v-trace-verb">{tc.name === "web_search" ? "已联网检索" : "已读取网页"}</span>
            <span className="v-trace-target-name">{targetText}</span>
          </>
        );
      }
      if (tc.name === "memory_manage") {
        const op = String(args.action ?? "list");
        return (
          <>
            <span className="v-trace-verb">
              {op === "save" ? "已写入长期记忆" : op === "delete" ? "已删除记忆" : "已检索长期记忆"}
            </span>
            {args.name ? <span className="v-trace-target-name">{String(args.name)}</span> : null}
          </>
        );
      }
      if (SESSION_MCP_TOOLS.has(tc.name)) {
        const targetSid = tc.target?.startsWith("sess_") ? tc.target : "";
        return (
          <>
            <span className="v-trace-verb">{tc.title}</span>
            {targetSid && onSelectSession ? (
              <button
                type="button"
                className="v-ghost-btn v-trace-jump-btn"
                title={`切换至会话：${targetSid}`}
                onClick={(e) => {
                  e.stopPropagation();
                  onSelectSession(targetSid);
                }}
              >
                切换至该会话
              </button>
            ) : tc.target ? (
              <span className="v-trace-target-name">{tc.target.slice(0, 56)}</span>
            ) : null}
          </>
        );
      }
      const cleanTarget =
        tc.target && !RAW_ACTION_TARGETS.has(tc.target.trim())
          ? shortenDisplayPath(tc.target, workspaceDir)
          : "";
      return (
        <>
          <span className="v-trace-verb">{tc.title}</span>
          {tc.name === "browser_automate" && tc.filePath ? (
            <button
              type="button"
              className="v-trace-file-btn"
              title={`点击在工作台查看截图：${tc.filePath}`}
              onClick={(e) => {
                e.stopPropagation();
                onFileAction(tc.filePath!, "preview", message.id);
              }}
            >
              <HoverScrollLabel text={baseFileName(tc.filePath)} />
            </button>
          ) : cleanTarget ? (
            <HoverScrollLabel className="v-trace-target-name" text={cleanTarget} />
          ) : null}
        </>
      );
    })();

    const canClickRow = (isReadFile && !isRowError && Boolean(filePath)) || hasOut;
    return (
      <div
        key={tc.id}
        className="v-trace-row"
        data-status={tc.status}
        data-expanded={expanded ? "true" : "false"}
        onContextMenu={(e) => openRowMenu(e, tc)}
      >
        <div
          className="v-trace-row-head"
          role={canClickRow ? "button" : undefined}
          tabIndex={canClickRow ? 0 : undefined}
          onClick={() => {
            if (isReadFile && !isRowError && filePath) {
              onFileAction(filePath, "preview", message.id);
              return;
            }
            if (hasOut) toggleDiffOrOutput(tc, false);
          }}
        >
          <span className="v-trace-tool-badge" data-kind={isRowError ? "error" : "info"}>
            {renderToolIcon(tc)}
          </span>
          <span className="v-trace-content">{labelNode}</span>
          {tc.status === "running" ? <span className="v-trace-spinner" /> : null}
          {hasOut && tc.status !== "running" ? (
            <span className="v-trace-row-chevron">
              <ChevronIcon size={11} rotated={expanded} />
            </span>
          ) : null}
        </div>
        {expanded && hasOut ? <pre className="v-trace-output v-scroll">{cleanOut}</pre> : null}
      </div>
    );
  };

  const renderToolList = (items: ToolCallRecord[], keyPrefix: string) => {
    const visibleItems = items.filter((tc) => !HIDDEN_ORCHESTRATION_TOOLS.has(tc.name));
    if (visibleItems.length === 0) return null;
    const segs = segmentToolsChronologically(visibleItems);
    return (
      <div className="v-interleaved-tools">
        {segs.map((seg, idx) => {
          if (seg.kind === "single") {
            return renderSingleTool(seg.item);
          }
          const gk = `${keyPrefix}-${idx}`;
          const open = expandedGroups[gk] ?? seg.items.some((i) => i.status === "running");
          return (
            <div key={gk} className="v-explore-group" data-expanded={open ? "true" : "false"}>
              <button
                type="button"
                className="v-explore-group-head"
                aria-expanded={open}
                onClick={() => setExpandedGroups((prev) => ({ ...prev, [gk]: !open }))}
              >
                <span className="v-trace-tool-badge" data-kind="info">
                  <ToolReadEyeIcon size={12} />
                </span>
                <span>{summarizeExploreBatch(seg.items)}</span>
                <ChevronIcon size={12} rotated={open} />
              </button>
              {open ? (
                <div className="v-explore-group-body">{seg.items.map(renderSingleTool)}</div>
              ) : null}
            </div>
          );
        })}
      </div>
    );
  };

  type ProcessBlock =
    | { kind: "narration"; key: string; text: string; at?: number }
    | { kind: "plan"; key: string; at?: number }
    | { kind: "children"; key: string; at?: number }
    | { kind: "tools" | "web"; key: string; items: ToolCallRecord[]; at?: number }
    | { kind: "thought"; key: string; segment: ThinkingSegment; at: number };

  const processBlocks = useMemo(() => {
    const out: ProcessBlock[] = [];
    const firstStart = (items: ToolCallRecord[]): number | undefined => {
      let min = Number.POSITIVE_INFINITY;
      for (const tc of items) if (Number.isFinite(tc.startedAt) && tc.startedAt > 0) min = Math.min(min, tc.startedAt);
      return Number.isFinite(min) ? min : undefined;
    };
    const append = (items: ToolCallRecord[]) => {
      for (const tc of items) {
        if (HIDDEN_ORCHESTRATION_TOOLS.has(tc.name)) continue;
        if (tc.name === "delegate_subagents" && message.subagentRuns?.some(r => r.parentToolCallId === tc.id)) {
          out.push({ kind: "children", key: tc.id, at: tc.startedAt });
          continue;
        }
        const kind = tc.name === "web_search" || tc.name === "web_fetch" ? "web" : "tools";
        const last = out.at(-1);
        if (last && last.kind === kind) last.items.push(tc);
        else out.push({ kind, key: tc.id, items: [tc], at: tc.startedAt });
      }
    };
    let planPlaced = false;
    for (const st of split.interleavedSteps) {
      if (st.narration) {
        const t0 = firstStart(st.toolCalls);
        out.push({ kind: "narration", key: "nar-" + st.stepIndex, text: st.narration, at: t0 !== undefined ? t0 - 1 : undefined });
      }
      if (st.planAt !== undefined) {
        append(st.toolCalls.slice(0, st.planAt));
        out.push({ kind: "plan", key: "plan" });
        planPlaced = true;
        append(st.toolCalls.slice(st.planAt));
      } else append(st.toolCalls);
    }
    append(split.trailingToolCalls);
    if (!planPlaced && message.taskSteps?.length) {
      // Inherited steps exist at handoff. A fresh update may arrive just before its tool record.
      if (message.planHandoffs?.length) out.unshift({ kind: "plan", key: "plan", at: Number.NEGATIVE_INFINITY });
      else out.push({ kind: "plan", key: "plan" });
    }
    for (const run of message.subagentRuns ?? []) {
      if (!out.some(b => b.kind === "children" && b.key === run.parentToolCallId)) {
        out.push({ kind: "children", key: run.parentToolCallId });
      }
    }

    // 按时间把思考分段插回到动作之间，还原「思考 → 叙述 → 动作 → 思考 …」的真实先后顺序
    const thoughts = [...visibleThoughts, ...(legacyThought ? [legacyThought] : [])].sort(
      (a, b) => a.startedAt - b.startedAt,
    );
    if (thoughts.length === 0) return out;
    const merged: ProcessBlock[] = [];
    let cursorAt = Number.NEGATIVE_INFINITY;
    let ti = 0;
    for (const blk of out) {
      const at = blk.at ?? cursorAt;
      cursorAt = Math.max(cursorAt, at);
      while (ti < thoughts.length && thoughts[ti]!.startedAt < at) {
        const seg = thoughts[ti++]!;
        merged.push({ kind: "thought", key: `thought-${seg.index}`, segment: seg, at: seg.startedAt });
      }
      merged.push(blk);
    }
    while (ti < thoughts.length) {
      const seg = thoughts[ti++]!;
      merged.push({ kind: "thought", key: `thought-${seg.index}`, segment: seg, at: seg.startedAt });
    }
    return merged;
  }, [split.interleavedSteps, split.trailingToolCalls, message.taskSteps, message.planHandoffs, message.subagentRuns, visibleThoughts, legacyThought]);

  const renderClaudeToolRollup = (items: ToolCallRecord[], blkKey: string) => {
    const summary = summarizeClaudeActionBatch(items, workspaceDir);
    if (!summary.text) return null;
    const open = Boolean(expandedRollups[blkKey]);
    return (
      <div
        key={blkKey}
        className="v-claude-rollup"
        data-expanded={open ? "true" : "false"}
        data-failed={summary.failedCount > 0 ? "true" : "false"}
      >
        <button
          type="button"
          className="v-claude-rollup-head"
          aria-expanded={open}
          onClick={() => setExpandedRollups((prev) => ({ ...prev, [blkKey]: !open }))}
        >
          <span
            className={summary.running ? "v-shimmer-text v-claude-rollup-label" : "v-claude-rollup-label"}
            title={summary.text}
          >
            {summary.text}
          </span>
          {summary.added > 0 || summary.removed > 0 ? (
            <span className="v-rollup-diff v-tabular">
              {summary.added > 0 ? <span className="v-diff-add">+{summary.added}</span> : null}
              {summary.removed > 0 ? <span className="v-diff-del">-{summary.removed}</span> : null}
            </span>
          ) : null}
          <ChevronIcon size={11} rotated={open} />
        </button>
        {open ? (
          <div className="v-claude-rollup-detail">{renderToolList(items, blkKey)}</div>
        ) : null}
      </div>
    );
  };

  const hasContent = userImageCount > 0 || split.hasProcessContent;
  if (!hasContent) return null;

  const taskSteps = message.taskSteps ?? [];
  const activeTaskStep = taskSteps.find((s) => s.status === "in_progress");
  const runningHeaderTitle = activeTaskStep
    ? `${liveVerb} — ${activeTaskStep.title}`
    : liveVerb;

  // 纯思考（无动作、无图像、无规划）时与 Claude 一致：只显示一行「思考了 N 秒」，不再套一层过程抬头
  const soloThought =
    userImageCount === 0 &&
    !(message.planHandoffs?.length) &&
    !message.preparingTool &&
    processBlocks.length === 1 &&
    processBlocks[0]!.kind === "thought"
      ? processBlocks[0]!.segment
      : null;
  if (soloThought) {
    const live = isStreaming && !soloThought.endedAt;
    return (
      <div className="v-turn-process" data-solo="true" data-streaming={isStreaming ? "true" : "false"}>
        <ThoughtRow segment={soloThought} live={live} showPhase={false} onToggle={handleToggleThoughtTelemetry} />
      </div>
    );
  }

  const preparing = isStreaming && message.preparingTool &&
    !(message.toolCalls ?? []).some((tc) => tc.id === message.preparingTool!.callId)
    ? message.preparingTool
    : null;

  const renderProcessSegmentList = () => {
    const groups: Array<
      | { kind: "narration"; key: string; text: string }
      | { kind: "table"; key: string; items: React.ReactNode[]; live: boolean }
    > = [];
    const pushTableRow = (keyHint: string, node: React.ReactNode, rowLive = false) => {
      const prev = groups.at(-1);
      if (prev && prev.kind === "table") {
        prev.items.push(node);
        if (rowLive) prev.live = true;
      } else {
        groups.push({ kind: "table", key: keyHint, items: [node], live: rowLive });
      }
    };

    if (userImageCount > 0) {
      pushTableRow(
        "user-images",
        <TimelineItem key="user-images" kind="read">
          <div className="v-claude-static-line">已读取 {userImageCount} 张图像</div>
        </TimelineItem>,
      );
    }

    if ((message.planHandoffs?.length ?? 0) > 0) {
      const handoffLive = isStreaming && message.planHandoffs!.some((h) => h.status !== "completed");
      pushTableRow(
        "plan-handoffs",
        <TimelineItem key="plan-handoffs" kind="plan" live={handoffLive}>
          <PlanHandoffsBlock handoffs={message.planHandoffs ?? []} isStreaming={isStreaming} />
        </TimelineItem>,
        handoffLive,
      );
    }

    processBlocks.map((blk) => {
      if (blk.kind === "narration") {
        groups.push({ kind: "narration", key: blk.key, text: blk.text });
        return;
      }
      if (blk.kind === "thought") {
        const live = isStreaming && !blk.segment.endedAt;
        pushTableRow(
          blk.key,
          <TimelineItem key={blk.key} kind="thought" live={live}>
            <ThoughtRow
              segment={blk.segment}
              live={live}
              showPhase={showPhaseTags}
              onToggle={handleToggleThoughtTelemetry}
            />
          </TimelineItem>,
          live,
        );
        return;
      }
      if (blk.kind === "plan") {
        pushTableRow(
          blk.key,
          <TimelineItem key={blk.key} kind="plan" live={isStreaming}>
            <TaskStepsBlock
              steps={taskSteps}
              planRevisions={message.patternTrace?.planRevisions}
              isStreaming={isStreaming}
              createdAt={message.createdAt}
              updatedAt={message.updatedAt}
              hideElapsed
            />
          </TimelineItem>,
          isStreaming,
        );
        return;
      }
      if (blk.kind === "children") {
        pushTableRow(
          blk.key,
          <TimelineItem key={blk.key} kind="agents" live={isStreaming}>
            <SubagentBoard
              sessionId={message.sessionId}
              calls={message.toolCalls}
              runs={(message.subagentRuns ?? []).filter((r) => r.parentToolCallId === blk.key)}
              multiAgent={
                message.subagentRuns?.at(-1)?.parentToolCallId === blk.key
                  ? message.patternTrace?.multiAgent
                  : undefined
              }
              isStreaming={isStreaming}
            />
          </TimelineItem>,
          isStreaming,
        );
        return;
      }
      if (blk.kind === "web") {
        const webLive = blk.items.some((i) => i.status === "running");
        pushTableRow(
          blk.key,
          <TimelineItem key={blk.key} kind="web" live={webLive}>
            <WebActivity items={blk.items} />
          </TimelineItem>,
          webLive,
        );
        return;
      }
      const rollup = renderClaudeToolRollup(blk.items, blk.key);
      if (!rollup) return;
      const toolLive = blk.items.some((i) => i.status === "running");
      pushTableRow(
        blk.key,
        <TimelineItem key={blk.key} kind={iconKindForTools(blk.items)} live={toolLive}>
          {rollup}
        </TimelineItem>,
        toolLive,
      );
    });

    if (preparing) {
      pushTableRow(
        `prep-${preparing.callId}`,
        <TimelineItem
          key={`prep-${preparing.callId}`}
          kind={iconKindForTools([{ name: preparing.toolName, status: "running" } as ToolCallRecord])}
          live
        >
          <div className="v-tl-preparing v-shimmer-text">{describePreparingTool(preparing.toolName)}</div>
        </TimelineItem>,
        true,
      );
    }

    return groups.map((g) => {
      if (g.kind === "narration") {
        return (
          <div key={g.key} className="v-interleaved-narration">
            <TimelineNarration text={g.text} workspaceDir={workspaceDir} />
          </div>
        );
      }
      return (
        <div key={g.key} className="v-tl" data-live={g.live ? "true" : "false"}>
          {g.items}
        </div>
      );
    });
  };

  const processBodyNode = (
    <div className="v-turn-process-body" data-live={isStreaming ? "true" : "false"}>
      {renderProcessSegmentList()}
    </div>
  );

  return (
    <div
      className="v-turn-process"
      data-open={processOpen ? "true" : "false"}
      data-streaming={isStreaming ? "true" : "false"}
    >
      {isStreaming ? (
        <button
          type="button"
          className="v-live-run-header v-tabular"
          aria-expanded={processOpen}
          title={processOpen ? "收起实时过程" : "展开查看实时过程"}
          onClick={onToggleProcess}
        >
          <AsymmetricInfinityMark size={18} active />
          <span className="v-live-run-title v-shimmer-text">{runningHeaderTitle}</span>
          <LiveClockTicker startedAt={message.createdAt} />
          {diffTotals.added > 0 || diffTotals.removed > 0 ? (
            <span className="v-rollup-diff">
              {diffTotals.added > 0 ? <span className="v-diff-add">+{diffTotals.added}</span> : null}
              {diffTotals.removed > 0 ? <span className="v-diff-del">-{diffTotals.removed}</span> : null}
            </span>
          ) : null}
          <ChevronIcon size={11} rotated={processOpen} />
        </button>
      ) : (
        <button
          type="button"
          className="v-ghost-btn v-process-toggle v-claude-collapse-toggle v-tabular"
          aria-expanded={processOpen}
          title={processOpen ? "收起思考与执行过程" : "展开查看思考与执行过程"}
          onClick={onToggleProcess}
        >
          <span className="v-process-toggle-title">{headerLabel.title}</span>
          {headerLabel.meta ? <span className="v-process-toggle-meta v-tabular">{headerLabel.meta}</span> : null}
          {diffTotals.added > 0 || diffTotals.removed > 0 ? (
            <span className="v-rollup-diff">
              {diffTotals.added > 0 ? <span className="v-diff-add">+{diffTotals.added}</span> : null}
              {diffTotals.removed > 0 ? <span className="v-diff-del">-{diffTotals.removed}</span> : null}
            </span>
          ) : null}
          <ChevronIcon size={11} rotated={processOpen} />
        </button>
      )}
      {processOpen ? processBodyNode : null}
    </div>
  );
};
