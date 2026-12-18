import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { documentWritePaths } from "../src/backend/tools/tool-metadata";
import { isSensitiveWritePath } from "../src/backend/workspace-tools";
import { scratchPath } from "./helpers/scratch-dir";

test("文档工具写入路径：收集 filePath / outputPath / outputDir / 写回路径", () => {
  assert.deepEqual(
    documentWritePaths({ filePath: " a.docx ", outputPath: "", outputDir: "out", targetWriteback: { kind: "file", path: "q.md" } }),
    ["a.docx", "out", "q.md"],
  );
  assert.deepEqual(documentWritePaths({ title: "x" }), []);
});

test("写入目标敏感判定与 write_file 同一规则：工作区外 / 凭据路径为敏感", () => {
  const root = scratchPath("document-write-risk");
  mkdirSync(join(root, "handouts"), { recursive: true });
  assert.equal(isSensitiveWritePath(root, "handouts/a.docx"), false);
  assert.equal(isSensitiveWritePath(root, "../elsewhere/a.docx"), true);
  assert.equal(isSensitiveWritePath(root, "/etc/vatra-out.pdf"), true);
  assert.equal(isSensitiveWritePath(root, "secrets/token.docx"), true);
  assert.equal(isSensitiveWritePath(join(root, "missing-root"), "a.docx"), true, "无法解析时按敏感处理");
});
