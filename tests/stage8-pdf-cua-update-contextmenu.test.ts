import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { homedir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { VATRA_APP_VERSION, type McpServerConfig } from "../src/shared/protocol";
import { VatraDatabase } from "../src/backend/db";
import { scanDiscoveredSkills } from "../src/backend/extensions-store";
import { createMemorySecretStore } from "../src/backend/keychain";
import { resolveLocalCuaDriverBinary } from "../src/backend/macos-env";
import {
  callExternalMcpTool,
  closeStdioMcpSession,
  isReadOnlyExternalMcpTool,
  probeMcpServer,
} from "../src/backend/mcp-client";
import { executeOfficeDocumentTool } from "../src/backend/office-doc-tools";
import { dispatchRpc } from "../src/backend/rpc-router";
import type { RpcContext } from "../src/backend/rpc/context";
import { RunManager } from "../src/backend/run-manager";
import { compareSemver } from "../src/backend/updater";

import { requireHost } from "./helpers/host-capabilities";
import { scratchPath } from "./helpers/scratch-dir";
const tmpRoot = scratchPath("test-stage8");
const wsDir = join(tmpRoot, "workspace");
const dbPath = join(tmpRoot, "vatra-stage8.db");

const secrets = createMemorySecretStore();
let db: VatraDatabase;
let runs: RunManager;
let ctx: RpcContext;

before(() => {
  mkdirSync(wsDir, { recursive: true });
  db = new VatraDatabase({ dbPath });
  runs = new RunManager(db, secrets);
  ctx = { db, secrets, runs };
});

after(() => {
  closeStdioMcpSession();
  runs.dispose();
  db.close();
  rmSync(tmpRoot, { recursive: true, force: true });
});

test("公式 PDF 经 XeLaTeX 实编，编译失败不覆盖原 PDF", { skip: requireHost("pymupdf", "xelatex") }, async () => {
  const outputPath = "formula.pdf";
  const render = (markdown: string) => executeOfficeDocumentTool({
    workspaceRoot: wsDir, args: { action: "create_pdf", outputPath, markdown, keepTex: true },
  });
  const good = await render("平方非负性\n\n$$\n\\frac{x^2}{2} \\ge 0\n$$");
  assert.equal(good.ok, true, good.output);
  assert.match(good.output, /XeLaTeX 公式精排/u);
  assert.ok(readFileSync(join(wsDir, "formula.tex"), "utf8").includes("$$\n\\frac{x^2}{2} \\ge 0\n$$"));
  const original = readFileSync(join(wsDir, outputPath));
  const source = readFileSync(join(wsDir, "formula.tex"));
  const bad = await render("不完整的分式 $\\frac{1}{2$");
  assert.equal(bad.ok, false);
  assert.match(bad.output, /XeLaTeX/u);
  assert.deepEqual(readFileSync(join(wsDir, outputPath)), original);
  assert.deepEqual(readFileSync(join(wsDir, "formula.tex")), source);
});

test("1. 原生 create_pdf 与 create_pptx 生成、预览渲染及 inspect 结构校验", { skip: requireHost("pymupdf") }, async () => {
  const pdfOut = join(wsDir, "docs", "vatra-demo.pdf");
  const pdfRes = await executeOfficeDocumentTool({
    workspaceRoot: wsDir,
    args: {
      action: "create_pdf",
      outputPath: "docs/vatra-demo.pdf",
      title: "导数与不等式专题简报",
      subtitle: "Vatra 原生 PDF 排版引擎测试",
      author: "Vatra Desktop",
      markdown: [
        "# 核心结论",
        "",
        "考虑函数 $f(x) = e^x - ax - 1$，当 $a \\le 1$ 时在 $(0, +\\infty)$ 上单调递增。",
        "",
        "| 参数范围 | 单调性 | 极值情况 |",
        "| --- | --- | --- |",
        "| a <= 1 | 单调递增 | 无极值点 |",
        "| a > 1 | 先减后增 | x = ln(a) 取极小值 |",
        "",
        "- 第一步：求导 $f'(x) = e^x - a$。",
        "- 第二步：分类讨论参数边界并给出数值检验。",
      ].join("\n"),
    },
  });
  assert.equal(pdfRes.ok, true, pdfRes.output);
  assert.equal(existsSync(pdfOut), true, "应真实写出 PDF 文件");
  assert.ok(pdfRes.docBundle, "应附带工作台预览包");
  assert.ok((pdfRes.docBundle.editions[0]?.pageCount ?? 0) >= 1);
  assert.ok(
    (pdfRes.docBundle.editions[0]?.pagePreviews.length ?? 0) >= 1,
    "应生成至少一页 150 DPI 预览 PNG dataUrl",
  );
  assert.ok(pdfRes.docBundle.editions[0]?.pagePreviews[0]?.dataUrl.startsWith("data:image/png;base64,"));

  const inspectPdf = await executeOfficeDocumentTool({
    workspaceRoot: wsDir,
    args: { action: "inspect", filePath: "docs/vatra-demo.pdf" },
  });
  assert.equal(inspectPdf.ok, true, inspectPdf.output);
  assert.match(inspectPdf.output, /导数|PDF/u);

  const pptOut = join(wsDir, "decks", "vatra-demo.pptx");
  const pptRes = await executeOfficeDocumentTool({
    workspaceRoot: wsDir,
    args: {
      action: "create_pptx",
      outputPath: "decks/vatra-demo.pptx",
      slides: [
        {
          title: "Vatra v0.0.1 发布总览",
          bullets: ["支持 PDF 与 PPTX 原生生成", "支持 cua-driver 常驻 MCP 操控", "全应用毛玻璃右键菜单"],
          notes: "第一页演讲备注",
        },
        {
          title: "多模态与符号验算闭环",
          bullets: ["SymPy 符号推导", "XeLaTeX 与 PyMuPDF 双引擎输出"],
        },
      ],
    },
  });
  assert.equal(pptRes.ok, true, pptRes.output);
  assert.equal(existsSync(pptOut), true, "应真实写出 PPTX 文件");

  const inspectPpt = await executeOfficeDocumentTool({
    workspaceRoot: wsDir,
    args: { action: "inspect", filePath: "decks/vatra-demo.pptx" },
  });
  assert.equal(inspectPpt.ok, true, inspectPpt.output);
  assert.match(inspectPpt.output, /Vatra v0\.0\.1|cua-driver/u);
});

test("2. stdio MCP 常驻长连接会话池保留跨步状态、inspectSchema 查询及权限分类", async () => {
  const mockMcpScript = join(tmpRoot, "stateful-mock-mcp.mjs");
  writeFileSync(
    mockMcpScript,
    [
      'import readline from "node:readline";',
      "let stepCounter = 0;",
      "const rl = readline.createInterface({ input: process.stdin });",
      'rl.on("line", (line) => {',
      "  const trimmed = line.trim();",
      "  if (!trimmed) return;",
      "  const msg = JSON.parse(trimmed);",
      "  if (msg.id === undefined) return;",
      '  if (msg.method === "initialize") {',
      '    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2024-11-05", capabilities: {}, serverInfo: { name: "mock-cua", version: "1.0.0" } } }) + "\\n");',
      "    return;",
      "  }",
      '  if (msg.method === "tools/list") {',
      "    process.stdout.write(JSON.stringify({",
      '      jsonrpc: "2.0", id: msg.id, result: { tools: [',
      '        { name: "get_accessibility_tree", description: "Snapshot tree", inputSchema: { type: "object", properties: { app: { type: "string" } }, required: ["app"] } },',
      '        { name: "click", description: "Click element", inputSchema: { type: "object", properties: { token: { type: "string" } }, required: ["token"] } }',
      "      ] }",
      '    }) + "\\n");',
      "    return;",
      "  }",
      '  if (msg.method === "tools/call") {',
      "    stepCounter += 1;",
      "    process.stdout.write(JSON.stringify({",
      '      jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: JSON.stringify({ pid: process.pid, counter: stepCounter, tool: msg.params?.name, args: msg.params?.arguments ?? {} }) }] }',
      '    }) + "\\n");',
      "    return;",
      "  }",
      "});",
    ].join("\n"),
    "utf8",
  );

  const server: McpServerConfig = {
    id: "test-stateful-cua",
    name: "Stateful Mock CUA",
    description: "test",
    transport: "stdio",
    command: process.execPath,
    args: [mockMcpScript],
    enabled: true,
    toolNames: [],
    updatedAt: Date.now(),
  };

  try {
    const probed = await probeMcpServer(server, { questionBankDirs: [] });
    assert.equal(probed.ok, true, probed.message);
    assert.deepEqual(probed.toolNames, ["get_accessibility_tree", "click"]);

    const schemaRes = await callExternalMcpTool(server, "click", {}, undefined, true);
    assert.ok(!schemaRes.isError);
    assert.match(schemaRes.output, /"token"/);

    const call1 = await callExternalMcpTool(server, "get_accessibility_tree", { app: "Finder" });
    const call2 = await callExternalMcpTool(server, "click", { token: "el-42" });
    const p1 = JSON.parse(call1.output) as { pid: number; counter: number };
    const p2 = JSON.parse(call2.output) as { pid: number; counter: number };
    assert.equal(p1.pid, p2.pid, "连续两次工具调用必须复用同一个常驻 MCP 子进程 PID");
    assert.equal(p1.counter, 1);
    assert.equal(p2.counter, 2, "内存计数应在同常驻进程中连续递增");
  } finally {
    closeStdioMcpSession(server.id);
  }

  assert.equal(isReadOnlyExternalMcpTool("get_accessibility_tree", false), true);
  assert.equal(isReadOnlyExternalMcpTool("list_windows", false), true);
  assert.equal(isReadOnlyExternalMcpTool("click", true), true, "inspectSchema=true 应视作只读");
  assert.equal(isReadOnlyExternalMcpTool("click", false), false);
  assert.equal(isReadOnlyExternalMcpTool("type_text", false), false);

  const cuaBin = resolveLocalCuaDriverBinary();
  assert.ok(cuaBin === null || typeof cuaBin === "string");
  if (cuaBin) {
    assert.ok(existsSync(cuaBin));
  }
});

test("3. 技能发现优先级保证 ~/.gemini/config/skills 先于 ~/.agents/skills", () => {
  const fakeHome = join(tmpRoot, "fake-home");
  const agentsDir = join(fakeHome, ".agents", "skills");
  const geminiDir = join(fakeHome, ".gemini", "config", "skills");
  mkdirSync(agentsDir, { recursive: true });
  mkdirSync(geminiDir, { recursive: true });

  for (let i = 1; i <= 35; i += 1) {
    const dir = join(agentsDir, `user-ext-skill-${String(i).padStart(2, "0")}`);
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, "SKILL.md"),
      `---\nname: user-ext-skill-${String(i).padStart(2, "0")}\ndescription: Simulated external skill ${i}\n---\nBody`,
      "utf8",
    );
  }
  for (const coreName of ["cua-driver", "local-math-documents"]) {
    const dir = join(geminiDir, coreName);
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, "SKILL.md"),
      `---\nname: ${coreName}\ndescription: Core ${coreName} workflow\n---\nBody`,
      "utf8",
    );
  }

  const prevHome = process.env.HOME;
  process.env.HOME = fakeHome;
  try {
    assert.equal(homedir(), fakeHome);
    const items = scanDiscoveredSkills(db, wsDir);
    const names = new Set(items.map((s) => s.name));
    assert.ok(names.has("cua-driver"), "cua-driver 应优先被发现");
    assert.ok(names.has("local-math-documents"), "local-math-documents 应被发现");
    const cuaIdx = items.findIndex((s) => s.name === "cua-driver");
    const firstAgentsIdx = items.findIndex((s) => s.name.startsWith("user-ext-skill-"));
    assert.ok(cuaIdx >= 0 && firstAgentsIdx > cuaIdx, "user 域中 ~/.gemini/config/skills 应排在 ~/.agents/skills 之前");
  } finally {
    process.env.HOME = prevHome;
  }
});

test("4. GitHub Release 更新检测、干跑安装演练与会话 Markdown 导出 RPC", async () => {
  assert.equal(compareSemver("0.0.2", "0.0.1"), 1);
  assert.equal(compareSemver("0.0.1", "0.0.1"), 0);
  assert.equal(compareSemver("0.0.1", "0.0.2"), -1);

  let returnNotFound = false;
  const mockGhServer = http.createServer((req, res) => {
    if (returnNotFound) {
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ message: "Not Found" }));
      return;
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify({
        tag_name: "v9.9.9",
        name: "Vatra v9.9.9",
        body: "测试更新说明：优化右键菜单与更新动画。",
        html_url: "https://github.com/Viniper-Chu/vatra/releases/tag/v9.9.9",
        assets: [
          {
            name: "Vatra-9.9.9-mac-arm64.zip",
            browser_download_url: "https://example.com/Vatra-9.9.9-mac-arm64.zip",
          },
        ],
      }),
    );
  });

  await new Promise<void>((resolveListen) => mockGhServer.listen(0, "127.0.0.1", () => resolveListen()));
  try {
    const addr = mockGhServer.address() as { port: number };
    const apiBaseUrl = `http://127.0.0.1:${addr.port}`;

    const upAvailable = await dispatchRpc(ctx, "app.checkUpdate", { apiBaseUrl });
    assert.equal(upAvailable.hasUpdate, true);
    assert.equal(upAvailable.currentVersion, VATRA_APP_VERSION);
    assert.equal(upAvailable.latestVersion, "9.9.9");
    assert.equal(upAvailable.downloadUrl, "https://example.com/Vatra-9.9.9-mac-arm64.zip");

    returnNotFound = true;
    const noRel = await dispatchRpc(ctx, "app.checkUpdate", { apiBaseUrl });
    assert.equal(noRel.hasUpdate, false);
    assert.ok(noRel.statusText.includes(VATRA_APP_VERSION));

    const dryInstall = await dispatchRpc(ctx, "app.installUpdate", {
      downloadUrl: upAvailable.downloadUrl!,
      targetVersion: "9.9.9",
      dryRun: true,
    });
    assert.equal(dryInstall.ok, true);
    assert.equal(dryInstall.dryRun, true);
    assert.equal(dryInstall.targetVersion, "9.9.9");
  } finally {
    await new Promise<void>((resolveClose) => mockGhServer.close(() => resolveClose()));
  }

  // 会话导出 Markdown 校验
  const sess = await dispatchRpc(ctx, "sessions.create", {
    workspaceDir: wsDir,
  });
  await dispatchRpc(ctx, "sessions.rename", {
    sessionId: sess.summary.id,
    title: "右键导出测试对话",
  });
  const now = Date.now();
  const m1Id = `msg_u_${now}`;
  const m2Id = `msg_a_${now}`;
  db.insertMessage({
    id: m1Id,
    sessionId: sess.summary.id,
    parentId: null,
    role: "user",
    content: "请生成一页线性代数总结 PDF",
    thinkingSegments: [],
    toolCalls: [],
    status: "completed",
    createdAt: now,
    updatedAt: now,
  });
  db.insertMessage({
    id: m2Id,
    sessionId: sess.summary.id,
    parentId: m1Id,
    role: "assistant",
    content: "已经使用原生 PDF 排版引擎为您生成完成，详见工作台预览。",
    thinkingSegments: [],
    toolCalls: [],
    status: "completed",
    createdAt: now + 1,
    updatedAt: now + 1,
  });
  db.setActiveLeaf(sess.summary.id, m2Id);

  const exp = await dispatchRpc(ctx, "sessions.exportMarkdown", { sessionId: sess.summary.id });
  assert.equal(exp.ok, true);
  assert.equal(existsSync(exp.filePath), true);
  const mdDisk = readFileSync(exp.filePath, "utf8");
  assert.match(mdDisk, /右键导出测试对话/);
  assert.match(mdDisk, /请生成一页线性代数总结 PDF/);
  assert.match(mdDisk, /原生 PDF 排版引擎/);
  assert.equal(exp.artifact.kind, "markdown");
});
