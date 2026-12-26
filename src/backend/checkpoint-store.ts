import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import type { CheckpointDetail, WorkspaceCheckpoint } from "../shared/protocol";
import type { VatraDatabase } from "./db";
import type { StoredFileSnapshot } from "./db/row-mappers";
import { baseFileName } from "../shared/path-utils";
import { computeLineDelta } from "../shared/unified-diff";
import { isInsideRealRoot } from "./real-path";

function buildPlainCheckpointLabel(
  snapshots: StoredFileSnapshot[],
  syncPrefix?: string,
): string {
  const count = snapshots.length;
  if (count === 0) return syncPrefix ? `${syncPrefix} 0 个文件` : "未产生文件改动";
  const first = snapshots[0];
  const baseName = baseFileName(first.relativePath);

  if (syncPrefix) {
    return count === 1
      ? `${syncPrefix} 1 个文件（${baseName}）`
      : `${syncPrefix} ${count} 个文件（${baseName} 等）`;
  }

  if (count === 1) {
    if (first.action === "created") return `新增了 1 个文件（${baseName}）`;
    if (first.action === "deleted") return `删除了 1 个文件（${baseName}）`;
    return `修改了 1 个文件（${baseName}）`;
  }

  return `改动了 ${count} 个文件（${baseName} 等）`;
}

export class TurnCheckpointCollector {
  private readonly checkpointId = `chk_${randomUUID().slice(0, 8)}`;
  private readonly snapshotsByPath = new Map<string, StoredFileSnapshot>();
  private readonly createdAt = Date.now();
  private persisted = false;

  constructor(
    private readonly db: VatraDatabase,
    private readonly sessionId: string,
    private readonly messageId: string | null,
    private readonly workspaceRoot: string,
    private readonly syncPrefix?: string,
  ) {}

  get id(): string {
    return this.checkpointId;
  }

  captureBefore(absPath: string, relativePath: string): void {
    if (this.snapshotsByPath.has(relativePath)) return;
    const st = lstatSync(absPath, { throwIfNoEntry: false });
    if (st?.isSymbolicLink()) return;
    const existedBefore = Boolean(st?.isFile());
    let beforeText = "";
    if (existedBefore) {
      try {
        beforeText = readFileSync(absPath, "utf8");
      } catch {
        beforeText = "";
      }
    }
    this.snapshotsByPath.set(relativePath, {
      relativePath,
      action: existedBefore ? "modified" : "created",
      existedBefore,
      beforeText,
      afterText: beforeText,
      addedLines: 0,
      removedLines: 0,
    });
  }

  recordAfter(
    absPath: string,
    relativePath: string,
    deleted = false,
  ): { checkpoint: WorkspaceCheckpoint; isNew: boolean } {
    const existing = this.snapshotsByPath.get(relativePath);
    if (!existing) {
      throw new Error(`内部检查点状态异常：缺少 ${relativePath} 的修改前快照。`);
    }

    let afterText = "";
    if (!deleted && existsSync(absPath)) {
      try {
        afterText = readFileSync(absPath, "utf8");
      } catch {
        afterText = "";
      }
    }

    const action: StoredFileSnapshot["action"] = !existing.existedBefore
      ? "created"
      : deleted || !existsSync(absPath)
        ? "deleted"
        : "modified";

    const { addedLines, removedLines } = computeLineDelta(existing.beforeText, afterText);
    const updated: StoredFileSnapshot = {
      ...existing,
      action,
      afterText,
      addedLines,
      removedLines,
    };
    this.snapshotsByPath.set(relativePath, updated);

    const list = [...this.snapshotsByPath.values()];
    const label = buildPlainCheckpointLabel(list, this.syncPrefix);
    const wasNew = !this.persisted;
    const checkpoint = this.db.upsertCheckpoint({
      id: this.checkpointId,
      sessionId: this.sessionId,
      messageId: this.messageId,
      workspaceRoot: this.workspaceRoot,
      label,
      snapshots: list,
      reverted: false,
      createdAt: this.createdAt,
    });
    this.persisted = true;
    return { checkpoint, isNew: wasNew };
  }
}

export function previewCheckpoint(db: VatraDatabase, checkpointId: string): CheckpointDetail {
  const row = db.getCheckpointDetail(checkpointId);
  if (!row) {
    throw new Error("找不到指定检查点，可能已被删除。");
  }
  const MAX_TEXT = 120_000;
  return {
    checkpoint: row.checkpoint,
    diffs: row.snapshots.map((snap) => ({
      relativePath: snap.relativePath,
      action: snap.action,
      beforeText:
        snap.beforeText.length > MAX_TEXT
          ? `${snap.beforeText.slice(0, MAX_TEXT)}\n...(内容过长已截断)`
          : snap.beforeText,
      afterText:
        snap.afterText.length > MAX_TEXT
          ? `${snap.afterText.slice(0, MAX_TEXT)}\n...(内容过长已截断)`
          : snap.afterText,
      addedLines: snap.addedLines,
      removedLines: snap.removedLines,
    })),
  };
}

export function restoreCheckpoint(
  db: VatraDatabase,
  checkpointId: string,
): { checkpoint: WorkspaceCheckpoint; restoredFiles: string[] } {
  const row = db.getCheckpointDetail(checkpointId);
  if (!row) {
    throw new Error("找不到要还原的检查点。");
  }
  if (row.checkpoint.reverted) {
    throw new Error("该次改动已经恢复到修改前状态，无需重复撤回。");
  }

  const rootAbs = resolve(row.checkpoint.workspaceRoot);
  const restoredFiles: string[] = [];

  for (const snap of row.snapshots) {
    const targetAbs = resolve(rootAbs, snap.relativePath);
    if (!isInsideRealRoot(rootAbs, snap.relativePath)) {
      throw new Error(`检查点路径越界（${snap.relativePath}），拒绝执行还原。`);
    }

    const targetStat = lstatSync(targetAbs, { throwIfNoEntry: false });
    if (targetStat?.isSymbolicLink()) {
      throw new Error(`检查点目标为符号链接（${snap.relativePath}），拒绝跟随覆写。`);
    }
    if (!snap.existedBefore) {
      if (targetStat) {
        rmSync(targetAbs, { force: true });
      }
    } else {
      mkdirSync(dirname(targetAbs), { recursive: true });
      writeFileSync(targetAbs, snap.beforeText, "utf8");
    }
    restoredFiles.push(snap.relativePath);
  }

  const updated = db.markCheckpointReverted(checkpointId);
  if (!updated) {
    throw new Error("更新检查点还原状态失败。");
  }
  return { checkpoint: updated, restoredFiles };
}
