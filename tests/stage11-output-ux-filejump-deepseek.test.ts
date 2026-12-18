import assert from "node:assert/strict";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { VENDOR_PRESETS, modelSupportsVision } from "../src/shared/model-presets";
import { buildUnifiedDiff, parseUnifiedDiffPatch } from "../src/shared/unified-diff";
import { previewWorkspaceOrLocalFile } from "../src/backend/attachment-parser";
import { VatraDatabase } from "../src/backend/db";
import { createMemorySecretStore } from "../src/backend/keychain";
import { formatDeepSeekAuthDiagnostic } from "../src/backend/providers/types";
import { dispatchRpc } from "../src/backend/rpc-router";
import { RunManager } from "../src/backend/run-manager";
import { stripFileLocationSuffix } from "../src/backend/workspace-file-ops";
import { executeWorkspaceTool } from "../src/backend/workspace-tools";
import {
  normalizeMarkdownLocalLinks,
  renderMarkdownHtml,
  resolveLocalHrefTarget,
} from "../src/renderer/lib/markdown";

import { requireHost } from "./helpers/host-capabilities";
test("1. 含空格本机路径、#L/:line 锚点解析与多页 PDF 预览渲染", { skip: requireHost("pymupdf") }, async () => {
  const spacePath = "/tmp/Vatra Space Dir/Application Support/test note.md#L12-L20";
  const normalized = normalizeMarkdownLocalLinks(`请查看 [测试文件](${spacePath}) 与 [源码](src/App.tsx:42)`);
  assert.ok(
    normalized.includes(`<${spacePath}>`),
    `含空格路径应包入尖括号以便 markdown-it 解析: ${normalized}`,
  );

  const html = renderMarkdownHtml(`点击 [说明文档](${spacePath}) 或 \`src/shared/unified-diff.ts#L5-L10\``);
  assert.ok(html.includes('data-local-file="/tmp/Vatra Space Dir/Application Support/test note.md#L12-20"'));
  assert.ok(html.includes('data-line-range="L12-20"'));
  assert.ok(html.includes('class="v-ans-file-link v-codex-file-pill"'));
  assert.ok(html.includes('class="v-ans-file-link v-codex-code-link"'));

  const resolvedFileUrl = resolveLocalHrefTarget("file:///tmp/Vatra%20Space%20Dir/Application%20Support/doc.pdf");
  assert.equal(resolvedFileUrl?.localPath, "/tmp/Vatra Space Dir/Application Support/doc.pdf");

  const stripped1 = stripFileLocationSuffix("/tmp/foo bar/a.ts#L10-L24");
  assert.equal(stripped1.cleanPath, "/tmp/foo bar/a.ts");
  assert.equal(stripped1.focusLineRange, "L10-24");

  const stripped2 = stripFileLocationSuffix("src/main.ts:88:4");
  assert.equal(stripped2.cleanPath, "src/main.ts");
  assert.equal(stripped2.focusLineRange, "L88");

  // 多页最小合法 PDF（2 页）验证 previewPages 与含空格路径预览
  const tmpRoot = join(process.cwd(), "开发维护", "运行残留", `test-stage11-pdf-${Date.now()}`);
  const spacedDir = join(tmpRoot, "Application Support", "vatra test");
  mkdirSync(spacedDir, { recursive: true });
  const pdfPath = join(spacedDir, "multi page.pdf");
  const minimal2PagePdf = `%PDF-1.4
1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj
2 0 obj << /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >> endobj
3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] >> endobj
4 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] >> endobj
xref
0 5
0000000000 65535 f 
0000000009 00000 n 
0000000058 00000 n 
0000000120 00000 n 
0000000191 00000 n 
trailer << /Size 5 /Root 1 0 R >>
startxref
262
%%EOF`;
  writeFileSync(pdfPath, minimal2PagePdf, "utf8");
  try {
    const preview = await previewWorkspaceOrLocalFile(pdfPath);
    assert.equal(preview.fileKind, "pdf");
    assert.equal(preview.pageCount, 2);
    assert.ok(preview.previewPages && preview.previewPages.length === 2, "多页 PDF 应渲染全部 2 页预览图");
    assert.ok(preview.previewPages[0]!.dataUrl.startsWith("data:image/png;base64,"));
  } finally {
    rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("2. buildUnifiedDiff 与 write_file/edit_file 行级 diffPatch 产出", async () => {
  const before = ["const a = 1;", "const b = 2;", "const c = 3;", "const d = 4;"].join("\n");
  const after = ["const a = 1;", "const b = 20;", "const c = 3;", "const d = 4;", "const e = 5;"].join("\n");
  const diff = buildUnifiedDiff(before, after, 1);
  assert.equal(diff.added, 2);
  assert.equal(diff.removed, 1);
  assert.ok(diff.patchText.includes("-const b = 2;"));
  assert.ok(diff.patchText.includes("+const b = 20;"));
  assert.ok(diff.patchText.includes("+const e = 5;"));

  const parsed = parseUnifiedDiffPatch(diff.patchText);
  assert.ok(parsed.some((l) => l.type === "del" && l.oldLine === 2 && l.text === "const b = 2;"));
  assert.ok(parsed.some((l) => l.type === "add" && l.newLine === 2 && l.text === "const b = 20;"));

  const wsRoot = join(process.cwd(), "开发维护", "运行残留", `test-stage11-diff-${Date.now()}`);
  mkdirSync(wsRoot, { recursive: true });
  try {
    const ac = new AbortController();
    const wRes = await executeWorkspaceTool({
      workspaceRoot: wsRoot,
      name: "write_file",
      parsedArgs: { path: "demo.ts", content: "const x = 1;\nconst y = 2;\n" },
      signal: ac.signal,
    });
    assert.equal(wRes.meta?.fileActionKind, "created");
    assert.ok((wRes.meta?.diffStat?.added ?? 0) >= 2);
    assert.ok(wRes.meta?.diffPatch?.includes("+const x = 1;"));

    const eRes = await executeWorkspaceTool({
      workspaceRoot: wsRoot,
      name: "edit_file",
      parsedArgs: { path: "demo.ts", target: "const y = 2;", replacement: "const y = 42;" },
      signal: ac.signal,
    });
    assert.equal(eRes.meta?.fileActionKind, "modified");
    assert.equal(eRes.meta?.diffStat?.added, 1);
    assert.equal(eRes.meta?.diffStat?.removed, 1);
    assert.ok(eRes.meta?.diffPatch?.includes("-const y = 2;"));
    assert.ok(eRes.meta?.diffPatch?.includes("+const y = 42;"));
  } finally {
    rmSync(wsRoot, { recursive: true, force: true });
  }
});

test("3. 干净启动 DeepSeek 2026 默认连接、视觉判定、UUID 401 诊断与本地禁用预设", () => {
  const tmpRoot = join(process.cwd(), "开发维护", "运行残留", `test-stage11-db-${Date.now()}`);
  mkdirSync(tmpRoot, { recursive: true });
  const db = new VatraDatabase({ dbPath: join(tmpRoot, "vatra.sqlite") });
  try {
    const deepseekPreset = VENDOR_PRESETS.deepseek;
    assert.equal(deepseekPreset.defaultModelId, "deepseek-flash");
    assert.ok(deepseekPreset.defaultModels.some((m) => m.id === "deepseek-flash" && m.supportsVision === true));
    assert.ok(deepseekPreset.defaultModels.some((m) => m.id === "deepseek-v4-pro" && m.supportsVision === false));
    assert.equal(modelSupportsVision("deepseek-flash"), true);
    assert.equal(modelSupportsVision("deepseek-v4-pro"), false);

    const conns = db.listConnections();
    const deepseek = conns.find((c) => c.id === "conn-deepseek");
    const localQwen = conns.find((c) => c.id === "conn-local-qwen4");
    assert.ok(deepseek && deepseek.enabled === true, "新库应默认启用 DeepSeek 连接");
    assert.equal(deepseek?.defaultModelId, "deepseek-flash");
    assert.ok(localQwen && localQwen.enabled === false, "本机 Qwen4 预设应默认禁用（可一键开启）");

    const shuyanqiao = db.listMcpServers().find((s) => s.id === "builtin-shuyanqiao");
    assert.ok(shuyanqiao && shuyanqiao.enabled === false, "数研桥预设应默认禁用");

    const diagUuid = formatDeepSeekAuthDiagnostic(
      401,
      "00000000-0000-0000-0000-000000000000",
      "https://api.deepseek.com",
      "deepseek",
    );
    assert.ok(diagUuid && diagUuid.includes("UUID"), `UUID Key 401 应给出精准排查诊断: ${diagUuid}`);
  } finally {
    db.close();
    rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("4. telemetry.record（含评价持久化）与 telemetry.summary 聚合", async () => {
  const tmpRoot = join(process.cwd(), "开发维护", "运行残留", `test-stage11-tel-${Date.now()}`);
  mkdirSync(tmpRoot, { recursive: true });
  const db = new VatraDatabase({ dbPath: join(tmpRoot, "vatra.sqlite") });
  const secrets = createMemorySecretStore();
  const runs = new RunManager(db, secrets);
  try {
    const sess = db.createSession({
      id: "sess_tel_1",
      title: "遥测验证",
      connectionId: "conn-deepseek",
      modelId: "deepseek-flash",
      reasoningEffort: "medium",
    });
    const now = Date.now();
    db.insertMessage({
      id: "msg_tel_a1",
      sessionId: sess.id,
      parentId: null,
      role: "assistant",
      content: "完成分析",
      thinkingSegments: [],
      toolCalls: [],
      status: "completed",
      createdAt: now - 3000,
      updatedAt: now,
    });

    const ctx = { db, secrets, runs };
    await dispatchRpc(ctx, "telemetry.record", {
      eventType: "turn_completed",
      sessionId: sess.id,
      messageId: "msg_tel_a1",
      detail: { durationMs: 3200, toolCount: 2, changedFileCount: 1 },
    });
    await dispatchRpc(ctx, "telemetry.record", {
      eventType: "thinking_toggle",
      sessionId: sess.id,
      messageId: "msg_tel_a1",
      detail: { expanded: true },
    });
    await dispatchRpc(ctx, "telemetry.record", {
      eventType: "file_link_jump",
      sessionId: sess.id,
      messageId: "msg_tel_a1",
      detail: { action: "preview" },
    });
    await dispatchRpc(ctx, "telemetry.record", {
      eventType: "inline_diff_toggle",
      sessionId: sess.id,
      messageId: "msg_tel_a1",
      detail: { expanded: true },
    });
    await dispatchRpc(ctx, "telemetry.record", {
      eventType: "review_panel_open",
      sessionId: sess.id,
      messageId: "msg_tel_a1",
      detail: { fileCount: 1 },
    });
    const upRes = await dispatchRpc(ctx, "telemetry.record", {
      eventType: "feedback_up",
      sessionId: sess.id,
      messageId: "msg_tel_a1",
    });
    assert.equal(upRes.feedback, "up");
    assert.equal(db.getMessage("msg_tel_a1")?.feedback, "up");

    const summary = await dispatchRpc(ctx, "telemetry.summary", { rangeDays: 7 });
    assert.equal(summary.completedTurns, 1);
    assert.equal(summary.avgTurnDurationMs, 3200);
    assert.equal(summary.thinkingExpandRate, 1);
    assert.equal(summary.inlineDiffToggles, 1);
    assert.equal(summary.reviewPanelOpens, 1);
    assert.equal(summary.fileLinkJumps, 1);
    assert.equal(summary.feedbackUpCount, 1);

    const clearRes = await dispatchRpc(ctx, "telemetry.record", {
      eventType: "feedback_up",
      sessionId: sess.id,
      messageId: "msg_tel_a1",
      detail: { clear: true },
    });
    assert.equal(clearRes.feedback, null);
    assert.equal(db.getMessage("msg_tel_a1")?.feedback, null);
  } finally {
    db.close();
    rmSync(tmpRoot, { recursive: true, force: true });
  }
});
