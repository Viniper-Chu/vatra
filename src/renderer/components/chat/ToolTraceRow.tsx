import React from "react";
import {
  baseFileName,
  extractListFilesEntries,
  formatCleanToolPreview,
  safeJsonParseObj,
  shortenDisplayPath,
} from "../../../shared/path-utils";
import type { ToolCallRecord } from "../../../shared/protocol";
import {
  fileEditVerb,
  fileReadVerb,
} from "../../../shared/turn-stream-split";
import {
  ChevronIcon,
  CloseIcon,
  SplitModelIcon,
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
import { UnifiedDiffView } from "./UnifiedDiffView";

import { SEARCH_TOOLS, WEB_TOOLS, WEB_ACTIVITY_TOOLS, isFileEditCall, SHELL_TOOLS, SESSION_TOOLS, RAW_ACTION_TARGETS } from "../../../shared/tool-taxonomy";
import { DiffCounts } from "../DiffCounts";

/**
 * 过程流中单个工具调用的一行（命令、改写、读取、检索、联网、会话等各自的展示与展开内容）。
 * 展开状态与右键菜单由外层过程流持有，经回调传入。
 */
interface ToolTraceRowProps {
  tc: ToolCallRecord;
  workspaceDir?: string | null;
  messageId: string;
  expanded: boolean;
  onFileAction: (filePath: string, action: "preview" | "open" | "reveal", messageId?: string) => void;
  onSelectSession?: (sessionId: string) => void;
  onToggle: (tc: ToolCallRecord, isDiffRow: boolean) => void;
  onRowMenu: (e: React.MouseEvent, tc: ToolCallRecord) => void;
}

function renderToolIcon(tc: ToolCallRecord): React.ReactNode {
  if (tc.name === "write_file") {
    return tc.fileActionKind === "created" ? <ToolCreateSparkIcon size={13} /> : <ToolEditDiffIcon size={13} />;
  }
  if (tc.name === "edit_file") {
    return <ToolEditDiffIcon size={13} />;
  }
  if (tc.name === "code_intelligence") {
    return isFileEditCall(tc) ? <ToolEditDiffIcon size={13} /> : <ToolSearchRadarIcon size={13} />;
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
  if (SEARCH_TOOLS.has(tc.name)) return <ToolSearchRadarIcon size={13} />;
  if (WEB_ACTIVITY_TOOLS.has(tc.name)) return <ToolWebGlobeIcon size={13} />;
  if (tc.name === "memory_manage") return <ToolMemoryPinIcon size={13} />;
  if (SESSION_TOOLS.has(tc.name)) return <SplitModelIcon size={13} />;
  return <ToolMcpCubeIcon size={13} />;
}

export function extractShellCommand(tc: ToolCallRecord): string {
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

export function ToolTraceRow({
  tc,
  workspaceDir,
  messageId,
  expanded,
  onFileAction,
  onSelectSession,
  onToggle,
  onRowMenu,
}: ToolTraceRowProps): React.ReactElement | null {
  const args = safeJsonParseObj(tc.argsJson);
  const filePath = tc.filePath || (typeof args.path === "string" ? args.path : tc.target || "");
  const displayFile = filePath ? baseFileName(filePath) : tc.target;
  const isFileEdit = isFileEditCall(tc);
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
        onContextMenu={(e) => onRowMenu(e, tc)}
      >
        <button
          type="button"
          className="v-shell-head"
          onClick={() => cleanOut && onToggle(tc, false)}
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
    const verb = fileEditVerb(tc);

    return (
      <div key={tc.id} className="v-edit-trace-item" onContextMenu={(e) => onRowMenu(e, tc)}>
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
                onFileAction(filePath, "preview", messageId);
              }}
            >
              <HoverScrollLabel text={displayFile || ""} />
            </button>
          ) : (
            <HoverScrollLabel className="v-trace-target-name" text={displayFile || ""} />
          )}
          {tc.diffStat ? <DiffCounts added={tc.diffStat.added} removed={tc.diffStat.removed} className="v-trace-diff v-tabular" /> : null}
          {hasDiffContent ? (
            <button
              type="button"
              className="v-edit-diff-toggle"
              aria-expanded={expanded}
              title={expanded ? "收起行级变更" : "展开查看 +/- 变更"}
              onClick={() => onToggle(tc, true)}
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
  const hasOut = Boolean(cleanOut);

  const labelNode = (() => {
    if (isReadFile) {
      return (
        <>
          <span className="v-trace-verb">
            {fileReadVerb(tc.status === "running", isRowError)}
          </span>
          {canJumpFile && !isRowError ? (
            <button
              type="button"
              className="v-trace-file-btn"
              title={`点击在工作台预览：${filePath}`}
              onClick={(e) => {
                e.stopPropagation();
                onFileAction(filePath, "preview", messageId);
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
                onFileAction(filePath, "preview", messageId);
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
    if (WEB_TOOLS.has(tc.name)) {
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
    if (SESSION_TOOLS.has(tc.name)) {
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
              onFileAction(tc.filePath!, "preview", messageId);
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
      onContextMenu={(e) => onRowMenu(e, tc)}
    >
      <div
        className="v-trace-row-head"
        role={canClickRow ? "button" : undefined}
        tabIndex={canClickRow ? 0 : undefined}
        onClick={() => {
          if (isReadFile && !isRowError && filePath) {
            onFileAction(filePath, "preview", messageId);
            return;
          }
          if (hasOut) onToggle(tc, false);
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
}
