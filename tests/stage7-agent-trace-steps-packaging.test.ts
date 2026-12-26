import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { join } from "node:path";
import { after, before, test } from "node:test";
import type { ChatMessage, ChatStreamEvent, ConnectionConfig } from "../src/shared/protocol";
import { VatraDatabase } from "../src/backend/db";
import { createMemorySecretStore } from "../src/backend/keychain";
import { hydrateMacGuiPath } from "../src/backend/macos-env";
import { anthropicAdapter } from "../src/backend/providers/anthropic";
import { dispatchRpc } from "../src/backend/rpc-router";
import type { RpcContext } from "../src/backend/rpc/context";
import { RunManager } from "../src/backend/run-manager";
import { microcompactStaleToolOutputs } from "../src/backend/runtime/context-compactor";
import { extractInitialStepsFromPlanText } from "../src/backend/runtime/step-checklist";
import { estimateMessageContextTokens } from "../src/shared/token-estimator";
import { describeToolCall, executeWorkspaceTool } from "../src/backend/workspace-tools";
import { scratchPath } from "./helpers/scratch-dir";

const tmpRoot = scratchPath("test-stage7");
const wsDir = join(tmpRoot, "workspace");
const dbPath = join(tmpRoot, "vatra-stage7.db");

const secrets = createMemorySecretStore();
let db: VatraDatabase;
let runs: RunManager;
let ctx: RpcContext;
let mockServer: http.Server;
let mockPort = 0;

let nudgeSawCount = 0;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

before(async () => {
  mkdirSync(wsDir, { recursive: true });
  writeFileSync(
    join(wsDir, "sample.ts"),
    [
      "export function add(a: number, b: number) {",
      "  return a + b;",
      "}",
      "",
      "export function mul(a: number, b: number) {",
      "  return a * b;",
      "}",
      "",
    ].join("\n"),
    "utf8",
  );

  mockServer = http.createServer(async (req, res) => {
    const reqUrl = new URL(req.url || "/", "http://127.0.0.1");
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const bodyStr = Buffer.concat(chunks).toString("utf8");

    if (req.method === "GET" && reqUrl.pathname.endsWith("/models")) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ data: [{ id: "mock-stage7-model" }] }));
      return;
    }

    if (req.method === "POST" && reqUrl.pathname.endsWith("/chat/completions")) {
      const body = JSON.parse(bodyStr) as {
        messages: Array<{ role: string; content?: unknown; name?: string }>;
      };
      const allText = body.messages.map((m) => String(m.content ?? "")).join("\n");
      const lastMsg = body.messages.at(-1)!;
      const lastUserText = [...body.messages].reverse().find((m) => m.role === "user")?.content;
      const promptStr = typeof lastUserText === "string" ? lastUserText : JSON.stringify(lastUserText ?? "");

      await sleep(40);
      res.writeHead(200, { "Content-Type": "text/event-stream" });

      if (allText.includes("STEP_GUARD_FLOW")) {
        const hasNudge = String(lastMsg.content ?? "").includes("系统分步执行校验");
        const toolMsgs = body.messages.filter((m) => m.role === "tool");

        if (toolMsgs.length === 0 && !hasNudge) {
          res.write(
            `data: ${JSON.stringify({
              choices: [
                {
                  delta: {
                    tool_calls: [
                      {
                        index: 0,
                        id: "call_steps_init",
                        type: "function",
                        function: {
                          name: "update_steps",
                          arguments: JSON.stringify({
                            steps: [
                              { title: "阅读目标文件", status: "in_progress" },
                              { title: "写入校验结果", status: "pending" },
                              { title: "完成收尾核对", status: "pending" },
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

        // 第一轮建表后故意尝试不调工具早退，测试防漏步守卫触发
        if (toolMsgs.length === 1 && !hasNudge) {
          res.write(
            `data: ${JSON.stringify({
              choices: [{ delta: { content: "已完成第 1 步，准备停下。" } }],
            })}\n\n`,
          );
          res.write("data: [DONE]\n\n");
          res.end();
          return;
        }

        if (hasNudge && toolMsgs.length === 1) {
          nudgeSawCount += 1;
          res.write(
            `data: ${JSON.stringify({
              choices: [
                {
                  delta: {
                    tool_calls: [
                      {
                        index: 0,
                        id: "call_steps_finish_all",
                        type: "function",
                        function: {
                          name: "update_steps",
                          arguments: JSON.stringify({
                            steps: [
                              { id: "step_1", title: "阅读目标文件", status: "done" },
                              { id: "step_2", title: "写入校验结果", status: "done" },
                              { id: "step_3", title: "完成收尾核对", status: "done" },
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
            choices: [{ delta: { content: "全部三步表单均已实测推进并完成。" } }],
          })}\n\n`,
        );
        res.write("data: [DONE]\n\n");
        res.end();
        return;
      }

      if (promptStr.includes("TRACE_META_FLOW")) {
        if (lastMsg.role !== "tool") {
          res.write(
            `data: ${JSON.stringify({
              choices: [
                {
                  delta: {
                    tool_calls: [
                      {
                        index: 0,
                        id: "call_read_range",
                        type: "function",
                        function: {
                          name: "read_file",
                          arguments: JSON.stringify({ path: "sample.ts", startLine: 2, endLine: 6 }),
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
            choices: [{ delta: { content: "已完成 sample.ts 第 2-6 行分析。" } }],
          })}\n\n`,
        );
        res.write("data: [DONE]\n\n");
        res.end();
        return;
      }

      if (allText.includes("按已批准方案执行")) {
        res.write(
          `data: ${JSON.stringify({
            choices: [{ delta: { content: "已按批准方案初始化分步表单并执行完毕。" } }],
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
  runs = new RunManager(db, secrets);
  ctx = { db, secrets, runs };
});

after(async () => {
  runs.dispose();
  db.close();
  await new Promise<void>((resolveClose) => mockServer.close(() => resolveClose()));
  rmSync(tmpRoot, { recursive: true, force: true });
});

test("1. 工作区工具真实行号区间、搜索词与行数 diffStat 语义元数据", async () => {
  const readMeta = describeToolCall(wsDir, "read_file", JSON.stringify({ path: "sample.ts", startLine: 2, endLine: 5 }));
  assert.equal(readMeta.filePath, "sample.ts");
  assert.equal(readMeta.lineRange, "L2-5");

  const searchMeta = describeToolCall(wsDir, "search_text", JSON.stringify({ pattern: "function mul", path: "sample.ts" }));
  assert.equal(searchMeta.searchQuery, "function mul");
  assert.equal(searchMeta.filePath, "sample.ts");

  const execWrite = await executeWorkspaceTool({
    workspaceRoot: wsDir,
    name: "write_file",
    parsedArgs: { path: "notes.txt", content: "line1\nline2\nline3\n" },
    signal: new AbortController().signal,
  });
  assert.equal(execWrite.meta?.filePath, "notes.txt");
  assert.deepEqual(execWrite.meta?.diffStat, { added: 3, removed: 0 });

  const execEdit = await executeWorkspaceTool({
    workspaceRoot: wsDir,
    name: "edit_file",
    parsedArgs: { path: "notes.txt", target: "line2", replacement: "line2_a\nline2_b" },
    signal: new AbortController().signal,
  });
  assert.equal(execEdit.meta?.filePath, "notes.txt");
  assert.deepEqual(execEdit.meta?.diffStat, { added: 2, removed: 1 });

  const conn = await dispatchRpc(ctx, "connections.save", {
    name: "Mock S7",
    presetId: "openai",
    protocol: "openai-chat",
    baseUrl: `http://127.0.0.1:${mockPort}/v1`,
    models: [{ id: "mock-stage7-model", label: "Mock S7", supportedEfforts: ["off", "low"] }],
    defaultModelId: "mock-stage7-model",
    requiresApiKey: true,
    apiKey: "s7-key",
    enabled: true,
  });

  const sess = await dispatchRpc(ctx, "sessions.create", {
    connectionId: conn.connection.id,
    modelId: "mock-stage7-model",
    workspaceDir: wsDir,
    permissionMode: "full",
  });

  const waitRun = (sid: string) =>
    new Promise<void>((resolveDone, rejectDone) => {
      const offRun = runs.subscribe(sid, (ev: ChatStreamEvent) => {
        if (ev.type === "run.completed") {
          offRun();
          resolveDone();
        } else if (ev.type === "run.error") {
          offRun();
          rejectDone(new Error(ev.errorText));
        }
      });
    });

  const completedTools: Array<{ lineRange?: string; filePath?: string }> = [];
  const off = runs.subscribe(sess.summary.id, (ev: ChatStreamEvent) => {
    if (ev.type === "tool.completed") {
      completedTools.push({ lineRange: ev.toolCall.lineRange, filePath: ev.toolCall.filePath });
    }
  });
  try {
    const doneTrace = waitRun(sess.summary.id);
    await dispatchRpc(ctx, "chat.send", { sessionId: sess.summary.id, content: "TRACE_META_FLOW 读取片段" });
    await doneTrace;
  } finally {
    off();
  }
  assert.ok(completedTools.some((t) => t.filePath === "sample.ts" && t.lineRange === "L2-6"));
});

test("2. 方案自动建表 (extractInitialStepsFromPlanText) 与分步表单漏步防早退守卫", async () => {
  const extracted = extractInitialStepsFromPlanText(
    [
      "### 方案概览",
      "1. **勘察**：检查 `src/backend/run-manager.ts`",
      "   - 嵌套细节不应单独成顶层步骤",
      "2. 实现工具统计与表单样式",
      "3. 运行单元测试验证",
    ].join("\n"),
  );
  assert.equal(extracted.length, 3);
  assert.equal(extracted[0].title, "勘察：检查 src/backend/run-manager.ts");
  assert.equal(extracted[0].status, "in_progress");
  assert.equal(extracted[1].status, "pending");
  assert.equal(extracted[2].status, "pending");

  const conn = await dispatchRpc(ctx, "connections.save", {
    name: "Mock S7 Guard",
    presetId: "openai",
    protocol: "openai-chat",
    baseUrl: `http://127.0.0.1:${mockPort}/v1`,
    models: [{ id: "mock-stage7-model", label: "Mock S7", supportedEfforts: ["off", "low"] }],
    defaultModelId: "mock-stage7-model",
    requiresApiKey: true,
    apiKey: "s7-key",
    enabled: true,
  });

  const sess = await dispatchRpc(ctx, "sessions.create", {
    connectionId: conn.connection.id,
    modelId: "mock-stage7-model",
    workspaceDir: wsDir,
    permissionMode: "full",
  });

  const waitRun = (sid: string) =>
    new Promise<void>((resolveDone, rejectDone) => {
      const offRun = runs.subscribe(sid, (ev: ChatStreamEvent) => {
        if (ev.type === "run.completed") {
          offRun();
          resolveDone();
        } else if (ev.type === "run.error") {
          offRun();
          rejectDone(new Error(ev.errorText));
        }
      });
    });

  nudgeSawCount = 0;
  const doneGuard = waitRun(sess.summary.id);
  await dispatchRpc(ctx, "chat.send", { sessionId: sess.summary.id, content: "STEP_GUARD_FLOW 请严格三步执行" });
  await doneGuard;
  assert.equal(nudgeSawCount, 1, "发现 pending 步且模型试图提前结束时应触发续推守卫");
  const detail = await dispatchRpc(ctx, "sessions.get", { sessionId: sess.summary.id });
  const assistant = detail.messages.find((m) => m.role === "assistant");
  assert.ok(assistant?.taskSteps && assistant.taskSteps.length === 3);
  assert.ok(assistant.taskSteps.every((s) => s.status === "done"));

  // 验证 /plan 批准后自动从方案列表提取初始步骤表单
  const planSess = await dispatchRpc(ctx, "sessions.create", {
    connectionId: conn.connection.id,
    modelId: "mock-stage7-model",
    workspaceDir: wsDir,
    permissionMode: "full",
  });
  const planArt = db.upsertArtifact({
    sessionId: planSess.summary.id,
    messageId: null,
    kind: "plan",
    title: "测试执行方案",
    content: "1. 读取题目源文件\n2. 运行 SymPy 核验导数\n3. 写入精修结果",
    meta: { approvalStatus: "awaiting_approval" },
  });
  const donePlan = waitRun(planSess.summary.id);
  await dispatchRpc(ctx, "plans.approve", { sessionId: planSess.summary.id, artifactId: planArt.id });
  await donePlan;
  const planDetail = await dispatchRpc(ctx, "sessions.get", { sessionId: planSess.summary.id });
  const execAssistant = [...planDetail.messages].reverse().find((m) => m.role === "assistant");
  assert.ok(execAssistant?.taskSteps && execAssistant.taskSteps.length === 3);
  assert.equal(execAssistant.taskSteps[0].title, "读取题目源文件");
});

test("3. macOS GUI PATH 动态补全与 Stage 7 打包安装脚本语法契约", () => {
  const hydrated = hydrateMacGuiPath({ PATH: "/usr/bin:/bin" });
  const parts = hydrated.split(":");
  assert.ok(parts.includes("/usr/bin"));
  assert.ok(parts.includes("/bin"));
  assert.equal(new Set(parts).size, parts.length, "PATH 去重后不应含重复目录");
  assert.equal(hydrateMacGuiPath({ PATH: hydrated }), hydrated, "重复调用应幂等");

  const pkg = JSON.parse(readFileSync(join(process.cwd(), "package.json"), "utf8")) as {
    version: string;
    scripts: Record<string, string>;
  };
  assert.match(pkg.version, /^\d+\.\d+\.\d+$/u);
  assert.ok(pkg.scripts["package:macos"]);
  assert.ok(pkg.scripts["install:macos"]);
  assert.ok(pkg.scripts["release:prepare"]);

  for (const scriptRel of [
    "scripts/generate-icons.mjs",
    "scripts/package-macos.mjs",
    "scripts/install-macos.mjs",
    "scripts/prepare-release.mjs",
  ]) {
    const abs = join(process.cwd(), scriptRel);
    assert.ok(existsSync(abs), `缺少脚本 ${scriptRel}`);
    const res = spawnSync(process.execPath, ["--check", abs], { encoding: "utf8" });
    assert.equal(res.status, 0, `${scriptRel} 语法校验失败: ${res.stderr}`);
  }
});

test("4. Claude Code 级工具输出微压缩与 Anthropic 原生 cache_control 断点缓存", async () => {
  const longOldOut = `${"A".repeat(1200)}${"M".repeat(1200)}${"Z".repeat(600)}`;
  const recentOut = `${"R".repeat(2400)}`;
  const makeMsg = (id: string, role: "user" | "assistant", toolOutput?: string): ChatMessage => ({
    id,
    sessionId: "sess_micro",
    parentId: null,
    role,
    content: role === "user" ? "继续排查" : "已查看完毕",
    thinkingSegments: [],
    toolCalls: [],
    ...(toolOutput
      ? {
          agentSteps: [
            {
              stepIndex: 0,
              content: "",
              toolCalls: [
                {
                  id: `call_${id}`,
                  name: "read_file",
                  argsJson: JSON.stringify({ path: "notes.md" }),
                  output: toolOutput,
                },
              ],
            },
          ],
        }
      : {}),
    status: "completed",
    createdAt: 1,
    updatedAt: 1,
  });

  const mUser1 = makeMsg("u1", "user");
  const mAssistOld = makeMsg("a1", "assistant", longOldOut);
  const mUser2 = makeMsg("u2", "user");
  const mAssistMid = makeMsg("a2", "assistant", recentOut);
  const mUser3 = makeMsg("u3", "user");
  const mAssistLatest = makeMsg("a3", "assistant", recentOut);

  const rawTokens = estimateMessageContextTokens(mAssistOld);
  assert.ok(rawTokens > 750, `应将 agentSteps 工具输出计入 token 估算，实际: ${rawTokens}`);

  const micro = microcompactStaleToolOutputs([mUser1, mAssistOld, mUser2, mAssistMid, mUser3, mAssistLatest], 2);
  assert.equal(micro.compactedTools, 1, "应只微压缩早于最近 2 轮助手回复的陈旧超长工具输出");
  const compactedOldOut = micro.messages[1].agentSteps![0].toolCalls[0].output;
  assert.ok(compactedOldOut.startsWith("A".repeat(900)));
  assert.ok(compactedOldOut.includes("历史工具输出已微压缩"));
  assert.ok(compactedOldOut.endsWith("Z".repeat(400)));
  assert.ok(estimateMessageContextTokens(micro.messages[1]) < rawTokens);
  assert.equal(mAssistOld.agentSteps![0].toolCalls[0].output, longOldOut, "不得原地修改原消息对象");
  assert.equal(micro.messages[3].agentSteps![0].toolCalls[0].output, recentOut, "倒数第 2 轮助手回复应完整保留");
  assert.equal(micro.messages[5].agentSteps![0].toolCalls[0].output, recentOut, "最后 1 轮助手回复应完整保留");

  // 验证 Anthropic Messages 适配器三断点 cache_control 与 cache_creation_input_tokens 统计
  interface CapturedAnthBody {
    system?: Array<{ type: string; text: string; cache_control?: { type: string } }>;
    tools?: Array<{ name: string; cache_control?: { type: string } }>;
    messages?: Array<{ role: string; content: Array<{ type: string; cache_control?: { type: string } }> }>;
  }
  const captured: { body?: CapturedAnthBody } = {};

  const anthServer = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    captured.body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as CapturedAnthBody;
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.write(
      `event: message_start\ndata: ${JSON.stringify({
        type: "message_start",
        message: {
          usage: {
            input_tokens: 120,
            cache_read_input_tokens: 800,
            cache_creation_input_tokens: 80,
            output_tokens: 5,
          },
        },
      })}\n\n`,
    );
    res.write(
      `event: content_block_delta\ndata: ${JSON.stringify({
        type: "content_block_delta",
        delta: { type: "text_delta", text: "缓存断点验证完成" },
      })}\n\n`,
    );
    res.write(
      `event: message_delta\ndata: ${JSON.stringify({
        type: "message_delta",
        usage: { output_tokens: 15 },
      })}\n\n`,
    );
    res.write(`event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`);
    res.end();
  });

  await new Promise<void>((resolve) => anthServer.listen(0, "127.0.0.1", () => resolve()));
  try {
    const addr = anthServer.address();
    assert.ok(addr && typeof addr === "object");
    const conn: ConnectionConfig = {
      id: "conn_anth_cache",
      name: "Anthropic Cache Mock",
      presetId: "claude",
      protocol: "anthropic",
      baseUrl: `http://127.0.0.1:${addr.port}/v1`,
      models: [{ id: "claude-sonnet-4-6", label: "Claude", supportedEfforts: ["off", "low"] }],
      defaultModelId: "claude-sonnet-4-6",
      requiresApiKey: true,
      hasApiKey: true,
      isLocal: false,
      enabled: true,
      createdAt: 1,
      updatedAt: 1,
    };

    const events = [];
    for await (const ev of anthropicAdapter.stream({
      connection: conn,
      apiKey: "sk-ant-mock",
      modelId: "claude-sonnet-4-6",
      reasoningEffort: "off",
      messages: [makeMsg("h1", "user"), makeMsg("h2", "assistant"), makeMsg("h3", "user")],
      tools: [
        { name: "read_file", description: "read", inputSchema: { type: "object", properties: {} } },
        { name: "write_file", description: "write", inputSchema: { type: "object", properties: {} } },
      ],
      signal: new AbortController().signal,
    })) {
      events.push(ev);
    }

    const reqBody = captured.body;
    assert.ok(reqBody, "应成功向本地 mock Anthropic 服务发出请求");
    assert.equal(reqBody.system?.[0]?.cache_control?.type, "ephemeral");
    assert.equal(reqBody.tools?.[0]?.cache_control, undefined);
    assert.equal(reqBody.tools?.[1]?.cache_control?.type, "ephemeral");
    assert.equal(reqBody.messages?.length, 3);
    assert.equal(reqBody.messages?.[1]?.content?.at(-1)?.cache_control?.type, "ephemeral");
    // 滚动缓存：最后一条消息（最新工具结果）也打断点，下一步工具循环可整段命中；总数不超过厂商上限 4 个
    assert.equal(reqBody.messages?.[2]?.content?.at(-1)?.cache_control?.type, "ephemeral");
    assert.ok((JSON.stringify(reqBody).match(/"cache_control"/gu)?.length ?? 0) <= 4);

    const usageEv = events.find((e) => e.type === "usage");
    assert.ok(usageEv && usageEv.type === "usage");
    assert.equal(usageEv.usage.inputTokens, 1000, "总输入 token 应累加 uncached + cache_read + cache_creation");
    assert.equal(usageEv.usage.cacheReadTokens, 800);
    assert.equal(usageEv.usage.cacheHitRate, 0.8);
    assert.equal(usageEv.usage.outputTokens, 15);
  } finally {
    await new Promise<void>((resolve) => anthServer.close(() => resolve()));
  }
});
