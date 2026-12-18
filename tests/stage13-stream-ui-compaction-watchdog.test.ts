import assert from "node:assert/strict";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { join } from "node:path";
import { after, before, test } from "node:test";
import type { AgentStepRecord, ChatMessage, ChatStreamEvent } from "../src/shared/protocol";
import { formatCleanToolPreview, shortenDisplayPath } from "../src/shared/path-utils";
import { HIDDEN_ORCHESTRATION_TOOLS } from "../src/shared/tool-taxonomy";
import { VatraDatabase } from "../src/backend/db";
import { createMemorySecretStore } from "../src/backend/keychain";
import { readSseFrames } from "../src/backend/providers/sse-reader";
import { dispatchRpc } from "../src/backend/rpc-router";
import type { RpcContext } from "../src/backend/rpc/context";
import { RunManager } from "../src/backend/run-manager";
import { compactInFlightSteps } from "../src/backend/runtime/context-compactor";
import { estimateMessageContextTokens } from "../src/backend/runtime/token-estimator";
import { buildExtendedToolMetadata } from "../src/backend/tools/tool-metadata";
import { executeShellCommandInWorkspace } from "../src/backend/workspace-edit-exec";
import { scratchPath } from "./helpers/scratch-dir";

const tmpRoot = scratchPath("test-stage13");
const wsDir = join(tmpRoot, "workspace");
const dbPath = join(tmpRoot, "vatra-stage13.db");
const secrets = createMemorySecretStore();

let db: VatraDatabase;
let runs: RunManager;
let ctx: RpcContext;
let mockServer: http.Server;
let mockPort = 0;
let capturedRequests: Array<{ messages: Array<Record<string, unknown>>; sys: string }> = [];

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function writeOpenAiSse(
  res: http.ServerResponse,
  opts: {
    content?: string;
    reasoning?: string;
    toolCalls?: Array<{ id: string; name: string; arguments: string }>;
    finishReason?: string;
    usage?: { prompt_tokens: number; completion_tokens: number; reasoning_tokens?: number };
  },
) {
  res.writeHead(200, { "Content-Type": "text/event-stream" });
  if (opts.reasoning) {
    res.write(`data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: opts.reasoning } }] })}\n\n`);
  }
  if (opts.content) {
    res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: opts.content } }] })}\n\n`);
  }
  if (opts.toolCalls?.length) {
    res.write(
      `data: ${JSON.stringify({
        choices: [
          {
            delta: {
              tool_calls: opts.toolCalls.map((tc, idx) => ({
                index: idx,
                id: tc.id,
                type: "function",
                function: { name: tc.name, arguments: tc.arguments },
              })),
            },
          },
        ],
      })}\n\n`,
    );
  }
  res.write(
    `data: ${JSON.stringify({
      choices: [{ delta: {}, finish_reason: opts.finishReason ?? (opts.toolCalls?.length ? "tool_calls" : "stop") }],
      ...(opts.usage
        ? {
            usage: {
              prompt_tokens: opts.usage.prompt_tokens,
              completion_tokens: opts.usage.completion_tokens,
              ...(opts.usage.reasoning_tokens
                ? { completion_tokens_details: { reasoning_tokens: opts.usage.reasoning_tokens } }
                : {}),
            },
          }
        : {}),
    })}\n\n`,
  );
  res.write("data: [DONE]\n\n");
  res.end();
}

before(async () => {
  mkdirSync(join(wsDir, "adapters"), { recursive: true });
  writeFileSync(join(wsDir, "adapters", "codex.md"), "# Codex\n", "utf8");
  writeFileSync(join(wsDir, "adapters", "hermes.md"), "# Hermes\n", "utf8");

  let midTurnPhase = 0;

  mockServer = http.createServer(async (req, res) => {
    const reqUrl = new URL(req.url || "/", "http://127.0.0.1");
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const bodyStr = Buffer.concat(chunks).toString("utf8");

    if (req.method === "GET" && reqUrl.pathname.endsWith("/models")) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ data: [{ id: "mock-compact-64k" }] }));
      return;
    }

    if (req.method === "POST" && reqUrl.pathname.endsWith("/chat/completions")) {
      const body = JSON.parse(bodyStr) as { messages: Array<Record<string, unknown>> };
      const sysMsg = String(body.messages.find((m) => m.role === "system")?.content ?? "");
      capturedRequests.push({ messages: body.messages, sys: sysMsg });

      if (sysMsg.includes("上下文压缩助手")) {
        writeOpenAiSse(res, {
          content: "【阶段摘要】已完成目录探索并筛选关键试题文件。",
          usage: { prompt_tokens: 400, completion_tokens: 40 },
        });
        return;
      }

      const allUserText = body.messages
        .filter((m) => m.role === "user")
        .map((m) => String(m.content ?? ""))
        .join("\n");

      if (allUserText.includes("MID_TURN_LENGTH_OVERFLOW")) {
        midTurnPhase += 1;
        if (midTurnPhase === 1) {
          writeOpenAiSse(res, {
            content: "先查看目录结构。",
            reasoning: "thinking phase 1",
            toolCalls: [{ id: "call_ls_1", name: "list_files", arguments: JSON.stringify({ path: "." }) }],
            usage: { prompt_tokens: 18_000, completion_tokens: 80 },
          });
          return;
        }
        if (midTurnPhase === 2) {
          writeOpenAiSse(res, {
            content: "半截思考输出……",
            reasoning: "very deep reasoning...",
            finishReason: "length",
            usage: { prompt_tokens: 58_000, completion_tokens: 900, reasoning_tokens: 800 },
          });
          return;
        }
        writeOpenAiSse(res, {
          content: "上下文压缩后已顺利接续完成全卷生成。",
          finishReason: "stop",
          usage: { prompt_tokens: 3_200, completion_tokens: 60 },
        });
        return;
      }

      if (allUserText.includes("BETWEEN_TURN_HEAVY_RESUME")) {
        writeOpenAiSse(res, {
          content: "第二轮已基于自动压缩摘要直接完成作答。",
          finishReason: "stop",
          usage: { prompt_tokens: 2_600, completion_tokens: 40 },
        });
        return;
      }

      writeOpenAiSse(res, { content: "ok", usage: { prompt_tokens: 300, completion_tokens: 10 } });
      return;
    }

    res.writeHead(404);
    res.end();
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

test("1. 过程流工具摘要净化、相对路径折叠、隐藏调度工具与无 raw action target 泄漏", () => {
  assert.equal(HIDDEN_ORCHESTRATION_TOOLS.has("update_steps"), true);
  assert.equal(HIDDEN_ORCHESTRATION_TOOLS.has("exit_plan_mode"), true);

  const meta = buildExtendedToolMetadata(
    "code_intelligence",
    {
      action: "batch_search",
      queries: [{ pattern: "椭圆离心率" }, { pattern: "极值点偏移" }],
    },
    "{}",
    "tc_code_1",
  );
  assert.equal(meta.target, "椭圆离心率、极值点偏移");
  assert.notEqual(meta.target, "batch_search");

  const homeSample = "/Users/example_owner/work/project/adapters/codex.md";
  const shortened = shortenDisplayPath(homeSample, "/Users/example_owner/work/project");
  assert.equal(shortened, "adapters/codex.md");
  assert.equal(shortenDisplayPath(homeSample), "~/work/project/adapters/codex.md");

  const rawListOut = [
    "/Users/example_owner/AgentWorkspace/instruction-context-maintenance/adapters/codex.md",
    "/Users/example_owner/AgentWorkspace/instruction-context-maintenance/adapters/hermes.md",
    "/Users/example_owner/AgentWorkspace/instruction-context-maintenance/current.json",
  ].join("\n");
  const listPreview = formatCleanToolPreview({
    name: "list_files",
    output: rawListOut,
    target: "/Users/example_owner/AgentWorkspace/instruction-context-maintenance",
  });
  assert.equal(listPreview, "adapters/codex.md\nadapters/hermes.md\ncurrent.json");
});

test("2. 轮内 75% / finish_reason=length 自动压缩恢复、Reasoning Token 精确估算与陈旧 in_progress 自愈", async () => {
  capturedRequests = [];
  const conn = await dispatchRpc(ctx, "connections.save", {
    name: "Compact Mock",
    presetId: "openai",
    protocol: "openai-chat",
    baseUrl: `http://127.0.0.1:${mockPort}/v1`,
    models: [
      {
        id: "mock-compact-64k",
        label: "Mock64K",
        contextTokens: 65536,
        supportedEfforts: ["off", "low", "high"],
      },
    ],
    defaultModelId: "mock-compact-64k",
    requiresApiKey: true,
    apiKey: "test-mock-key",
  });

  // 2A: token-estimator 计入 agentSteps.reasoning
  const heavyAssistant: ChatMessage = {
    id: "msg_reason_est",
    sessionId: "s_est",
    parentId: null,
    role: "assistant",
    content: "ok",
    thinkingSegments: [],
    toolCalls: [],
    agentSteps: [
      {
        stepIndex: 0,
        reasoning: "长思考".repeat(6000),
        content: "",
        toolCalls: [],
      },
    ],
    status: "completed",
    createdAt: 1,
    updatedAt: 1,
  };
  assert.ok(estimateMessageContextTokens(heavyAssistant) > 10_000, "应将 step.reasoning 计入上下文 token 估算");

  // compactInFlightSteps 在 4+ 步高占用时应剥离早期步骤 reasoning
  const stepsToTrim: AgentStepRecord[] = Array.from({ length: 5 }, (_, i) => ({
    stepIndex: i,
    reasoning: "S".repeat(8000),
    content: "",
    toolCalls: [{ id: `t_${i}`, name: "read_file", argsJson: "{}", output: "ok" }],
  }));
  const trimRes = compactInFlightSteps(stepsToTrim);
  assert.ok(trimRes.compactedReasoning >= 3);
  assert.equal(stepsToTrim[0]!.reasoning, "");
  assert.equal(stepsToTrim[4]!.reasoning?.length, 8000);

  // 2B: 单轮进行中遇到 finish_reason=length（64K 触顶），自动压缩并续跑完成而不卡死
  const sess = await dispatchRpc(ctx, "sessions.create", {
    connectionId: conn.connection.id,
    modelId: "mock-compact-64k",
    reasoningEffort: "high",
    workspaceDir: wsDir,
    permissionMode: "full",
  });
  const events: ChatStreamEvent[] = [];
  const unsub = runs.subscribe(sess.summary.id, (ev) => events.push(ev));

  await dispatchRpc(ctx, "chat.send", {
    sessionId: sess.summary.id,
    content: "MID_TURN_LENGTH_OVERFLOW 请完成整份任务",
  });
  while (runs.isRunning(sess.summary.id)) await sleep(20);
  unsub();

  const detailAfterMid = await dispatchRpc(ctx, "sessions.get", { sessionId: sess.summary.id });
  const finalMsg = detailAfterMid.messages.at(-1)!;
  assert.equal(finalMsg.status, "completed");
  assert.ok(finalMsg.content.includes("上下文压缩后已顺利接续完成全卷生成"));
  assert.ok(events.some((e) => e.type === "session.compacted"), "轮内触发自动压缩应广播 session.compacted");
  assert.ok(detailAfterMid.contextSummary?.includes("【阶段摘要】"));

  // 验证第 4 次模型请求（压缩后续跑）的 prompt 已收窄并携带压缩摘要
  const nonCompactReqs = capturedRequests.filter((r) => !r.sys.includes("上下文压缩助手"));
  assert.equal(nonCompactReqs.length, 3);
  assert.ok(String(nonCompactReqs[2]!.messages[1]?.content ?? "").includes("已自动压缩的早先工作上下文"));

  // 2C: 仅 1 轮极重对话（[user_1, assistant_1_64k]）在加载时自愈 in_progress，手动/跨轮均可压缩到 assistant_1
  const sessHeavy = await dispatchRpc(ctx, "sessions.create", {
    connectionId: conn.connection.id,
    modelId: "mock-compact-64k",
    reasoningEffort: "high",
    workspaceDir: wsDir,
    permissionMode: "full",
  });
  const sidH = sessHeavy.summary.id;
  const heavyThinking = "导数分析".repeat(8000);
  const u1Id = "msg_heavy_u1";
  const a1Id = "msg_heavy_a1";
  db.insertMessage({
    id: u1Id,
    sessionId: sidH,
    parentId: null,
    role: "user",
    content: "生成高难度高考数学卷",
    thinkingSegments: [],
    toolCalls: [],
    status: "completed",
    createdAt: 1000,
    updatedAt: 1001,
  });
  db.insertMessage({
    id: a1Id,
    sessionId: sidH,
    parentId: u1Id,
    role: "assistant",
    content: "第一轮长检索完成",
    thinkingSegments: [],
    toolCalls: [{ id: "tc_run_leftover", name: "read_file", argsJson: "{}", title: "读取", target: "a.md", riskLevel: "read", status: "running", output: "", startedAt: 1002 }],
    agentSteps: [{ stepIndex: 0, reasoning: heavyThinking, content: "ok", toolCalls: [{ id: "tc_1", name: "read_file", argsJson: "{}", output: "X".repeat(2000) }] }],
    taskSteps: [
      { id: "s1", title: "检索完成", status: "done" },
      { id: "s2", title: "卡在排版步骤", status: "in_progress" },
    ],
    usage: {
      inputTokens: 64338,
      outputTokens: 2000,
      reasoningTokens: 1500,
      cacheReadTokens: 64000,
      cacheHitRate: 0.99,
      promptMs: 1000,
      tokensPerSecond: 33,
    },
    status: "completed",
    createdAt: 1002,
    updatedAt: 1003,
  });

  // 读取时自动自愈已完成消息上残留的 in_progress / running 状态
  const healedDetail = await dispatchRpc(ctx, "sessions.get", { sessionId: sidH });
  const healedA1 = healedDetail.messages.find((m) => m.id === a1Id)!;
  assert.equal(healedA1.taskSteps![1]!.status, "pending", "已完成消息残留的 in_progress 步骤加载时应复位为 pending");
  assert.equal(healedA1.toolCalls[0]!.status, "error", "已完成消息残留的 running 工具加载时应收敛为 error");

  // 手动 chat.compact 遇到仅 2 条但高达 64K 的对话时，应将 keepTail 降至 0 以彻底覆盖 assistant_1
  const manualCompact = await dispatchRpc(ctx, "chat.compact", { sessionId: sidH });
  assert.equal(manualCompact.compactedCount, 2);
  assert.equal(manualCompact.session.compactedUntilMessageId, a1Id);

  // 清空压缩锚点再测试：直接发送第 2 轮时，即便 history 只有 [u1, a1, u2] (<=4 条)，也必须自动压缩 a1
  db.saveSessionCompaction(sidH, "", null);
  capturedRequests = [];
  await dispatchRpc(ctx, "chat.send", { sessionId: sidH, content: "BETWEEN_TURN_HEAVY_RESUME" });
  while (runs.isRunning(sidH)) await sleep(20);
  const afterBetweenAuto = await dispatchRpc(ctx, "sessions.get", { sessionId: sidH });
  assert.equal(afterBetweenAuto.compactedUntilMessageId, a1Id, "跨轮 2 条重历史也必须自动推进压缩锚点至 assistant_1");
  const resumeReq = capturedRequests.find((r) => !r.sys.includes("上下文压缩助手"))!;
  assert.equal(resumeReq.messages.filter((m) => m.role === "assistant").length, 0, "旧 64K 助手重历史已被压缩摘要替代");
});

test("3. SSE 无响应看门狗与后台残留文件描述符 shell 不卡死", async () => {
  // 3A: readSseFrames 遇到挂死流在 idleTimeoutMs 后主动抛出明确超时错误
  const hangingStream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode("data: {\"choices\":[{\"delta\":{\"content\":\"hi\"}}]}\n\n"));
      // 故意不 close 也不再推送任何字节
    },
  });
  const gotFrames: string[] = [];
  await assert.rejects(
    async () => {
      for await (const f of readSseFrames(hangingStream, new AbortController().signal, 90)) {
        gotFrames.push(f.data);
      }
    },
    /模型流式生成无响应超时/,
  );
  assert.equal(gotFrames.length, 1);

  // 3B: 子 shell 拉起后台长睡进程（继承 stdout/stderr fd）时，主 shell 退出后 300ms 内快速收尾返回
  const startedAt = Date.now();
  const shellRes = await executeShellCommandInWorkspace(
    wsDir,
    "echo SHELL_DONE && (sleep 15 &)",
    8000,
    new AbortController().signal,
  );
  const elapsedMs = Date.now() - startedAt;
  assert.equal(shellRes.isError, undefined);
  assert.ok(shellRes.output.includes("SHELL_DONE"));
  assert.ok(elapsedMs < 2500, `shell 应在后台子进程未关 fd 时快速返回，实际耗时 ${elapsedMs}ms`);
});
