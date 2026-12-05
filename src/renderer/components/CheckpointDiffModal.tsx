import React, { useMemo, useState } from "react";
import type { CheckpointDetail, CheckpointFileDiff } from "../../shared/protocol";
import { CloseIcon, HistoryUndoIcon } from "./Icons";

interface CheckpointDiffModalProps {
  detail: CheckpointDetail | null;
  onClose: () => void;
  onRestore: (checkpointId: string) => Promise<void>;
}

const ACTION_LABELS: Record<CheckpointFileDiff["action"], string> = {
  created: "新增",
  modified: "修改",
  deleted: "删除",
};

interface DiffLine {
  kind: "ctx" | "add" | "del";
  text: string;
}

function buildCompactLineDiff(beforeText: string, afterText: string): DiffLine[] {
  const a = beforeText ? beforeText.replace(/\r\n/gu, "\n").split("\n") : [];
  const b = afterText ? afterText.replace(/\r\n/gu, "\n").split("\n") : [];

  if (a.length === 0) {
    return b.slice(0, 200).map((text) => ({ kind: "add", text }));
  }
  if (b.length === 0) {
    return a.slice(0, 200).map((text) => ({ kind: "del", text }));
  }

  let prefix = 0;
  while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) {
    prefix++;
  }
  let suffix = 0;
  while (
    suffix < a.length - prefix &&
    suffix < b.length - prefix &&
    a[a.length - 1 - suffix] === b[b.length - 1 - suffix]
  ) {
    suffix++;
  }

  const out: DiffLine[] = [];
  const ctxStart = Math.max(0, prefix - 2);
  for (let i = ctxStart; i < prefix; i++) {
    out.push({ kind: "ctx", text: a[i] });
  }
  for (let i = prefix; i < a.length - suffix && out.length < 240; i++) {
    out.push({ kind: "del", text: a[i] });
  }
  for (let i = prefix; i < b.length - suffix && out.length < 240; i++) {
    out.push({ kind: "add", text: b[i] });
  }
  const tailStart = a.length - suffix;
  for (let i = tailStart; i < Math.min(a.length, tailStart + 2) && out.length < 240; i++) {
    out.push({ kind: "ctx", text: a[i] });
  }
  return out;
}

export const CheckpointDiffModal: React.FC<CheckpointDiffModalProps> = ({
  detail,
  onClose,
  onRestore,
}) => {
  const [confirmingRestore, setConfirmingRestore] = useState(false);
  const [restoring, setRestoring] = useState(false);

  const renderedDiffs = useMemo(() => {
    if (!detail) return [];
    return detail.diffs.map((file) => ({
      file,
      lines: buildCompactLineDiff(file.beforeText, file.afterText),
    }));
  }, [detail]);

  if (!detail) return null;

  const { checkpoint } = detail;

  const handleRestore = async () => {
    if (!confirmingRestore) {
      setConfirmingRestore(true);
      return;
    }
    setRestoring(true);
    try {
      await onRestore(checkpoint.id);
      setConfirmingRestore(false);
      onClose();
    } finally {
      setRestoring(false);
    }
  };

  return (
    <div className="v-modal-backdrop" onClick={onClose}>
      <div className="v-modal" style={{ maxWidth: 680 }} onClick={(e) => e.stopPropagation()}>
        <div className="v-modal-head">
          <div style={{ display: "flex", flexDirection: "column", gap: 2 }}>
            <span style={{ fontWeight: 600, fontSize: 15 }}>{checkpoint.label}</span>
            <span style={{ fontSize: 12, color: "var(--text-muted)" }}>
              目录：{checkpoint.workspaceRoot}
            </span>
          </div>
          <button
            type="button"
            className="v-ghost-btn v-icon-btn"
            aria-label="关闭改动对比"
            onClick={onClose}
          >
            <CloseIcon size={16} />
          </button>
        </div>

        <div className="v-modal-body v-scroll" style={{ gap: 14 }}>
          {renderedDiffs.map(({ file, lines }) => (
            <div key={file.relativePath} className="v-diff-card">
              <div className="v-diff-head">
                <div style={{ display: "flex", alignItems: "center", gap: 8, minWidth: 0 }}>
                  <span className="v-diff-action" data-action={file.action}>
                    {ACTION_LABELS[file.action]}
                  </span>
                  <span className="v-diff-path" title={file.relativePath}>
                    {file.relativePath}
                  </span>
                </div>
                <span className="v-tabular" style={{ display: "inline-flex", gap: 8, fontSize: 12 }}>
                  <span style={{ color: "var(--success)" }}>+{file.addedLines}</span>
                  <span style={{ color: "var(--danger)" }}>-{file.removedLines}</span>
                </span>
              </div>

              <div className="v-diff-body v-scroll">
                {lines.map((line, idx) => (
                  <div key={idx} className="v-diff-line" data-kind={line.kind}>
                    <span className="v-diff-sign">
                      {line.kind === "add" ? "+" : line.kind === "del" ? "-" : " "}
                    </span>
                    <span className="v-diff-code">{line.text || " "}</span>
                  </div>
                ))}
              </div>
            </div>
          ))}
        </div>

        <div className="v-modal-head" style={{ borderTop: "1px solid var(--border-hairline)", borderBottom: "none" }}>
          <span style={{ fontSize: 12, color: "var(--text-muted)" }}>
            {checkpoint.reverted ? "已恢复到修改前的文件内容" : "恢复后将无损还原以上文件的修改前状态"}
          </span>
          <div style={{ display: "flex", gap: 8 }}>
            <button
              type="button"
              className="v-ghost-btn"
              style={{ padding: "6px 12px", fontSize: 13 }}
              onClick={onClose}
            >
              关闭
            </button>
            {!checkpoint.reverted ? (
              <button
                type="button"
                className={confirmingRestore ? "v-danger-btn" : "v-primary-btn"}
                disabled={restoring}
                onClick={() => void handleRestore()}
              >
                <HistoryUndoIcon size={13} />
                <span>{confirmingRestore ? "确认恢复修改前状态" : "撤回此次改动"}</span>
              </button>
            ) : null}
          </div>
        </div>
      </div>
    </div>
  );
};
