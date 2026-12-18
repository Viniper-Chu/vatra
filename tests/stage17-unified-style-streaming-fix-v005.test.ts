import assert from "node:assert/strict";
import { mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import http from "node:http";
import { join } from "node:path";
import { after, before, test } from "node:test";
import type { ChatMessage, ChatStreamEvent } from "../src/shared/protocol";
import {
  formatRelativeCompletedAgo,
  splitMessageForInterleaving,
  stripStreamingToolCallMarkup,
} from "../src/shared/turn-stream-split";
import { VatraDatabase } from "../src/backend/db";
import { createMemorySecretStore } from "../src/backend/keychain";
import { dispatchRpc } from "../src/backend/rpc-router";
import { RunManager } from "../src/backend/run-manager";
import { scratchPath } from "./helpers/scratch-dir";

const tmpRoot = scratchPath("test-stage17");
const dbPath = join(tmpRoot, "stage17.sqlite");
const wsDir = join(tmpRoot, "workspace");
const secrets = createMemorySecretStore();

let mockServer: http.Server;
let mockPort = 0;
let db: VatraDatabase;
let runs: RunManager;
let ctx: { db: VatraDatabase; secrets: ReturnType<typeof createMemorySecretStore>; runs: RunManager };

function waitRunTerminal(sid: string): Promise<ChatStreamEvent> {
  return new Promise((resolveDone, rejectDone) => {
    const off = runs.subscribe(sid, (ev: ChatStreamEvent) => {
      if (ev.type === "run.completed" || ev.type === "run.error" || ev.type === "run.stopped") {
        off();
        resolveDone(ev);
      }
    });
    setTimeout(() => {
      off();
      rejectDone(new Error("stage17 waitRunTerminal timeout"));
    }, 30_000).unref();
  });
}

before(async () => {
  mkdirSync(wsDir, { recursive: true });
  writeFileSync(join(wsDir, "demo.txt"), "v0.0.5 payload ok\n", "utf8");

  let stepTurn = 0;
  mockServer = http.createServer(async (req, res) => {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const bodyStr = Buffer.concat(chunks).toString("utf8");

    if (req.method === "GET" && url.pathname.endsWith("/models")) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ data: [{ id: "mock-s17" }] }));
      return;
    }

    if (req.method === "POST" && url.pathname.endsWith("/v1/chat/completions")) {
      const body = JSON.parse(bodyStr) as {
        messages: Array<{ role: string; content?: unknown }>;
      };
      const lastMsg = body.messages[body.messages.length - 1];
      res.writeHead(200, { "Content-Type": "text/event-stream" });

      if (stepTurn === 0) {
        stepTurn = 1;
        // 拆分 <tool_call> 为碎片 chunk，模拟实时流式增量推送
        const parts = [
          "正在检索：\n<to",
          "ol_call>\n<function=read_file>\n<parameter=path>demo.txt</parameter>\n</function>\n</tool_",
          "call>\n",
        ];
        for (const delta of parts) {
          res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: delta } }] })}\n\n`);
        }
        res.write("data: [DONE]\n\n");
        res.end();
        return;
      }

      assert.equal(lastMsg?.role, "tool");
      assert.ok(String(lastMsg?.content ?? "").includes("v0.0.5 payload ok"));
      res.write(
        `data: ${JSON.stringify({
          choices: [{ delta: { content: "已完成读取，结果为 ok。" } }],
          usage: { prompt_tokens: 300, completion_tokens: 14 },
        })}\n\n`,
      );
      res.write("data: [DONE]\n\n");
      res.end();
    }
  });

  await new Promise<void>((resolveListen) => {
    mockServer.listen(0, "127.0.0.1", () => {
      mockPort = (mockServer.address() as { port: number }).port;
      resolveListen();
    });
  });

  db = new VatraDatabase({ dbPath });
  runs = new RunManager(db, secrets, { approvalTimeoutMs: 120 });
  ctx = { db, secrets, runs };
});

after(async () => {
  runs.dispose();
  db.close();
  await new Promise<void>((r) => mockServer.close(() => r()));
  rmSync(tmpRoot, { recursive: true, force: true });
});

test("1. SessionSummary.lastCompletedAt 仅跟踪已结束助手任务，不受草稿/重命名/报错干扰", async () => {
  const sess = await dispatchRpc(ctx, "sessions.create", { workspaceDir: wsDir });
  const sid = sess.summary.id;
  assert.equal(sess.summary.lastCompletedAt, null);

  await dispatchRpc(ctx, "sessions.saveDraft", { sessionId: sid, draftText: "草稿变动" });
  await dispatchRpc(ctx, "sessions.rename", { sessionId: sid, title: "重命名会话" });
  assert.equal(db.getSessionSummary(sid, new Set())?.lastCompletedAt, null, "草稿与改名不应伪造完成时间");

  const t1 = Date.now() - 120_000;
  const errMsg: ChatMessage = {
    id: `msg_err_${t1}`,
    sessionId: sid,
    parentId: null,
    role: "assistant",
    content: "",
    thinkingSegments: [],
    toolCalls: [],
    status: "error",
    errorText: "boom",
    createdAt: t1,
    updatedAt: t1 + 1000,
  };
  db.insertMessage(errMsg);
  assert.equal(db.getSessionSummary(sid, new Set())?.lastCompletedAt, null, "error 不应记为已完成任务时间");

  const t2 = Date.now() - 45_000;
  db.insertMessage({
    id: `msg_done_${t2}`,
    sessionId: sid,
    parentId: null,
    role: "assistant",
    content: "ok",
    thinkingSegments: [],
    toolCalls: [],
    status: "completed",
    createdAt: t2 - 5000,
    updatedAt: t2,
  });
  const listed = db.listSessions(new Set()).find((s) => s.id === sid);
  assert.equal(listed?.lastCompletedAt, t2);
  assert.equal(db.getSessionSummary(sid, new Set())?.lastCompletedAt, t2);

  const t3 = Date.now() - 5_000;
  db.insertMessage({
    id: `msg_stop_${t3}`,
    sessionId: sid,
    parentId: null,
    role: "assistant",
    content: "stopped",
    thinkingSegments: [],
    toolCalls: [],
    status: "stopped",
    createdAt: t3 - 2000,
    updatedAt: t3,
  });
  assert.equal(db.getSessionSummary(sid, new Set())?.lastCompletedAt, t3, "stopped 亦应刷新任务结束时间");
});

test("2. formatRelativeCompletedAgo 精确区分侧栏紧凑态与会话底部结束态", () => {
  const now = 1_800_000_000_000;
  assert.equal(formatRelativeCompletedAgo(now - 20_000, now, "compact"), "刚刚");
  assert.equal(formatRelativeCompletedAgo(now - 12 * 60_000, now, "compact"), "12分钟前");
  assert.equal(formatRelativeCompletedAgo(now - 3 * 3600_000, now, "compact"), "3小时前");
  assert.equal(formatRelativeCompletedAgo(now - 2 * 86_400_000, now, "compact"), "2天前");

  assert.equal(formatRelativeCompletedAgo(now - 20_000, now, "footer", "completed"), "刚刚完成");
  assert.equal(formatRelativeCompletedAgo(now - 12 * 60_000, now, "footer", "completed"), "12 分钟前完成");
  assert.equal(formatRelativeCompletedAgo(now - 3 * 3600_000, now, "footer", "completed"), "3 小时前完成");
  assert.equal(formatRelativeCompletedAgo(now - 2 * 86_400_000, now, "footer", "stopped"), "2 天前停止");
});

test("3. 流式 <tool_call> 碎片零泄漏 + splitMessageForInterleaving 空白容错与代码围栏豁免", async () => {
  const mixed = [
    "先分析问题：",
    "<tool_call>\n<function=read_file><parameter=path>a.ts</parameter></function>",
    "```xml\n<tool_call>\n<function=demo>keep_in_code_fence</function>\n</tool_call>\n```",
    "<function=write_file><parameter=path>b.ts</parameter>",
  ].join("\n\n");
  const stripped = stripStreamingToolCallMarkup(mixed);
  assert.equal(stripped.includes("keep_in_code_fence"), true, "Markdown 代码块内的 XML 必须完整保留");
  assert.equal(stripped.includes("<parameter=path>a.ts"), false, "未闭合散落 <tool_call> 应被剥离");
  assert.equal(stripped.includes("<function=write_file>"), false, "裸露 <function=> 碎片应被剥离");

  // 即使 step 0 的 narration 与拼接内容存在空白漂移，Step 1 实时终稿也不能被吞成空串
  const split = splitMessageForInterleaving({
    id: "m_split",
    sessionId: "s_split",
    parentId: null,
    role: "assistant",
    content: "好的，  先看一眼\n\n最终结论：X = 42。",
    thinkingSegments: [],
    toolCalls: [
      {
        id: "t1",
        name: "read_file",
        argsJson: '{"path":"a.ts"}',
        title: "读取",
        target: "a.ts",
        riskLevel: "read",
        status: "completed",
        startedAt: 1,
        endedAt: 2,
      },
    ],
    agentSteps: [
      {
        stepIndex: 0,
        content: "好的，先看一眼",
        toolCalls: [{ id: "t1", name: "read_file", argsJson: '{"path":"a.ts"}', output: "line 1", isError: false }],
      },
    ],
    status: "streaming",
    createdAt: 1,
    updatedAt: 2,
  });
  assert.ok(split.concludingMarkdown.includes("最终结论：X = 42"), "空白差异下 Step 1 实时正文中途不可被置空");

  // 真实 RunManager SSE 端到端检验：流式 text.delta 不得泄漏 <tool_call> 碎片段
  const conn = await dispatchRpc(ctx, "connections.save", {
    name: "Stage17 Stream Filter Mock",
    presetId: "openai",
    protocol: "openai-chat",
    baseUrl: `http://127.0.0.1:${mockPort}/v1`,
    models: [{ id: "mock-s17", label: "Mock S17", contextTokens: 65536, supportedEfforts: ["off", "low"] }],
    defaultModelId: "mock-s17",
    requiresApiKey: true,
    apiKey: "s17-key",
    enabled: true,
  });
  const sess = await dispatchRpc(ctx, "sessions.create", {
    connectionId: conn.connection.id,
    modelId: "mock-s17",
    workspaceDir: wsDir,
    permissionMode: "full",
  });

  const emittedDeltas: string[] = [];
  const off = runs.subscribe(sess.summary.id, (ev: ChatStreamEvent) => {
    if (ev.type === "text.delta") emittedDeltas.push(ev.delta);
  });
  const donePromise = waitRunTerminal(sess.summary.id);
  await dispatchRpc(ctx, "chat.send", {
    sessionId: sess.summary.id,
    content: "请读取 demo.txt 并回答",
  });
  const ev = await donePromise;
  off();

  assert.equal(ev.type, "run.completed");
  const joinedDeltas = emittedDeltas.join("");
  assert.equal(joinedDeltas.includes("<tool_call"), false, "流式 text.delta 禁止泄漏 <tool_call>");
  assert.equal(joinedDeltas.includes("<function="), false, "流式 text.delta 禁止泄漏 <function=>");
  assert.equal(joinedDeltas.includes("<parameter="), false, "流式 text.delta 禁止泄漏 <parameter=>");
  assert.ok(joinedDeltas.includes("已完成读取，结果为 ok。"));

  const boot = await dispatchRpc(ctx, "bootstrap.load", {});
  const hit = boot.sessions.find((s) => s.id === sess.summary.id);
  assert.ok(typeof hit?.lastCompletedAt === "number" && hit.lastCompletedAt > 0, "sessions.list 应返回 lastCompletedAt");
});

test("4. v0.0.5 统一无框 Ghost 样式、防提前显框去重与禁用 U+00B7 门禁", () => {
  const tokensCss = readFileSync(join(process.cwd(), "src", "renderer", "styles", "01-tokens-layout-chat.css"), "utf8");
  const planCss = readFileSync(join(process.cwd(), "src", "renderer", "styles", "04-workbench-plan-ocr.css"), "utf8");
  const streamCss = readFileSync(join(process.cwd(), "src", "renderer", "styles", "06-turn-review-telemetry.css"), "utf8");
  const streamTsx = readFileSync(join(process.cwd(), "src", "renderer", "components", "chat", "InterleavedTurnStream.tsx"), "utf8");
  const reviewTsx = readFileSync(join(process.cwd(), "src", "renderer", "components", "chat", "TurnChangesReviewBar.tsx"), "utf8");
  const listTsx =
    readFileSync(join(process.cwd(), "src", "renderer", "components", "MessageList.tsx"), "utf8") +
    readFileSync(join(process.cwd(), "src", "renderer", "components", "chat", "AssistantMessageItem.tsx"), "utf8");
  const footerTsx = readFileSync(join(process.cwd(), "src", "renderer", "components", "chat", "AssistantTurnFooter.tsx"), "utf8");
  const sbItemTsx = readFileSync(join(process.cwd(), "src", "renderer", "components", "sidebar", "SidebarSubcomponents.tsx"), "utf8");

  assert.equal(tokensCss.includes("--live-red"), false);
  assert.equal(streamCss.includes("--live-red"), false);
  assert.equal(streamCss.includes("v-live-red-dot"), false);
  assert.equal(streamCss.includes("v-stream-lead-dot"), false);
  assert.equal(streamTsx.includes("v-stream-lead-dot"), false);
  assert.equal(streamTsx.includes("v-live-red-dot"), false);
  assert.ok(streamCss.includes(".v-live-run-title") && streamCss.includes("font-weight: 600;"));
  assert.ok(planCss.includes(".v-steps-panel") && planCss.includes("background: transparent;"));
  assert.ok(reviewTsx.includes('message.status === "streaming"'), "审查框自身须门控 streaming 态");
  assert.ok(listTsx.includes("coveredByReviewBar") && listTsx.includes("!isMsgStreaming"), "主列表须门控提前显框并去重");
  assert.ok(listTsx.includes("checkpointsByMessageId") && listTsx.includes("EMPTY_CHECKPOINTS") && listTsx.includes("useLatestCallback"));
  assert.ok(footerTsx.includes("formatRelativeCompletedAgo") && sbItemTsx.includes("formatRelativeCompletedAgo"));

  const walk = (dir: string, acc: string[] = []): string[] => {
    for (const name of readdirSync(dir)) {
      const full = join(dir, name);
      if (statSync(full).isDirectory()) walk(full, acc);
      else if (/\.(ts|tsx|css)$/u.test(name)) acc.push(full);
    }
    return acc;
  };
  for (const file of walk(join(process.cwd(), "src", "renderer"))) {
    const content = readFileSync(file, "utf8");
    assert.equal(content.includes("\u00b7"), false, `${file} 不应包含 \\u00b7`);
  }
});
