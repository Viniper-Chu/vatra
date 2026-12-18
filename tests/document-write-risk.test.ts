import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { buildExtendedToolMetadata, toolFileTargets } from "../src/backend/tools/tool-metadata";
import { isMutatingToolCall } from "../src/backend/tools/tool-policy";
import { describeSessionMcpToolCall } from "../src/backend/session-mcp-defs";
import { grepWorkspace, isSensitiveReadPath, isSensitiveWritePath } from "../src/backend/workspace-tools";
import { scratchPath } from "./helpers/scratch-dir";

test("扩展工具文件目标：文档、代码智能、浏览器截图的读写路径全部收集", () => {
  assert.deepEqual(
    toolFileTargets("office_document_tool", { filePath: " a.docx ", outputPath: "", outputDir: "out", targetWriteback: { kind: "file", path: "q.md" } }, "write"),
    { reads: [], writes: ["a.docx", "out", "q.md"] },
  );
  assert.deepEqual(toolFileTargets("math_doc_manage", { action: "lint_typography", filePath: "~/.aws/credentials" }, "read"), {
    reads: ["~/.aws/credentials"],
    writes: [],
  });
  assert.deepEqual(toolFileTargets("shuyanqiao_ocr_repair", { cropImagePath: "/x.png" }, "read").reads, ["/x.png"]);
  assert.deepEqual(toolFileTargets("code_intelligence", { action: "multi_edit", edits: [{ path: "~/.zshrc" }] }, "write").writes, ["~/.zshrc"]);
  assert.deepEqual(
    toolFileTargets("code_intelligence", { action: "batch_read", slices: [{ path: "a.ts" }], paths: ["b.ts"] }, "read").reads,
    ["b.ts", "a.ts"],
  );
  assert.deepEqual(toolFileTargets("browser_automate", { action: "screenshot", outputPath: "/tmp/s.png" }, "write").writes, ["/tmp/s.png"]);
  assert.deepEqual(toolFileTargets("web_search", { query: "x" }, "read"), { reads: [], writes: [] });
});

test("写入目标敏感判定与 write_file 同一规则：工作区外 / 凭据路径为敏感", () => {
  const root = scratchPath("document-write-risk");
  mkdirSync(join(root, "handouts"), { recursive: true });
  assert.equal(isSensitiveWritePath(root, "handouts/a.docx"), false);
  assert.equal(isSensitiveWritePath(root, "../elsewhere/a.docx"), true);
  assert.equal(isSensitiveWritePath(root, "/etc/vatra-out.pdf"), true);
  assert.equal(isSensitiveWritePath(root, "secrets/token.docx"), true);
  assert.equal(isSensitiveWritePath(join(root, "missing-root"), "a.docx"), true, "无法解析时按敏感处理");
  assert.equal(isSensitiveReadPath(root, "handouts/a.docx", true), false);
  assert.equal(isSensitiveReadPath(root, "/etc/hosts", true), true);
  assert.equal(isSensitiveReadPath(root, "/etc/hosts", false), false, "未绑定工作区时越界读取与 read_file 一致不升级");
  assert.equal(isSensitiveReadPath(root, "secrets/token.txt", true), true);
});

test("变更判定单源：扩展工具的风险级别与只读阶段拦截一致（含未指定 action 的浏览器调用）", () => {
  const cases: Array<[string, Record<string, unknown>]> = [
    ["browser_automate", {}],
    ["browser_automate", { action: "click" }],
    ["browser_automate", { action: "close" }],
    ["code_intelligence", {}],
    ["code_intelligence", { action: "multi_edit" }],
    ["office_document_tool", { action: "inspect" }],
    ["office_document_tool", { action: "create_docx" }],
    ["math_doc_manage", { action: "lint_typography" }],
    ["math_doc_manage", { action: "lint_typography", applyFix: true }],
    ["math_generate_plot", {}],
    ["shuyanqiao_ocr_repair", { action: "ocr_and_normalize" }],
  ];
  for (const [name, args] of cases) {
    const record = buildExtendedToolMetadata(name as never, args, JSON.stringify(args), "c1");
    assert.equal(record.riskLevel !== "read", isMutatingToolCall(name, args), `${name} ${JSON.stringify(args)}`);
  }
});

test("跨会话工具：改权限 / 工作目录或在新目录建会话升为敏感，常规自调模型保持普通写入", () => {
  assert.equal(describeSessionMcpToolCall("configure_session", { modelId: "m" }).riskLevel, "write");
  assert.equal(describeSessionMcpToolCall("configure_session", { permissionMode: "auto" }).riskLevel, "sensitive");
  assert.equal(describeSessionMcpToolCall("configure_session", { workspaceDir: "/x" }).riskLevel, "sensitive");
  assert.equal(describeSessionMcpToolCall("create_session", { title: "t" }).riskLevel, "write");
  assert.equal(describeSessionMcpToolCall("create_session", { workspaceDir: "/x" }).riskLevel, "sensitive");
  assert.deepEqual(
    toolFileTargets("code_intelligence", { action: "batch_search", queries: [{ pattern: ".", path: "~/.aws" }] }, "read").reads,
    ["~/.aws"],
  );
});

test("目录检索不展开凭据文件：与 read_file 凭据规则一致", () => {
  const root = scratchPath("grep-secrets");
  mkdirSync(join(root, "src"), { recursive: true });
  writeFileSync(join(root, ".env"), "API_KEY=abc\n");
  writeFileSync(join(root, "src", "a.ts"), "const API_KEY = process.env.X;\n");
  const hits = grepWorkspace(root, { absPath: root, insideWorkspace: true }, /API_KEY/u, { maxResults: 10, lineChars: 80 });
  assert.equal(hits.length, 1);
  assert.match(hits[0]!, /a\.ts:1:/u);
});
