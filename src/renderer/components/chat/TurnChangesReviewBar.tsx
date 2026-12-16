import React, { useMemo, useState } from "react";
import { baseFileName, safeJsonParseObj } from "../../../shared/path-utils";
import type {
  ChatMessage,
  InteractionTelemetryInput,
  WorkspaceCheckpoint,
} from "../../../shared/protocol";
import { ChevronIcon, FileReviewDiffIcon, HistoryUndoIcon, OpenInPanelIcon } from "../Icons";
import { HoverScrollLabel } from "../HoverScrollLabel";
import { UnifiedDiffView } from "./UnifiedDiffView";

export interface TurnChangedFileItem {
  path: string;
  action: "created" | "modified" | "deleted";
  added: number;
  removed: number;
  diffPatch?: string;
}

export interface TurnChangesReviewBarProps {
  message: ChatMessage;
  messageCheckpoints: WorkspaceCheckpoint[];
  isRunning?: boolean;
  onPreviewCheckpoint: (checkpointId: string) => Promise<void>;
  onRestoreCheckpoint?: (checkpointId: string) => Promise<void>;
  onOpenWorkbenchDiff: () => void;
  onFileAction: (filePath: string, action: "preview" | "open" | "reveal", messageId?: string) => void;
  onRecordTelemetry?: (input: InteractionTelemetryInput) => void;
}

export const TurnChangesReviewBar: React.FC<TurnChangesReviewBarProps> = ({
  message,
  messageCheckpoints,
  isRunning = false,
  onPreviewCheckpoint,
  onRestoreCheckpoint,
  onOpenWorkbenchDiff,
  onFileAction,
  onRecordTelemetry,
}) => {
  const [expanded, setExpanded] = useState(false);
  const [openFilePatch, setOpenFilePatch] = useState<string | null>(null);
  const [confirmingRestore, setConfirmingRestore] = useState(false);
  const [restoring, setRestoring] = useState(false);

  const summary = useMemo(() => {
    const byPath = new Map<string, TurnChangedFileItem>();

    for (const cp of messageCheckpoints) {
      for (const f of cp.files) {
        const prev = byPath.get(f.relativePath);
        byPath.set(f.relativePath, {
          path: f.relativePath,
          action: prev?.action === "created" ? "created" : f.action,
          added: (prev?.added ?? 0) + f.addedLines,
          removed: (prev?.removed ?? 0) + f.removedLines,
          diffPatch: prev?.diffPatch,
        });
      }
    }

    for (const tc of message.toolCalls ?? []) {
      if (tc.status !== "completed") continue;
      if (tc.name !== "write_file" && tc.name !== "edit_file") continue;
      const args = safeJsonParseObj(tc.argsJson);
      const rawPath = tc.filePath || (typeof args.path === "string" ? args.path : "");
      if (!rawPath) continue;
      const existing = byPath.get(rawPath);
      const added = tc.diffStat?.added ?? 0;
      const removed = tc.diffStat?.removed ?? 0;
      if (existing) {
        byPath.set(rawPath, {
          ...existing,
          ...(tc.diffPatch ? { diffPatch: tc.diffPatch } : {}),
        });
      } else {
        byPath.set(rawPath, {
          path: rawPath,
          action: tc.fileActionKind ?? (tc.name === "write_file" ? "created" : "modified"),
          added,
          removed,
          diffPatch: tc.diffPatch,
        });
      }
    }

    const files = [...byPath.values()];
    const totalAdded = files.reduce((s, f) => s + f.added, 0);
    const totalRemoved = files.reduce((s, f) => s + f.removed, 0);
    return { files, totalAdded, totalRemoved };
  }, [messageCheckpoints, message.toolCalls]);

  if (message.status === "streaming" || summary.files.length === 0) return null;

  const latestCheckpoint = messageCheckpoints.at(-1) ?? null;

  const handleReviewClick = () => {
    onRecordTelemetry?.({
      eventType: "review_panel_open",
      sessionId: message.sessionId,
      messageId: message.id,
      detail: { fileCount: summary.files.length },
    });
    if (latestCheckpoint) {
      void onPreviewCheckpoint(latestCheckpoint.id);
    } else {
      onOpenWorkbenchDiff();
    }
  };

  return (
    <div className="v-turn-changes-card">
      <div className="v-turn-changes-bar">
        <button
          type="button"
          className="v-turn-changes-summary"
          aria-expanded={expanded}
          onClick={() => setExpanded((v) => !v)}
        >
          <span className="v-tabular">{summary.files.length} 个文件已更改</span>
          <span className="v-turn-changes-stats v-tabular">
            {summary.totalAdded > 0 ? <span className="v-diff-add">+{summary.totalAdded}</span> : null}
            {summary.totalRemoved > 0 ? <span className="v-diff-del">-{summary.totalRemoved}</span> : null}
          </span>
          <ChevronIcon size={13} rotated={expanded} />
        </button>

        <div style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
          {latestCheckpoint && onRestoreCheckpoint ? (
            latestCheckpoint.reverted ? (
              <span style={{ fontSize: 11.5, color: "var(--text-muted)", padding: "0 4px" }}>已撤回</span>
            ) : (
              <button
                type="button"
                className="v-ghost-btn"
                style={{
                  padding: "4px 8px",
                  fontSize: 12,
                  color: confirmingRestore ? "var(--danger)" : "var(--text-secondary)",
                }}
                disabled={isRunning || restoring}
                title="恢复本轮文件改动"
                onClick={async () => {
                  if (!confirmingRestore) {
                    setConfirmingRestore(true);
                    return;
                  }
                  setRestoring(true);
                  try {
                    await onRestoreCheckpoint(latestCheckpoint.id);
                    setConfirmingRestore(false);
                  } finally {
                    setRestoring(false);
                  }
                }}
              >
                <HistoryUndoIcon size={12} />
                <span>{confirmingRestore ? "确认撤回" : "撤回"}</span>
              </button>
            )
          ) : null}

          <button
            type="button"
            className="v-turn-review-btn"
            title="在工作台审查本轮完整文件差异"
            onClick={handleReviewClick}
          >
            <FileReviewDiffIcon size={13} />
            <span>审查</span>
          </button>
        </div>
      </div>

      {expanded ? (
        <div className="v-turn-changes-list">
          {summary.files.map((item) => {
            const isPatchOpen = openFilePatch === item.path;
            return (
              <div key={item.path} className="v-turn-change-entry">
                <div className="v-turn-change-row">
                  <span className="v-turn-change-badge" data-action={item.action}>
                    {item.action === "created" ? "新增" : item.action === "deleted" ? "删除" : "修改"}
                  </span>
                  <button
                    type="button"
                    className="v-trace-file-btn"
                    title={item.path}
                    onClick={() => onFileAction(item.path, "preview", message.id)}
                  >
                    <HoverScrollLabel text={baseFileName(item.path)} title={item.path} />
                  </button>
                  <HoverScrollLabel className="v-turn-change-path" text={item.path} />
                  <span className="v-trace-diff v-tabular">
                    {item.added > 0 ? <span className="v-diff-add">+{item.added}</span> : null}
                    {item.removed > 0 ? <span className="v-diff-del">-{item.removed}</span> : null}
                  </span>
                  {item.diffPatch ? (
                    <button
                      type="button"
                      className="v-ghost-btn"
                      style={{ padding: "2px 6px", fontSize: 11.5 }}
                      onClick={() => setOpenFilePatch(isPatchOpen ? null : item.path)}
                    >
                      {isPatchOpen ? "收起" : "差异"}
                    </button>
                  ) : null}
                  <button
                    type="button"
                    className="v-ghost-btn v-icon-btn"
                    style={{ width: 22, height: 22 }}
                    title="工作台预览"
                    aria-label="在工作台预览"
                    onClick={() => onFileAction(item.path, "preview", message.id)}
                  >
                    <OpenInPanelIcon size={11} />
                  </button>
                </div>
                {isPatchOpen && item.diffPatch ? (
                  <div className="v-inline-diff-panel">
                    <UnifiedDiffView diffPatch={item.diffPatch} filePath={item.path} maxHeight={240} />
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
