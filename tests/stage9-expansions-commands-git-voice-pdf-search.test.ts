import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { createMemorySecretStore } from "../src/backend/keychain";
import { dispatchRpc } from "../src/backend/rpc-router";
import { startVatraBackend, type StartedBackendServer } from "../src/backend/server";
import { expandCustomSlashCommand } from "../src/backend/slash-commands-store";

import { requireHost } from "./helpers/host-capabilities";
import { scratchPath } from "./helpers/scratch-dir";
const tmpRoot = scratchPath("test-stage9");
const dataDir = join(tmpRoot, "data");
const workspaceDir = join(tmpRoot, "workspace");
const gitRepoDir = join(tmpRoot, "git-repo");

const secrets = createMemorySecretStore();
let backend: StartedBackendServer;

before(async () => {
  mkdirSync(workspaceDir, { recursive: true });
  mkdirSync(gitRepoDir, { recursive: true });
  execFileSync("git", ["init"], { cwd: gitRepoDir, stdio: "ignore" });
  execFileSync("git", ["config", "user.name", "Vatra Test"], { cwd: gitRepoDir, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "test@vatra.local"], { cwd: gitRepoDir, stdio: "ignore" });
  writeFileSync(join(gitRepoDir, "README.md"), "# Test Repo\n", "utf8");
  execFileSync("git", ["add", "README.md"], { cwd: gitRepoDir, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "init"], { cwd: gitRepoDir, stdio: "ignore" });

  backend = await startVatraBackend({
    dataDir,
    secrets,
  });
});

after(async () => {
  await backend.close();
  rmSync(tmpRoot, { recursive: true, force: true });
});

test("Stage 9：全文检索、XeLaTeX PDF 导出、离线语音、Git  Diff/Commit 与自定义斜杠指令", { skip: requireHost("pymupdf", "xelatex") }, async () => {
  const ctx = { db: backend.db, secrets, runs: backend.runs };

  // 1. 创建工作区会话并写入消息，验证 sessions.search 标题与正文命中
  const created = await dispatchRpc(ctx, "sessions.create", {
    workspaceDir,
  });
  await dispatchRpc(ctx, "sessions.rename", {
    sessionId: created.summary.id,
    title: "高中数列特征根法精讲",
  });
  const now = Date.now();
  const userMsgId = "msg-u-stage9";
  const assistantMsgId = "msg-a-stage9";

  backend.db.insertMessage({
    id: userMsgId,
    sessionId: created.summary.id,
    parentId: null,
    role: "user",
    content: "请总结递推数列不动点与特征根求通项的适用条件。",
    thinkingSegments: [],
    toolCalls: [],
    status: "completed",
    createdAt: now,
    updatedAt: now,
  });
  backend.db.insertMessage({
    id: assistantMsgId,
    sessionId: created.summary.id,
    parentId: userMsgId,
    role: "assistant",
    content:
      "一、线性二阶递推可构造特征方程 $r^2-pr-q=0$。\n\n| 类型 | 判别条件 | 通项形式 |\n|---|---|---|\n| 异根 | $\\Delta>0$ | $c_1 r_1^n + c_2 r_2^n$ |\n| 重根 | $\\Delta=0$ | $(c_1+c_2 n)r_1^n$ |",
    thinkingSegments: [],
    toolCalls: [],
    status: "completed",
    createdAt: now + 10,
    updatedAt: now + 10,
  });
  backend.db.setActiveLeaf(created.summary.id, assistantMsgId);

  const searchTitle = await dispatchRpc(ctx, "sessions.search", { query: "特征根法", limit: 10 });
  assert.ok(searchTitle.hits.some((h) => h.sessionId === created.summary.id));

  const searchBody = await dispatchRpc(ctx, "sessions.search", { query: "线性二阶递推", limit: 10 });
  const bodyHit = searchBody.hits.find((h) => h.sessionId === created.summary.id);
  assert.ok(bodyHit, "应按消息正文检索命中会话");
  assert.match(bodyHit.snippet, /线性二阶递推/u);

  // 2. 验证 sessions.exportPdf 生成真实 PDF (%PDF-) 与保留的 .tex 源文件
  const exported = await dispatchRpc(ctx, "sessions.exportPdf", { sessionId: created.summary.id });
  assert.equal(exported.ok, true);
  assert.match(exported.artifact.content, /XeLaTeX 公式精排/u, "含公式的会话不能仅凭 PDF 文件头通过验收");
  assert.ok(existsSync(exported.pdfPath), `PDF 文件应存在: ${exported.pdfPath}`);
  const pdfHead = readFileSync(exported.pdfPath).subarray(0, 5).toString("latin1");
  assert.equal(pdfHead, "%PDF-", "导出产物必须为真实 PDF 文件头");
  assert.ok(exported.texPath && existsSync(exported.texPath), "keepTex=true 应保留 .tex 源码");
  assert.ok(exported.pageCount >= 1);

  // 3. 验证离线语音识别（Mock 繁转简通道 + 非法空数据错误保护）
  const prevMockStt = process.env.VATRA_MOCK_STT_TEXT;
  process.env.VATRA_MOCK_STT_TEXT = "計算這個極限題並檢查推導步驟";
  try {
    const voiceOk = await dispatchRpc(ctx, "voice.transcribe", {
      wavBase64: Buffer.from("RIFF_mock_wav_payload").toString("base64"),
    });
    assert.equal(voiceOk.ok, true);
    assert.equal(voiceOk.engine, "mock-stt");
    assert.match(voiceOk.transcript, /计算.*极限.*步骤/u);
  } finally {
    if (prevMockStt === undefined) delete process.env.VATRA_MOCK_STT_TEXT;
    else process.env.VATRA_MOCK_STT_TEXT = prevMockStt;
  }

  const voiceBad = await dispatchRpc(ctx, "voice.transcribe", { wavBase64: "AA==" });
  assert.equal(voiceBad.ok, false);
  assert.ok(voiceBad.error && voiceBad.error.length > 0);

  // 4. 验证工作台 Git status / diff / commit 闭环
  writeFileSync(join(gitRepoDir, "README.md"), "# Test Repo\n已新增导数专题笔记。\n", "utf8");
  writeFileSync(join(gitRepoDir, "notes.tex"), "\\section{Demo}\n", "utf8");

  const st1 = await dispatchRpc(ctx, "git.status", { workspaceDir: gitRepoDir });
  assert.equal(st1.isGitRepo, true);
  assert.ok(st1.files.some((f) => f.relativePath === "README.md" && f.status === "modified"));
  assert.ok(st1.files.some((f) => f.relativePath === "notes.tex" && f.status === "untracked"));

  const diffRes = await dispatchRpc(ctx, "git.diff", {
    workspaceDir: gitRepoDir,
    relativePath: "README.md",
  });
  assert.match(diffRes.diff, /已新增导数专题笔记/u);

  const commitRes = await dispatchRpc(ctx, "git.commit", {
    workspaceDir: gitRepoDir,
    message: "docs: add derivative note",
    paths: ["README.md", "notes.tex"],
  });
  assert.equal(commitRes.ok, true);
  assert.ok(commitRes.commitHash.length >= 4);
  assert.equal(commitRes.status.files.length, 0, "提交后工作区应保持干净");

  // 5. 验证项目级自定义斜杠指令 .vatra/commands/*.md 保存、列出、$ARGUMENTS 展开与删除
  const savedCmd = await dispatchRpc(ctx, "commands.save", {
    scope: "workspace",
    workspaceDir,
    name: "proof-check",
    description: "按高考评分细则逐行复核证明",
    argumentHint: "<题号或命题>",
    content: "请按逐点给分标准复核：$ARGUMENTS，重点排查定义域与边界取等。",
  });
  assert.equal(savedCmd.command.name, "proof-check");
  assert.equal(savedCmd.command.scope, "workspace");

  const listed = await dispatchRpc(ctx, "commands.list", { workspaceDir });
  assert.ok(listed.commands.some((c) => c.name === "proof-check" && c.scope === "workspace"));

  const expanded = expandCustomSlashCommand("/proof-check 第19题第二问", workspaceDir);
  assert.equal(
    expanded,
    "请按逐点给分标准复核：第19题第二问，重点排查定义域与边界取等。",
  );

  const deletedCmd = await dispatchRpc(ctx, "commands.delete", {
    scope: "workspace",
    workspaceDir,
    name: "proof-check",
  });
  assert.equal(deletedCmd.deletedName, "proof-check");
  assert.equal(
    deletedCmd.commands.some((c) => c.name === "proof-check" && c.scope === "workspace"),
    false,
  );
});
