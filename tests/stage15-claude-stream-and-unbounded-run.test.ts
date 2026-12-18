import assert from "node:assert/strict";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import { join } from "node:path";
import { after, before, test } from "node:test";
import type { ChatMessage, ChatStreamEvent, ToolCallRecord } from "../src/shared/protocol";
import {
  aggregateDiffStats,
  deriveLiveStreamingVerb,
  formatClaudeDuration,
  summarizeClaudeActionBatch,
} from "../src/shared/turn-stream-split";
import { VatraDatabase } from "../src/backend/db";
import { createMemorySecretStore } from "../src/backend/keychain";
import { fetchWithTransientRetry } from "../src/backend/providers/fetch-retry";
import { dispatchRpc } from "../src/backend/rpc-router";
import { RunManager } from "../src/backend/run-manager";
import { ToolLoopGuard } from "../src/backend/runtime/loop-guard";
import {
  MAX_AGENT_STEPS,
  MAX_GOAL_ITERATIONS,
  MAX_MID_TURN_COMPACTIONS,
  MAX_PLAN_STEPS,
} from "../src/backend/runtime/runtime-helpers";
import { scratchPath } from "./helpers/scratch-dir";

const tmpRoot = scratchPath("test-stage15");
const dbPath = join(tmpRoot, "stage15.sqlite");
const wsDir = join(tmpRoot, "workspace");
const secrets = createMemorySecretStore();

let mockServer: http.Server;
let mockPort = 0;
let db: VatraDatabase;
let runs: RunManager;
let ctx: { db: VatraDatabase; secrets: ReturnType<typeof createMemorySecretStore>; runs: RunManager };

let unboundedStepCounter = 0;
let unboundedCompactionPrompts = 0;
let unboundedTaskLostInRequest = false;
let unboundedNudgeSeenCount = 0;
let goalIterSeen = 0;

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
      rejectDone(new Error("stage15 waitRunTerminal timeout"));
    }, 45_000).unref();
  });
}

before(async () => {
  mkdirSync(wsDir, { recursive: true });
  writeFileSync(
    join(wsDir, "bank.txt"),
    `${Array.from({ length: 420 }, (_, i) => `Question item ${i + 1}`).join("\n")}\n`,
    "utf8",
  );

  mockServer = http.createServer(async (req, res) => {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const bodyStr = Buffer.concat(chunks).toString("utf8");

    if (req.method === "GET" && url.pathname.endsWith("/models")) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ data: [{ id: "mock-s15" }] }));
      return;
    }

    if (req.method === "POST" && url.pathname.endsWith("/v1/chat/completions")) {
      const body = JSON.parse(bodyStr) as {
        messages: Array<{ role: string; content?: unknown }>;
      };
      const sys = String(body.messages.find((m) => m.role === "system")?.content ?? "");
      const allUserText = body.messages
        .filter((m) => m.role === "user")
        .map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content ?? "")))
        .join("\n");
      const lastMsg = body.messages[body.messages.length - 1];
      const lastUserMsgText = typeof lastMsg?.content === "string" ? lastMsg.content : "";

      res.writeHead(200, { "Content-Type": "text/event-stream" });

      if (sys.includes("上下文压缩助手")) {
        unboundedCompactionPrompts += 1;
        res.write(
          `data: ${JSON.stringify({
            choices: [{ delta: { content: `【第 ${unboundedCompactionPrompts} 次轮内压缩摘要】已保留已核对题号。` } }],
            usage: { prompt_tokens: 400, completion_tokens: 24 },
          })}\n\n`,
        );
        res.write("data: [DONE]\n\n");
        res.end();
        return;
      }

      if (allUserText.includes("UNBOUNDED_310_TEST")) {
        if (!allUserText.includes("CORE_ATTACHMENT_GOAL")) {
          unboundedTaskLostInRequest = true;
        }
        if (lastUserMsgText.includes("系统执行续推")) {
          unboundedNudgeSeenCount += 1;
        }

        // 每 50 步触发 1 次“漏发 tool_call 的过渡宣告”，验证计数随下次工具执行归零（总共触发 6 次 >= 5 次旧上限）
        const shouldEmitMidTransition =
          unboundedStepCounter > 0 &&
          unboundedStepCounter % 50 === 0 &&
          unboundedStepCounter < 305 &&
          !lastUserMsgText.includes("系统执行续推");
        if (shouldEmitMidTransition) {
          res.write(
            `data: ${JSON.stringify({
              choices: [
                {
                  delta: {
                    content: `已完成第 ${unboundedStepCounter} 步筛选。首先，我将补充导出下一批候选题目原解：`,
                  },
                },
              ],
              usage: { prompt_tokens: 1800, completion_tokens: 22 },
            })}\n\n`,
          );
          res.write("data: [DONE]\n\n");
          res.end();
          return;
        }

        if (unboundedStepCounter < 305) {
          unboundedStepCounter += 1;
          const idx = unboundedStepCounter;
          // 分别在第 80 / 160 / 240 步模拟上下文逼近上限（75%+），连续触发 3 次轮内自动压缩
          const nearCapTokens = idx === 80 || idx === 160 || idx === 240 ? 52000 : 12000;
          res.write(
            `data: ${JSON.stringify({
              choices: [
                {
                  delta: {
                    tool_calls: [
                      {
                        index: 0,
                        id: `s15_tc_${idx}`,
                        type: "function",
                        function: {
                          name: "read_file",
                          arguments: JSON.stringify({ path: "bank.txt", startLine: idx, endLine: idx }),
                        },
                      },
                    ],
                  },
                },
              ],
              usage: { prompt_tokens: nearCapTokens, completion_tokens: 18 },
            })}\n\n`,
          );
          res.write("data: [DONE]\n\n");
          res.end();
          return;
        }

        res.write(
          `data: ${JSON.stringify({
            choices: [{ delta: { content: "已无上限连续推进 305 步并完成全部输出。" } }],
            usage: { prompt_tokens: 16000, completion_tokens: 20 },
          })}\n\n`,
        );
        res.write("data: [DONE]\n\n");
        res.end();
        return;
      }

      if (allUserText.includes("GOAL_UNBOUNDED_10_ROUNDS")) {
        const mRound = /第 (\d+)(?:\/\d+)? 轮/u.exec(sys);
        const iter = mRound ? Number(mRound[1]) : 1;
        goalIterSeen = Math.max(goalIterSeen, iter);
        if (lastMsg?.role !== "tool") {
          res.write(
            `data: ${JSON.stringify({
              choices: [
                {
                  delta: {
                    tool_calls: [
                      {
                        index: 0,
                        id: `goal_u_${iter}`,
                        type: "function",
                        function: {
                          name: "update_goal_state",
                          arguments: JSON.stringify({
                            objective: "突破 8 轮验证",
                            status: iter >= 10 ? "achieved" : "active",
                            criteria: [
                              {
                                id: "c1",
                                title: "持续推进至第 10 轮",
                                status: iter >= 10 ? "passed" : "in_progress",
                              },
                            ],
                          }),
                        },
                      },
                    ],
                  },
                },
              ],
            })}\n\n`,
          );
          res.write("data: [DONE]\n\n");
          res.end();
          return;
        }
        res.write(
          `data: ${JSON.stringify({
            choices: [{ delta: { content: iter >= 10 ? "第 10 轮验收已达成。" : `第 ${iter} 轮推进完成。` } }],
          })}\n\n`,
        );
        res.write("data: [DONE]\n\n");
        res.end();
        return;
      }

      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "ok" } }] })}\n\n`);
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

test("1. 解除 256 步与 12 次压缩固定天花板，305 步 + 3 次连续压缩不丢指令 + 6 次过渡续推归零", async () => {
  assert.equal(MAX_AGENT_STEPS, Number.POSITIVE_INFINITY);
  assert.equal(MAX_PLAN_STEPS, Number.POSITIVE_INFINITY);
  assert.equal(MAX_GOAL_ITERATIONS, Number.POSITIVE_INFINITY);
  assert.equal(MAX_MID_TURN_COMPACTIONS, Number.POSITIVE_INFINITY);

  unboundedStepCounter = 0;
  unboundedCompactionPrompts = 0;
  unboundedTaskLostInRequest = false;
  unboundedNudgeSeenCount = 0;

  const conn = await dispatchRpc(ctx, "connections.save", {
    name: "Stage15 Unbounded",
    presetId: "openai",
    protocol: "openai-chat",
    baseUrl: `http://127.0.0.1:${mockPort}/v1`,
    models: [{ id: "mock-s15", label: "Mock S15", contextTokens: 65536, supportedEfforts: ["off", "low"] }],
    defaultModelId: "mock-s15",
    requiresApiKey: true,
    apiKey: "s15-key",
    enabled: true,
  });

  const sess = await dispatchRpc(ctx, "sessions.create", {
    connectionId: conn.connection.id,
    modelId: "mock-s15",
    workspaceDir: wsDir,
    permissionMode: "full",
  });

  const compactedEvents: ChatStreamEvent[] = [];
  const off = runs.subscribe(sess.summary.id, (ev) => {
    if (ev.type === "session.compacted") compactedEvents.push(ev);
  });

  try {
    const donePromise = waitRunTerminal(sess.summary.id);
    await dispatchRpc(ctx, "chat.send", {
      sessionId: sess.summary.id,
      content: "UNBOUNDED_310_TEST CORE_ATTACHMENT_GOAL 连续推进至全部完成",
    });
    const ev = await donePromise;
    assert.equal(ev.type, "run.completed");
  } finally {
    off();
  }

  assert.equal(unboundedStepCounter, 305, "应突破原 256 步上限连续完成 305 次工具调用");
  assert.ok(unboundedCompactionPrompts >= 3, `应连续触发至少 3 次轮内自动压缩（实际 ${unboundedCompactionPrompts}）`);
  assert.ok(compactedEvents.length >= 3);
  assert.equal(unboundedTaskLostInRequest, false, "连续多次压缩后原始核心任务指令不得丢失");
  assert.equal(unboundedNudgeSeenCount, 6, "6 次中途过渡漏发工具均应成功续推并因计数器归零而持续生效");

  // 同时验证 /goal 突破原 MAX_GOAL_ITERATIONS=8，能自然推进到第 10 轮达成 achieved
  goalIterSeen = 0;
  const goalSess = await dispatchRpc(ctx, "sessions.create", {
    connectionId: conn.connection.id,
    modelId: "mock-s15",
    workspaceDir: wsDir,
    permissionMode: "full",
  });
  const goalDone = waitRunTerminal(goalSess.summary.id);
  await dispatchRpc(ctx, "chat.send", {
    sessionId: goalSess.summary.id,
    content: "/goal GOAL_UNBOUNDED_10_ROUNDS",
  });
  const goalEnd = await goalDone;
  assert.equal(goalEnd.type, "run.completed");
  assert.equal(goalIterSeen, 10, "/goal 应突破原 8 轮限制推进至第 10 轮达成 achieved");
});

test("2. ToolLoopGuard 在穿插 run_command 后解锁重读与复测，仍精确拦截连续 3 次原样死循环", () => {
  const guard = new ToolLoopGuard();
  for (let i = 0; i < 6; i++) {
    assert.equal(guard.checkBeforeCall("read_file", '{"path":"a.tex","startLine":1}').blocked, false);
    guard.recordAfterCall("read_file", '{"path":"a.tex","startLine":1}', false, "content");
    guard.recordAfterCall("run_command", `{"command":"xelatex pass_${i}.tex"}`, false, "ok");
  }

  for (let i = 0; i < 3; i++) {
    assert.equal(guard.checkBeforeCall("run_command", '{"command":"echo repeat"}').blocked, false);
    guard.recordAfterCall("run_command", '{"command":"echo repeat"}', false, "repeat");
  }
  assert.equal(
    guard.checkBeforeCall("run_command", '{"command":"echo repeat"}').blocked,
    true,
    "无穿插状态改变的连续 3 次完全相同 run_command 应触发第 4 次拦截",
  );
});

test("3. 本地 HTTP 429 瞬态限流自动退避重试恢复，而 ECONNREFUSED 毫秒级快速失败", async () => {
  let reqCount = 0;
  const srv429 = http.createServer((_req, res) => {
    reqCount += 1;
    if (reqCount === 1) {
      res.writeHead(429, { "Retry-After": "0" });
      res.end("slot busy");
      return;
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
  });
  await new Promise<void>((r) => srv429.listen(0, "127.0.0.1", () => r()));
  const port429 = (srv429.address() as { port: number }).port;

  try {
    const res = await fetchWithTransientRetry(
      `http://127.0.0.1:${port429}/v1/chat/completions`,
      {},
      { signal: new AbortController().signal, isLocal: true },
    );
    assert.equal(res.status, 200);
    assert.equal(reqCount, 2, "isLocal 遇到 429 应自动重试恢复");
  } finally {
    await new Promise<void>((r) => srv429.close(() => r()));
  }

  // 分配一个空闲未监听端口模拟离线本地模型，验证 ECONNREFUSED 不做无意义退避等待
  const deadPort = await new Promise<number>((resolvePort) => {
    const tmp = net.createServer();
    tmp.listen(0, "127.0.0.1", () => {
      const p = (tmp.address() as { port: number }).port;
      tmp.close(() => resolvePort(p));
    });
  });

  const t0 = Date.now();
  await assert.rejects(
    () =>
      fetchWithTransientRetry(
        `http://127.0.0.1:${deadPort}/v1/chat/completions`,
        {},
        { signal: new AbortController().signal, isLocal: true },
      ),
  );
  assert.ok(Date.now() - t0 < 500, "本地服务未启动（ECONNREFUSED）应立即失败而非退避数秒");
});

test("4. Claude 动作聚合文案、行内 Diff 统计、路径脱敏与实时状态动词推导", () => {
  const mkTool = (partial: Partial<ToolCallRecord>): ToolCallRecord => ({
    id: `t_${Math.random().toString(36).slice(2, 7)}`,
    name: "run_command",
    argsJson: "{}",
    title: "运行命令",
    target: "",
    riskLevel: "command",
    status: "completed",
    startedAt: 1000,
    ...partial,
  });

  const cmdWithRawPath = mkTool({
    argsJson: JSON.stringify({
      command: "DB='/Users/example_owner/db/math.sqlite3'; sqlite3 $DB 'SELECT 1'",
    }),
  });
  const singleCmdRollup = summarizeClaudeActionBatch([cmdWithRawPath], "/Users/example_owner/work");
  assert.equal(singleCmdRollup.text.includes("/Users/"), false, "单条命令聚合不得直接暴露隐私绝对路径");
  assert.match(singleCmdRollup.text, /SQLite 查询/u);

  const mixedBatch: ToolCallRecord[] = [
    ...Array.from({ length: 4 }, (_, i) => mkTool({ id: `c_${i}` })),
    mkTool({
      id: "e_1",
      name: "edit_file",
      filePath: "/Users/example_owner/work/handout.tex",
      diffStat: { added: 18, removed: 4 },
    }),
    mkTool({
      id: "r_fail",
      name: "read_file",
      filePath: "/Users/example_owner/work/missing.txt",
      status: "error",
      isError: true,
    }),
  ];
  const mixedSummary = summarizeClaudeActionBatch(mixedBatch, "/Users/example_owner/work");
  assert.equal(mixedSummary.text, "已运行 4 条命令及 2 项操作，1 项未通过");
  assert.equal(mixedSummary.added, 18);
  assert.equal(mixedSummary.removed, 4);
  assert.equal(mixedSummary.failedCount, 1);
  assert.deepEqual(aggregateDiffStats(mixedBatch), { added: 18, removed: 4 });

  const editAndReads = summarizeClaudeActionBatch([
    mkTool({ name: "write_file", filePath: "/Users/example_owner/work/main.tex", diffStat: { added: 40, removed: 0 } }),
    mkTool({ name: "read_file", filePath: "/Users/example_owner/work/a.tex" }),
    mkTool({ name: "read_file", filePath: "/Users/example_owner/work/b.tex" }),
  ]);
  assert.equal(editAndReads.text, "已更新 main.tex 并读取 2 个文件");

  assert.equal(formatClaudeDuration(12_000), "12s");
  assert.equal(formatClaudeDuration(222_000), "3分42秒");
  assert.equal(formatClaudeDuration((10 * 3600 + 47 * 60 + 22) * 1000), "10小时47分22秒");

  const streamingMsg: ChatMessage = {
    id: "m_live",
    sessionId: "s_live",
    parentId: null,
    role: "assistant",
    content: "",
    thinkingSegments: [{ index: 0, text: "...", startedAt: 1000, durationMs: 500, tokens: 12 }],
    toolCalls: [mkTool({ name: "read_file", status: "running" })],
    status: "streaming",
    createdAt: 1000,
    updatedAt: 2000,
  };
  assert.equal(deriveLiveStreamingVerb(streamingMsg), "正在读取");
  assert.equal(deriveLiveStreamingVerb({ ...streamingMsg, toolCalls: [] }), "正在思考");
});
