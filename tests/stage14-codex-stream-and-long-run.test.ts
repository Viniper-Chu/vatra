import assert from "node:assert/strict";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { join } from "node:path";
import { after, before, test } from "node:test";
import type { ChatMessage, ChatStreamEvent } from "../src/shared/protocol";
import { splitMessageForInterleaving } from "../src/shared/turn-stream-split";
import { VatraDatabase } from "../src/backend/db";
import { createMemorySecretStore } from "../src/backend/keychain";
import { dispatchRpc } from "../src/backend/rpc-router";
import { RunManager } from "../src/backend/run-manager";
import { classifyTurnIntent } from "../src/backend/runtime/intent-router";
import {
  MAX_AGENT_STEPS,
  MAX_MID_TURN_COMPACTIONS,
} from "../src/backend/runtime/runtime-helpers";
import { scratchPath } from "./helpers/scratch-dir";

const tmpRoot = scratchPath("test-stage14");
const dbPath = join(tmpRoot, "stage14.sqlite");
const wsDir = join(tmpRoot, "workspace");
const secrets = createMemorySecretStore();

let mockServer: http.Server;
let mockPort = 0;
let db: VatraDatabase;
let runs: RunManager;
let ctx: { db: VatraDatabase; secrets: ReturnType<typeof createMemorySecretStore>; runs: RunManager };
let capturedMessagesLog: Array<Array<{ role: string; content?: unknown }>> = [];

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
      rejectDone(new Error("stage14 waitRunTerminal timeout"));
    }, 25_000).unref();
  });
}

before(async () => {
  mkdirSync(wsDir, { recursive: true });
  writeFileSync(
    join(wsDir, "note.txt"),
    `${Array.from({ length: 120 }, (_, i) => `Math exam source line ${i + 1}`).join("\n")}\n`,
    "utf8",
  );

  mockServer = http.createServer(async (req, res) => {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const bodyStr = Buffer.concat(chunks).toString("utf8");

    if (req.method === "GET" && url.pathname.endsWith("/models")) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ data: [{ id: "mock-s14" }] }));
      return;
    }

    if (req.method === "POST" && url.pathname.endsWith("/v1/chat/completions")) {
      const body = JSON.parse(bodyStr) as {
        messages: Array<{ role: string; content?: unknown }>;
        tool_choice?: unknown;
      };
      capturedMessagesLog.push(body.messages);
      const userMsgs = body.messages.filter((m) => m.role === "user");
      const allUserText = userMsgs.map((m) => String(m.content ?? "")).join("\n");
      const lastMsg = body.messages[body.messages.length - 1];
      const toolMsgs = body.messages.filter((m) => m.role === "tool");

      res.writeHead(200, { "Content-Type": "text/event-stream" });

      if (allUserText.includes("LONG_68_AND_TRANSITION_TEST")) {
        const hasTransitionNudge = String(lastMsg?.content ?? "").includes("系统执行续推");
        if (toolMsgs.length < 68) {
          const stepNum = toolMsgs.length + 1;
          res.write(
            `data: ${JSON.stringify({
              choices: [
                {
                  delta: {
                    content: stepNum % 16 === 1 ? `第 ${stepNum} 步检索中。` : undefined,
                    tool_calls: [
                      {
                        index: 0,
                        id: `s14_tc_${stepNum}`,
                        type: "function",
                        function: {
                          name: "read_file",
                          arguments: JSON.stringify({ path: "note.txt", startLine: stepNum, endLine: stepNum }),
                        },
                      },
                    ],
                  },
                },
              ],
              usage: { prompt_tokens: 400 + stepNum, completion_tokens: 20 },
            })}\n\n`,
          );
          res.write("data: [DONE]\n\n");
          res.end();
          return;
        }

        if (toolMsgs.length === 68 && !hasTransitionNudge) {
          // 模拟模型在第 68 步后仅发出一句“现在精确检索...”过渡语却漏发 tool_call
          res.write(
            `data: ${JSON.stringify({
              choices: [
                {
                  delta: {
                    content: "题库 SQLite 已定位。现在精确检索这道不等式题的完整原解。",
                  },
                },
              ],
              usage: { prompt_tokens: 1800, completion_tokens: 18 },
            })}\n\n`,
          );
          res.write("data: [DONE]\n\n");
          res.end();
          return;
        }

        if (toolMsgs.length === 68 && hasTransitionNudge) {
          res.write(
            `data: ${JSON.stringify({
              choices: [
                {
                  delta: {
                    tool_calls: [
                      {
                        index: 0,
                        id: "s14_tc_69",
                        type: "function",
                        function: {
                          name: "read_file",
                          arguments: JSON.stringify({ path: "note.txt", startLine: 69, endLine: 69 }),
                        },
                      },
                    ],
                  },
                },
              ],
              usage: { prompt_tokens: 1900, completion_tokens: 16 },
            })}\n\n`,
          );
          res.write("data: [DONE]\n\n");
          res.end();
          return;
        }

        res.write(
          `data: ${JSON.stringify({
            choices: [
              {
                delta: {
                  content: "全部 68 步检索与最终组卷已完成。",
                },
              },
            ],
            usage: { prompt_tokens: 2000, completion_tokens: 24 },
          })}\n\n`,
        );
        res.write("data: [DONE]\n\n");
        res.end();
        return;
      }

      if (allUserText.includes("DOC_FIRST_TURN")) {
        res.write(
          `data: ${JSON.stringify({
            choices: [{ delta: { content: "首轮已定位试卷结构。" } }],
            usage: { prompt_tokens: 300, completion_tokens: 12 },
          })}\n\n`,
        );
        res.write("data: [DONE]\n\n");
        res.end();
        return;
      }

      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "已完成。" } }] })}\n\n`);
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

after(() => {
  runs.dispose();
  db.close();
  mockServer.close();
  rmSync(tmpRoot, { recursive: true, force: true });
});

test("1. splitMessageForInterleaving 严格分离超长链路中途说明/命令与最终输出", () => {
  const narrations = Array.from({ length: 6 }, (_, i) => `阶段 ${i + 1}：自检并通过第 ${i + 1} 项核查。`);
  const steps = Array.from({ length: 68 }, (_, i) => ({
    stepIndex: i,
    content: i % 12 === 0 ? narrations[Math.floor(i / 12)] : "",
    toolCalls: [
      {
        id: `tc_${i}`,
        name: i === 0 ? ("update_steps" as const) : ("run_command" as const),
        argsJson: JSON.stringify({ command: `echo step_${i}` }),
        output: `ok_${i}`,
      },
    ],
  }));
  const finalConclusion = "### 最终试卷输出\n\n已完成 16 道高考压轴题筛选与双版 PDF 输出。";
  steps.push({
    stepIndex: 68,
    content: finalConclusion,
    toolCalls: [],
  });

  const msg: ChatMessage = {
    id: "m_long_split",
    sessionId: "s_split",
    parentId: null,
    role: "assistant",
    content: [...narrations, finalConclusion].join("\n\n"),
    thinkingSegments: [{ index: 0, text: "先检查模板", startedAt: 1000, endedAt: 3500, durationMs: 2500, tokens: 10 }],
    toolCalls: steps.flatMap((s) =>
      s.toolCalls.map((tc) => ({
        id: tc.id,
        name: tc.name as import("../src/shared/protocol").ToolCallRecord["name"],
        argsJson: tc.argsJson,
        title: tc.name === "run_command" ? "运行终端命令" : "更新分步",
        target: tc.name === "run_command" ? "echo" : "",
        riskLevel: tc.name === "run_command" ? ("command" as const) : ("read" as const),
        status: "completed" as const,
        output: tc.output,
        startedAt: 1000,
        endedAt: 4000,
      })),
    ),
    agentSteps: steps,
    taskSteps: [{ id: "s1", title: "完成", status: "done" }],
    status: "completed",
    createdAt: 1000,
    updatedAt: 5000,
  };

  const split = splitMessageForInterleaving(msg);
  assert.equal(split.hasProcessContent, true);
  assert.equal(split.interleavedSteps.length, 68);
  assert.equal(split.interleavedSteps[0]?.toolCalls.length, 0, "隐藏调度工具 update_steps 应从过程行过滤");
  assert.equal(split.interleavedSteps[1]?.toolCalls.length, 1);
  assert.equal(split.concludingMarkdown, finalConclusion, "最终输出不得掺入中途阶段说明文字");
  assert.equal(split.concludingMarkdown.includes("阶段 1"), false);

  const liveStep0Msg: ChatMessage = {
    ...msg,
    status: "streaming",
    agentSteps: [],
    content: "先查看题库目录。",
    toolCalls: [msg.toolCalls[1]!],
    taskSteps: [],
    thinkingSegments: [],
  };
  const liveSplit = splitMessageForInterleaving(liveStep0Msg);
  assert.equal(liveSplit.interleavedSteps.length, 1);
  assert.equal(liveSplit.interleavedSteps[0]?.narration, "先查看题库目录。");
  assert.equal(liveSplit.concludingMarkdown, "");
});

test("2. 单轮突破 64 步至 256 步上限，且中途动作过渡句漏发工具时自动续推完成", async () => {
  assert.ok(MAX_AGENT_STEPS >= 256, "单轮步数预算应扩至 256 以上");
  assert.ok(MAX_MID_TURN_COMPACTIONS >= 10, "轮内自动压缩次数应允许长链路多轮触发");

  capturedMessagesLog = [];
  const conn = await dispatchRpc(ctx, "connections.save", {
    name: "Stage14 Long Mock",
    presetId: "openai",
    protocol: "openai-chat",
    baseUrl: `http://127.0.0.1:${mockPort}/v1`,
    models: [{ id: "mock-s14", label: "Mock S14", contextTokens: 65536, supportedEfforts: ["off", "low"] }],
    defaultModelId: "mock-s14",
    requiresApiKey: true,
    apiKey: "s14-key",
    enabled: true,
  });

  const sess = await dispatchRpc(ctx, "sessions.create", {
    connectionId: conn.connection.id,
    modelId: "mock-s14",
    workspaceDir: wsDir,
    permissionMode: "full",
  });

  const donePromise = waitRunTerminal(sess.summary.id);
  await dispatchRpc(ctx, "chat.send", {
    sessionId: sess.summary.id,
    content: "LONG_68_AND_TRANSITION_TEST 请持续核查直到全部完成",
  });
  const terminal = await donePromise;
  assert.equal(terminal.type, "run.completed");

  const detail = await dispatchRpc(ctx, "sessions.get", { sessionId: sess.summary.id });
  const assistant = detail.messages.at(-1)!;
  assert.equal(assistant.toolCalls.length, 69, "第 68 步后应突破原 64 上限并在过渡句续推后完成第 69 次工具调用");
  assert.ok((assistant.agentSteps?.length ?? 0) >= 70);
  const split = splitMessageForInterleaving(assistant);
  assert.match(split.concludingMarkdown, /全部 68 步检索与最终组卷已完成/);
  assert.equal(
    capturedMessagesLog.some((msgs) => String(msgs[msgs.length - 1]?.content ?? "").includes("系统执行续推")),
    true,
    "漏发 tool_call 的中途过渡句应触发 [系统执行续推]",
  );
});

test("3. 多轮对话输入「继续」继承前序任务路由，新会话仍保持澄清兜底", async () => {
  const newClarify = classifyTurnIntent({
    userText: "继续",
    hasBoundWorkspace: false,
    workflowMode: "default",
    hasPriorTurns: false,
  });
  assert.equal(newClarify.decision.kind, "clarify_fallback");

  const continuedDoc = classifyTurnIntent({
    userText: "继续",
    hasBoundWorkspace: false,
    workflowMode: "default",
    hasPriorTurns: true,
    priorRouteKind: "doc_publishing",
  });
  assert.equal(continuedDoc.decision.kind, "doc_publishing");

  const continuedWithWorkspace = classifyTurnIntent({
    userText: "继续完成",
    hasBoundWorkspace: true,
    workflowMode: "default",
    hasPriorTurns: true,
    priorRouteKind: "clarify_fallback",
  });
  assert.equal(continuedWithWorkspace.decision.kind, "code_engineering");

  const conn = await dispatchRpc(ctx, "connections.save", {
    name: "Stage14 Continue Mock",
    presetId: "openai",
    protocol: "openai-chat",
    baseUrl: `http://127.0.0.1:${mockPort}/v1`,
    models: [{ id: "mock-s14", label: "Mock S14", supportedEfforts: ["off"] }],
    defaultModelId: "mock-s14",
    requiresApiKey: true,
    apiKey: "s14-key",
    enabled: true,
  });

  const sess = await dispatchRpc(ctx, "sessions.create", {
    connectionId: conn.connection.id,
    modelId: "mock-s14",
  });

  const turn1Done = waitRunTerminal(sess.summary.id);
  await dispatchRpc(ctx, "chat.send", { sessionId: sess.summary.id, content: "DOC_FIRST_TURN 生成高三数学试卷" });
  await turn1Done;

  const turn2Done = waitRunTerminal(sess.summary.id);
  await dispatchRpc(ctx, "chat.send", { sessionId: sess.summary.id, content: "继续" });
  await turn2Done;

  const detail = await dispatchRpc(ctx, "sessions.get", { sessionId: sess.summary.id });
  const a2 = detail.messages.at(-1)!;
  assert.equal(a2.patternTrace?.route?.kind, "doc_publishing", "多轮续跑发送「继续」应继承前序 doc_publishing 路由");
});
