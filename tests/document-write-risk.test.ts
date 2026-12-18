import assert from "node:assert/strict";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { buildExtendedToolMetadata, toolFileTargets } from "../src/backend/tools/tool-metadata";
import { isMutatingToolCall } from "../src/backend/tools/tool-policy";
import { sessionMcpEscalates } from "../src/backend/session-mcp-defs";
import { isToolEngineEnabled } from "../src/backend/tools/builtin-engines";
import type { McpServerConfig } from "../src/shared/protocol";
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
  assert.deepEqual(
    toolFileTargets("office_document_tool", { action: "create_pdf", outputPath: "out/a.pdf", keepTex: true }, "write").writes,
    ["out/a.pdf", "out/a.tex"],
    "keepTex 旁写的 .tex 同样列为写入目标",
  );
});

test("写入目标敏感判定与 write_file 同一规则：工作区外 / 凭据路径为敏感", (t) => {
  const root = scratchPath("document-write-risk");
  t.after(() => rmSync(root, { recursive: true, force: true }));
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

test("跨会话提权判定单源：权限 / 目录参数、向更高权限会话发消息、沙盒中新建会话", () => {
  const sessions: Record<string, { permissionMode: "ask" | "auto" | "full"; sandboxPath?: string | null; unattended?: boolean }> = {
    cron: { permissionMode: "auto", unattended: true },
    low: { permissionMode: "ask" },
    peer: { permissionMode: "ask" },
    high: { permissionMode: "full" },
    boxed: { permissionMode: "auto", sandboxPath: "/tmp/sbx" },
  };
  const lookup = (id: string) => sessions[id];
  assert.equal(sessionMcpEscalates(lookup, "low", "configure_session", { modelId: "m" }), false, "自调模型保持直通");
  // P-14：定时自动化会话新建或驱动其它会话须审批；自调模型照旧直通
  assert.equal(sessionMcpEscalates(lookup, "cron", "create_session", { title: "t" }), true);
  assert.equal(sessionMcpEscalates(lookup, "cron", "send_session_message", { sessionId: "peer", message: "npm test" }), true);
  assert.equal(sessionMcpEscalates(lookup, "cron", "configure_session", { modelId: "m" }), false);
  assert.equal(sessionMcpEscalates(lookup, "low", "configure_session", { permissionMode: "auto" }), true);
  assert.equal(sessionMcpEscalates(lookup, "low", "configure_session", { workspaceDir: "/x" }), true);
  assert.equal(sessionMcpEscalates(lookup, "low", "send_session_message", { sessionId: "peer", message: "hi" }), false);
  assert.equal(
    sessionMcpEscalates(lookup, "low", "send_session_message", { sessionId: "peer", modelId: "m", workspaceDir: "/x" }),
    true,
    "发消息时附带的访问配置同样拦截",
  );
  assert.equal(sessionMcpEscalates(lookup, "low", "send_session_message", { sessionId: "high", message: "hi" }), true);
  assert.equal(sessionMcpEscalates(lookup, "low", "send_session_message", { sessionId: "nope", message: "hi" }), true);
  assert.equal(sessionMcpEscalates(lookup, "low", "create_session", { title: "t" }), false);
  assert.equal(sessionMcpEscalates(lookup, "boxed", "create_session", { title: "t" }), true, "沙盒会话新建会话会落到真实目录");
  assert.equal(sessionMcpEscalates(lookup, "boxed", "send_session_message", { sessionId: "peer", message: "hi" }), true);
  assert.equal(sessionMcpEscalates(lookup, "low", "list_sessions", { workspaceDir: "/x" }), false);
  assert.deepEqual(
    toolFileTargets("code_intelligence", { action: "batch_search", queries: [{ pattern: ".", path: "~/.aws" }] }, "read").reads,
    ["~/.aws"],
  );
});

test("目录检索不展开凭据文件：与 read_file 凭据规则一致", (t) => {
  const root = scratchPath("grep-secrets");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "src"), { recursive: true });
  writeFileSync(join(root, ".env"), "API_KEY=abc\n");
  writeFileSync(join(root, "src", "a.ts"), "const API_KEY = process.env.X;\n");
  const hits = grepWorkspace(root, { absPath: root, insideWorkspace: true }, /API_KEY/u, { maxResults: 10, lineChars: 80 });
  assert.equal(hits.length, 1);
  assert.match(hits[0]!, /a\.ts:1:/u);
});

test("内置引擎开关单源：关闭引擎后其工具不可执行，未归属引擎的工具不受影响", () => {
  const servers = [
    { builtinId: "vatra-app-tools", enabled: false },
    { builtinId: "vatra-math-solver", enabled: true },
  ] as unknown as McpServerConfig[];
  assert.equal(isToolEngineEnabled(servers, "send_session_message"), false);
  assert.equal(isToolEngineEnabled(servers, "configure_session"), false);
  assert.equal(isToolEngineEnabled(servers, "math_sympy_solve"), true);
  assert.equal(isToolEngineEnabled(servers, "math_doc_manage"), false, "未登记即视为关闭");
  assert.equal(isToolEngineEnabled(servers, "read_file"), true);
  assert.equal(isToolEngineEnabled(servers, "office_document_tool"), true);
});
