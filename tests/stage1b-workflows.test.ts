import assert from "node:assert/strict";
import { mkdirSync, rmSync } from "node:fs";
import http from "node:http";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, before, test } from "node:test";
import { resolveBranchView } from "../src/shared/branch-tree";
import type { ChatStreamEvent } from "../src/shared/protocol";
import { VatraDatabase } from "../src/backend/db";
import { createMemorySecretStore } from "../src/backend/keychain";
import { dispatchRpc } from "../src/backend/rpc-router";
import { startVatraBackend, type StartedBackendServer } from "../src/backend/server";
import { scratchPath } from "./helpers/scratch-dir";

const tmpRoot = scratchPath("test-stage1b");
const secrets = createMemorySecretStore();
let mockServer: http.Server;
let mockPort = 0;
let backend: StartedBackendServer;
const observedPrompts: string[] = [];

before(async () => {
  mkdirSync(tmpRoot, { recursive: true });
  mockServer = http.createServer(async (req, res) => {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const bodyStr = Buffer.concat(chunks).toString("utf8");

    if (req.method === "GET" && url.pathname === "/v1/models") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ data: [{ id: "stage1b-mock" }] }));
      return;
    }

    if (req.method === "POST" && url.pathname === "/v1/chat/completions") {
      const parsed = JSON.parse(bodyStr) as {
        messages?: Array<{ role: string; content: string }>;
      };
      const msgs = parsed.messages ?? [];
      const lastUser = msgs.filter((m) => m.role === "user").at(-1)?.content ?? "";
      observedPrompts.push(lastUser);

      res.writeHead(200, { "Content-Type": "text/event-stream" });

      if (lastUser.includes("__SLOW_ENQUEUE__") || lastUser.includes("__SLOW_STEER__")) {
        res.write(
          `data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: "慢速推理启动" } }] })}\n\n`,
        );
        await new Promise((r) => setTimeout(r, 40));
        res.write(
          `data: ${JSON.stringify({ choices: [{ delta: { content: "半程输出：" } }] })}\n\n`,
        );
        await new Promise((r) => setTimeout(r, 240));
        res.write(
          `data: ${JSON.stringify({ choices: [{ delta: { content: "慢速收尾。" } }] })}\n\n`,
        );
        res.write(
          `data: ${JSON.stringify({
            usage: { prompt_tokens: 90, completion_tokens: 18 },
            timings: { prompt_ms: 25, predicted_n: 18, predicted_ms: 300 },
          })}\n\n`,
        );
        res.write("data: [DONE]\n\n");
        res.end();
        return;
      }

      if (lastUser.includes("续写剩余部分")) {
        res.write(
          `data: ${JSON.stringify({ choices: [{ delta: { content: "——已从断点无缝续写完毕。" } }] })}\n\n`,
        );
        res.write(
          `data: ${JSON.stringify({ usage: { prompt_tokens: 120, completion_tokens: 14 } })}\n\n`,
        );
        res.write("data: [DONE]\n\n");
        res.end();
        return;
      }

      const tag = `reply:${lastUser.slice(0, 18)}`;
      res.write(
        `data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: `思考(${tag})` } }] })}\n\n`,
      );
      await new Promise((r) => setTimeout(r, 20));
      res.write(
        `data: ${JSON.stringify({ choices: [{ delta: { content: `结果[${tag}]#${observedPrompts.length}` } }] })}\n\n`,
      );
      res.write(
        `data: ${JSON.stringify({
          usage: { prompt_tokens: 100 + observedPrompts.length, completion_tokens: 16 },
          timings: { prompt_ms: 20, cache_n: 40, prompt_n: 60, predicted_n: 16, predicted_ms: 320 },
        })}\n\n`,
      );
      res.write("data: [DONE]\n\n");
      res.end();
      return;
    }

    res.writeHead(404).end();
  });

  await new Promise<void>((resolve) => mockServer.listen(0, "127.0.0.1", () => resolve()));
  const addr = mockServer.address();
  assert.ok(addr && typeof addr !== "string");
  mockPort = addr.port;

  backend = await startVatraBackend({
    dataDir: join(tmpRoot, "main"),
    secrets,
  });
});

after(async () => {
  await backend.close();
  await new Promise<void>((resolve) => mockServer.close(() => resolve()));
  rmSync(tmpRoot, { recursive: true, force: true });
});

function collectRunEvents(sessionId: string, countToStop = 1): {
  events: ChatStreamEvent[];
  done: Promise<ChatStreamEvent[]>;
} {
  const events: ChatStreamEvent[] = [];
  let terminals = 0;
  let unsub!: () => void;
  const done = new Promise<ChatStreamEvent[]>((resolve) => {
    unsub = backend.runs.subscribe(sessionId, (ev) => {
      events.push(ev);
      if (ev.type === "run.completed" || ev.type === "run.stopped" || ev.type === "run.error") {
        terminals++;
        if (terminals >= countToStop) {
          unsub();
          resolve(events);
        }
      }
    });
  });
  return { events, done };
}

test("1. 旧版 1A SQLite 数据库平滑升级与残留流式状态收敛", () => {
  const legacyDbPath = join(tmpRoot, "legacy1a.sqlite");
  const rawDb = new DatabaseSync(legacyDbPath);
  rawDb.exec(`
    CREATE TABLE settings (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      theme_mode TEXT NOT NULL DEFAULT 'system',
      sidebar_collapsed INTEGER NOT NULL DEFAULT 0
    );
    INSERT INTO settings (id, theme_mode, sidebar_collapsed) VALUES (1, 'dark', 0);

    CREATE TABLE connections (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      preset_id TEXT NOT NULL,
      protocol TEXT NOT NULL,
      base_url TEXT NOT NULL,
      models_json TEXT NOT NULL,
      default_model_id TEXT NOT NULL,
      requires_api_key INTEGER NOT NULL DEFAULT 1,
      has_api_key INTEGER NOT NULL DEFAULT 0,
      is_local INTEGER NOT NULL DEFAULT 0,
      enabled INTEGER NOT NULL DEFAULT 1,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE sessions (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      connection_id TEXT NOT NULL,
      model_id TEXT NOT NULL,
      reasoning_effort TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    INSERT INTO sessions VALUES ('s_old', '旧会话', 'conn-local-qwen4', 'qwen4-35b-a3b', 'low', 1000, 2000);

    CREATE TABLE messages (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      role TEXT NOT NULL,
      content TEXT NOT NULL,
      reasoning_raw TEXT,
      thinking_segments_json TEXT NOT NULL DEFAULT '[]',
      usage_json TEXT,
      connection_id TEXT,
      model_id TEXT,
      reasoning_effort TEXT,
      status TEXT NOT NULL DEFAULT 'completed',
      error_text TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    INSERT INTO messages VALUES ('m1', 's_old', 'user', '第一问', NULL, '[]', NULL, NULL, NULL, NULL, 'completed', NULL, 1001, 1001);
    INSERT INTO messages VALUES ('m2', 's_old', 'assistant', '第一答半截', NULL, '[]', NULL, 'conn-local-qwen4', 'qwen4-35b-a3b', 'low', 'streaming', NULL, 1002, 1002);
  `);
  rawDb.close();

  const migrated = new VatraDatabase({ dbPath: legacyDbPath });
  try {
    assert.equal(migrated.interruptedOnBoot.length, 1);
    assert.equal(migrated.interruptedOnBoot[0].assistantMessageId, "m2");

    const settings = migrated.getSettings();
    assert.equal(settings.sidebarSortMode, "project");
    assert.equal(settings.newSessionDraft, "");

    const detail = migrated.getSessionDetail("s_old", new Set())!;
    assert.equal(detail.allMessages[0].parentId, null);
    assert.equal(detail.allMessages[1].parentId, "m1");
    assert.equal(detail.allMessages[1].status, "interrupted");
    assert.equal(detail.summary.activeLeafId, "m2");
    assert.equal(detail.summary.hasInterrupted, true);
  } finally {
    migrated.close();
  }
});

test("2. 项目分组增删改拖拽、会话置顶与手动顺序、逐会话草稿", async () => {
  const ctx = { db: backend.db, secrets, runs: backend.runs };

  const p1 = await dispatchRpc(ctx, "projects.create", { name: "高三导数专题", folderPath: "/tmp/proj-deriv" });
  const p2 = await dispatchRpc(ctx, "projects.create", { name: "圆锥曲线" });
  await dispatchRpc(ctx, "projects.reorder", { projectIds: [p2.id, p1.id] });

  const sA = await dispatchRpc(ctx, "sessions.create", { projectId: p1.id });
  const sB = await dispatchRpc(ctx, "sessions.create", { projectId: p1.id });
  const beforeDraftUpdatedAt = sA.summary.updatedAt;

  // 草稿写入不改变 updatedAt，且空状态与会话互相隔离
  await dispatchRpc(ctx, "sessions.saveDraft", { sessionId: sA.summary.id, draftText: "未发出草稿 A" });
  await dispatchRpc(ctx, "sessions.saveDraft", { sessionId: null, draftText: "欢迎页新草稿" });

  // 置顶 + 跨项目迁移 + 手动排布顺序
  await dispatchRpc(ctx, "sessions.organize", {
    sessionId: sA.summary.id,
    pinned: true,
    projectId: p2.id,
    orderedSessionIds: [sB.summary.id, sA.summary.id],
  });

  const boot = await dispatchRpc(ctx, "bootstrap.load", {});
  assert.equal(boot.projects.map((p) => p.id).join(","), `${p2.id},${p1.id}`);
  assert.equal(boot.settings.newSessionDraft, "欢迎页新草稿");

  const fetchedA = boot.sessions.find((s) => s.id === sA.summary.id)!;
  assert.equal(fetchedA.pinned, true);
  assert.equal(fetchedA.projectId, p2.id);
  assert.equal(fetchedA.draftText, "未发出草稿 A");
  assert.equal(fetchedA.updatedAt, beforeDraftUpdatedAt);

  // 删除项目后会话应无损落回未归类
  const delRes = await dispatchRpc(ctx, "projects.delete", { projectId: p2.id });
  const afterDelA = delRes.sessions.find((s) => s.id === sA.summary.id)!;
  assert.equal(afterDelA.projectId, null);

  await dispatchRpc(ctx, "projects.delete", { projectId: p1.id });
  await dispatchRpc(ctx, "sessions.delete", { sessionId: sA.summary.id });
  await dispatchRpc(ctx, "sessions.delete", { sessionId: sB.summary.id });
});

test("3. 排队自动续跑、⌘+Enter 引导转向、重新生成与编辑分支树切换", async () => {
  const ctx = { db: backend.db, secrets, runs: backend.runs };
  const conn = await dispatchRpc(ctx, "connections.save", {
    name: "Stage1B Mock",
    presetId: "openai",
    protocol: "openai-chat",
    baseUrl: `http://127.0.0.1:${mockPort}/v1`,
    models: [{ id: "stage1b-mock", label: "Mock", supportedEfforts: ["off", "low", "high"] }],
    defaultModelId: "stage1b-mock",
    requiresApiKey: true,
    apiKey: "sk-stage1b",
  });

  const created = await dispatchRpc(ctx, "sessions.create", {
    connectionId: conn.connection.id,
    modelId: "stage1b-mock",
    reasoningEffort: "low",
  });
  const sid = created.summary.id;

  // A. 运行中 enqueue，等待首轮结束后自动执行排队消息
  const waiterQueue = collectRunEvents(sid, 2);
  await dispatchRpc(ctx, "chat.send", { sessionId: sid, content: "__SLOW_ENQUEUE__ 第一句" });
  const queued = await dispatchRpc(ctx, "chat.enqueue", { sessionId: sid, content: "排队跟进问题" });
  assert.equal(queued.length, 1);
  await waiterQueue.done;
  const afterQueue = await dispatchRpc(ctx, "sessions.get", { sessionId: sid });
  assert.equal(afterQueue.queuedMessages.length, 0);
  assert.equal(afterQueue.messages.length, 4);
  assert.match(afterQueue.messages[3].content, /排队跟进问题/u);

  // B. 运行中 steer (⌘+Enter 引导)，应立刻收束原回复并标记 steered=true 后立刻回复引导问题
  const waiterSteer = collectRunEvents(sid, 2);
  await dispatchRpc(ctx, "chat.send", { sessionId: sid, content: "__SLOW_STEER__ 慢问题" });
  await new Promise((r) => setTimeout(r, 90));
  await dispatchRpc(ctx, "chat.steer", { sessionId: sid, content: "立刻改用洛必达法则" });
  const steerEvents = await waiterSteer.done;
  const stoppedEv = steerEvents.find((e) => e.type === "run.stopped");
  assert.ok(stoppedEv && stoppedEv.type === "run.stopped");
  assert.equal(stoppedEv.message.steered, true);
  assert.match(stoppedEv.message.content, /半程输出/u);

  const afterSteer = await dispatchRpc(ctx, "sessions.get", { sessionId: sid });
  const lastAssistant = afterSteer.messages.at(-1)!;
  assert.equal(lastAssistant.role, "assistant");
  assert.match(lastAssistant.content, /立刻改用洛必达法则/u);

  // C. 重新生成形成助手分支 < 1 / 2 >，编辑重发形成用户分支 < 1 / 2 >
  const waiterRegen = collectRunEvents(sid, 1);
  await dispatchRpc(ctx, "chat.regenerate", { sessionId: sid, assistantMessageId: lastAssistant.id });
  await waiterRegen.done;

  const afterRegen = await dispatchRpc(ctx, "sessions.get", { sessionId: sid });
  const regenView = resolveBranchView(afterRegen.allMessages, afterRegen.summary.activeLeafId);
  const lastAssistantAfterRegen = regenView.visibleMessages.at(-1)!;
  assert.equal(regenView.branchByMessageId[lastAssistantAfterRegen.id]?.index, 1);
  assert.equal(regenView.branchByMessageId[lastAssistantAfterRegen.id]?.total, 2);

  // 切回上一分支 < 1 / 2 >
  const switchedBack = await dispatchRpc(ctx, "chat.switchBranch", {
    sessionId: sid,
    targetMessageId: lastAssistant.id,
  });
  const backView = resolveBranchView(switchedBack.allMessages, switchedBack.summary.activeLeafId);
  assert.equal(backView.branchByMessageId[lastAssistant.id]?.index, 0);

  // 编辑首句用户消息分叉出第 2 条根支
  const rootUser = switchedBack.messages[0];
  const waiterEdit = collectRunEvents(sid, 1);
  await dispatchRpc(ctx, "chat.editAndResend", {
    sessionId: sid,
    userMessageId: rootUser.id,
    content: "编辑后的新首问",
  });
  await waiterEdit.done;

  const afterEdit = await dispatchRpc(ctx, "sessions.get", { sessionId: sid });
  const editView = resolveBranchView(afterEdit.allMessages, afterEdit.summary.activeLeafId);
  assert.equal(editView.visibleMessages.length, 2);
  assert.equal(editView.visibleMessages[0].content, "编辑后的新首问");
  assert.equal(editView.branchByMessageId[editView.visibleMessages[0].id]?.total, 2);

  await dispatchRpc(ctx, "sessions.delete", { sessionId: sid });
});

test("4. 进程重启断点自动拉起续写 + 离线手动继续生成", async () => {
  const resumeDir = join(tmpRoot, "resume-boot");
  const memSecrets = createMemorySecretStore();

  // 先写入一条含部分正文且状态仍为 streaming 的未完成任务
  const firstBoot = await startVatraBackend({ dataDir: resumeDir, secrets: memSecrets });
  const conn = await dispatchRpc({ db: firstBoot.db, secrets: memSecrets, runs: firstBoot.runs }, "connections.save", {
    name: "Resume Mock",
    presetId: "openai",
    protocol: "openai-chat",
    baseUrl: `http://127.0.0.1:${mockPort}/v1`,
    models: [{ id: "stage1b-mock", label: "Mock", supportedEfforts: ["low"] }],
    defaultModelId: "stage1b-mock",
    requiresApiKey: false,
  });
  const sCreated = await dispatchRpc({ db: firstBoot.db, secrets: memSecrets, runs: firstBoot.runs }, "sessions.create", {
    connectionId: conn.connection.id,
    modelId: "stage1b-mock",
    reasoningEffort: "low",
  });
  const sid = sCreated.summary.id;
  firstBoot.db.insertMessage({
    id: "u_part",
    sessionId: sid,
    parentId: null,
    role: "user",
    content: "推导切线不等式",
    thinkingSegments: [],
    toolCalls: [],
    status: "completed",
    createdAt: 1000,
    updatedAt: 1000,
  });
  firstBoot.db.insertMessage({
    id: "a_part",
    sessionId: sid,
    parentId: "u_part",
    role: "assistant",
    content: "第一步先构造函数 $g(x)=e^x-x-1$",
    thinkingSegments: [],
    toolCalls: [],
    connectionId: conn.connection.id,
    modelId: "stage1b-mock",
    reasoningEffort: "low",
    status: "streaming",
    createdAt: 1001,
    updatedAt: 1001,
  });
  firstBoot.db.setActiveLeaf(sid, "a_part");
  await firstBoot.close();

  // 二次冷启动应自动探测到中断消息并自动续写完成
  const secondBoot = await startVatraBackend({ dataDir: resumeDir, secrets: memSecrets });
  try {
    let finished = false;
    for (let i = 0; i < 40; i++) {
      const detail = await dispatchRpc(
        { db: secondBoot.db, secrets: memSecrets, runs: secondBoot.runs },
        "sessions.get",
        { sessionId: sid },
      );
      const a = detail.messages.find((m) => m.id === "a_part");
      if (a && a.status === "completed") {
        assert.match(a.content, /先构造函数/u);
        assert.match(a.content, /无缝续写完毕/u);
        finished = true;
        break;
      }
      await new Promise((r) => setTimeout(r, 40));
    }
    assert.equal(finished, true, "重启后应自动拉起并无缝拼接续写");

    // 再测试：未配置 Key 的云端中断消息在重启后保持 interrupted，补填 Key 后通过 chat.resumeInterrupted 手动续跑
    const needKeyConn = await dispatchRpc(
      { db: secondBoot.db, secrets: memSecrets, runs: secondBoot.runs },
      "connections.save",
      {
        name: "Manual Resume Conn",
        presetId: "openai",
        protocol: "openai-chat",
        baseUrl: `http://127.0.0.1:${mockPort}/v1`,
        models: [{ id: "stage1b-mock", label: "Mock", supportedEfforts: ["low"] }],
        defaultModelId: "stage1b-mock",
        requiresApiKey: true,
      },
    );
    const sManual = await dispatchRpc(
      { db: secondBoot.db, secrets: memSecrets, runs: secondBoot.runs },
      "sessions.create",
      {
        connectionId: needKeyConn.connection.id,
        modelId: "stage1b-mock",
        reasoningEffort: "low",
      },
    );
    const sidManual = sManual.summary.id;
    secondBoot.db.insertMessage({
      id: "u_man",
      sessionId: sidManual,
      parentId: null,
      role: "user",
      content: "手动继续测试",
      thinkingSegments: [],
      toolCalls: [],
      status: "completed",
      createdAt: 2000,
      updatedAt: 2000,
    });
    secondBoot.db.insertMessage({
      id: "a_man",
      sessionId: sidManual,
      parentId: "u_man",
      role: "assistant",
      content: "",
      thinkingSegments: [],
      toolCalls: [],
      connectionId: needKeyConn.connection.id,
      modelId: "stage1b-mock",
      reasoningEffort: "low",
      status: "streaming",
      createdAt: 2001,
      updatedAt: 2001,
    });
    secondBoot.db.setActiveLeaf(sidManual, "a_man");
    await secondBoot.close();

    const thirdBoot = await startVatraBackend({ dataDir: resumeDir, secrets: memSecrets });
    try {
      const paused = await dispatchRpc(
        { db: thirdBoot.db, secrets: memSecrets, runs: thirdBoot.runs },
        "sessions.get",
        { sessionId: sidManual },
      );
      assert.equal(paused.summary.hasInterrupted, true);
      assert.equal(paused.messages.find((m) => m.id === "a_man")?.status, "interrupted");

      await dispatchRpc(
        { db: thirdBoot.db, secrets: memSecrets, runs: thirdBoot.runs },
        "connections.save",
        {
          id: needKeyConn.connection.id,
          name: "Manual Resume Conn",
          presetId: "openai",
          protocol: "openai-chat",
          baseUrl: `http://127.0.0.1:${mockPort}/v1`,
          models: [{ id: "stage1b-mock", label: "Mock", supportedEfforts: ["low"] }],
          defaultModelId: "stage1b-mock",
          requiresApiKey: true,
          apiKey: "sk-now-ready",
        },
      );

      await new Promise<void>((resolve) => {
        const unsub = thirdBoot.runs.subscribe(sidManual, (ev) => {
          if (ev.type === "run.completed") {
            unsub();
            resolve();
          }
        });
        void dispatchRpc(
          { db: thirdBoot.db, secrets: memSecrets, runs: thirdBoot.runs },
          "chat.resumeInterrupted",
          { sessionId: sidManual, assistantMessageId: "a_man" },
        );
      });

      const afterManual = await dispatchRpc(
        { db: thirdBoot.db, secrets: memSecrets, runs: thirdBoot.runs },
        "sessions.get",
        { sessionId: sidManual },
      );
      assert.equal(afterManual.messages.find((m) => m.id === "a_man")?.status, "completed");
      assert.equal(afterManual.summary.hasInterrupted, false);
    } finally {
      await thirdBoot.close();
    }
  } finally {
    await secondBoot.close().catch(() => undefined);
  }
});
