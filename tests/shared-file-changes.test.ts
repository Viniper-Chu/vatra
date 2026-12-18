import assert from "node:assert/strict";
import { test } from "node:test";
import { collectChangedFiles, mutatedFilePath, mutationAction } from "../src/shared/file-changes";
import type { ToolCallRecord, WorkspaceCheckpoint } from "../src/shared/protocol";

function tool(partial: Partial<ToolCallRecord> & Pick<ToolCallRecord, "id" | "name">): ToolCallRecord {
  return {
    argsJson: "{}",
    title: partial.name,
    riskLevel: "write",
    status: "completed",
    startedAt: 0,
    ...partial,
  } as ToolCallRecord;
}

function checkpoint(files: WorkspaceCheckpoint["files"]): WorkspaceCheckpoint {
  return { id: "cp", sessionId: "s", messageId: "m", workspaceRoot: "/w", label: "", files, reverted: false, createdAt: 0 };
}

test("mutatedFilePath 仅识别已完成的文件改写调用，路径取 filePath 或 args.path 并去空白", () => {
  assert.equal(mutatedFilePath(tool({ id: "1", name: "edit_file", argsJson: '{"path":" a.ts "}' })), "a.ts");
  assert.equal(mutatedFilePath(tool({ id: "2", name: "write_file", filePath: "b.ts" })), "b.ts");
  assert.equal(mutatedFilePath(tool({ id: "3", name: "edit_file", filePath: "c.ts", status: "running" })), null);
  assert.equal(mutatedFilePath(tool({ id: "4", name: "read_file", filePath: "d.ts" })), null);
  assert.equal(mutationAction(tool({ id: "5", name: "write_file" })), "created");
  assert.equal(mutationAction(tool({ id: "6", name: "edit_file" })), "modified");
  assert.equal(mutationAction(tool({ id: "7", name: "write_file", fileActionKind: "modified" })), "modified");
});

test("collectChangedFiles 检查点累加、created 粘滞，工具调用只补未覆盖路径并更新 diffPatch", () => {
  const files = collectChangedFiles(
    [
      checkpoint([{ relativePath: "x.ts", action: "created", addedLines: 3, removedLines: 0 } as never]),
      checkpoint([{ relativePath: "x.ts", action: "modified", addedLines: 2, removedLines: 1 } as never]),
    ],
    [
      tool({ id: "a", name: "edit_file", filePath: "x.ts", diffPatch: "PATCH-X" }),
      tool({ id: "b", name: "write_file", filePath: "y.ts", diffStat: { added: 5, removed: 0 } }),
      tool({ id: "c", name: "edit_file", filePath: "y.ts", diffStat: { added: 9, removed: 9 }, diffPatch: "PATCH-Y2" }),
    ],
  );
  assert.deepEqual(files, [
    { path: "x.ts", action: "created", added: 5, removed: 1, diffPatch: "PATCH-X" },
    { path: "y.ts", action: "created", added: 5, removed: 0, diffPatch: "PATCH-Y2" },
  ]);
});
