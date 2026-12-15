import assert from "node:assert/strict";
import http from "node:http";
import { after, before, test } from "node:test";
import type { ChatMessage, ConnectionConfig } from "../src/shared/protocol";
import { anthropicAdapter, toAnthropicMessages } from "../src/backend/providers/anthropic";
import { geminiAdapter } from "../src/backend/providers/gemini";
import { openAICompatibleAdapter } from "../src/backend/providers/openai-compatible";
import {
  describeInlineStreamError,
  isRetryableStreamError,
  ProviderStreamError,
  type ProviderDeltaEvent,
  type ProviderStreamOptions,
} from "../src/backend/providers/types";

/**
 * 阶段 20：厂商推理签名回放（Anthropic thinking / Gemini thoughtSignature）、
 * 流内错误帧识别、零产出断流可重试、OpenAI 无 index 并行工具调用槽位、工具参数提前播报。
 */

type Handler = (body: Record<string, unknown>, res: http.ServerResponse) => void | Promise<void>;
const handlers = new Map<string, Handler>();
const received: Array<{ path: string; body: Record<string, unknown> }> = [];
let server: http.Server;
let port = 0;

before(async () => {
  server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const raw = Buffer.concat(chunks).toString("utf8");
    const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
    const path = new URL(req.url || "/", "http://127.0.0.1").pathname;
    received.push({ path, body });
    const h = handlers.get(path);
    if (!h) {
      res.writeHead(404).end();
      return;
    }
    await h(body, res);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  port = (server.address() as { port: number }).port;
});

after(() => {
  server.close();
});

const sse = (res: http.ServerResponse, frames: Array<{ event?: string; data: unknown }>) => {
  res.writeHead(200, { "Content-Type": "text/event-stream" });
  for (const f of frames) {
    res.write(`${f.event ? `event: ${f.event}\n` : ""}data: ${typeof f.data === "string" ? f.data : JSON.stringify(f.data)}\n\n`);
  }
  res.end();
};

const conn = (protocol: ConnectionConfig["protocol"], prefix: string, modelId: string): ConnectionConfig =>
  ({
    id: `c-${prefix}`,
    name: prefix,
    protocol,
    baseUrl: `http://127.0.0.1:${port}/${prefix}`,
    isLocal: false,
    requiresApiKey: true,
    models: [{ id: modelId, label: modelId, supportedEfforts: ["off", "low", "medium", "high"], contextTokens: 200000 }],
  }) as unknown as ConnectionConfig;

const userMsg = (content: string): ChatMessage =>
  ({
    id: `u-${content.length}`,
    sessionId: "s",
    parentId: null,
    role: "user",
    content,
    thinkingSegments: [],
    toolCalls: [],
    status: "completed",
    createdAt: 1,
    updatedAt: 1,
  }) as ChatMessage;

async function collect(it: AsyncIterable<ProviderDeltaEvent>): Promise<ProviderDeltaEvent[]> {
  const out: ProviderDeltaEvent[] = [];
  for await (const ev of it) out.push(ev);
  return out;
}

const baseOpts = (connection: ConnectionConfig, modelId: string, extra: Partial<ProviderStreamOptions> = {}): ProviderStreamOptions => ({
  connection,
  apiKey: "k",
  modelId,
  reasoningEffort: "high",
  messages: [userMsg("修复 bug")],
  tools: [{ name: "read_file", description: "读文件", inputSchema: { type: "object", properties: { path: { type: "string" } } } }],
  signal: new AbortController().signal,
  ...extra,
});

test("1. Anthropic 捕获 thinking 签名、提前播报工具调用，并在下一步原样回放", async () => {
  handlers.set("/ant/messages", (_body, res) =>
    sse(res, [
      { event: "message_start", data: { type: "message_start", message: { usage: { input_tokens: 10 } } } },
      { event: "content_block_start", data: { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "" } } },
      { event: "content_block_delta", data: { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "先读文件" } } },
      { event: "content_block_delta", data: { type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: "SIG-abc" } } },
      { event: "content_block_start", data: { type: "content_block_start", index: 1, content_block: { type: "redacted_thinking", data: "ENC" } } },
      { event: "content_block_start", data: { type: "content_block_start", index: 2, content_block: { type: "tool_use", id: "toolu_1", name: "read_file", input: {} } } },
      { event: "content_block_delta", data: { type: "content_block_delta", index: 2, delta: { type: "input_json_delta", partial_json: "{\"path\":\"a.ts\"}" } } },
      { event: "message_delta", data: { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 5 } } },
      { event: "message_stop", data: { type: "message_stop" } },
    ]),
  );
  const c = conn("anthropic", "ant", "claude-opus-4-6");
  const events = await collect(anthropicAdapter.stream(baseOpts(c, "claude-opus-4-6")));
  const startIdx = events.findIndex((e) => e.type === "tool-call-start");
  const callIdx = events.findIndex((e) => e.type === "tool-call");
  assert.ok(startIdx >= 0 && startIdx < callIdx, "工具名确定后应先于完整参数播报");
  const replay = events.find((e) => e.type === "replay-state");
  assert.ok(replay && replay.type === "replay-state");
  assert.deepEqual(replay.state.thinkingBlocks, [
    { type: "thinking", thinking: "先读文件", signature: "SIG-abc" },
    { type: "redacted_thinking", data: "ENC" },
  ]);

  // 首次请求：最后两条消息各一个滚动缓存断点，最多 4 个断点
  const firstBody = received.filter((r) => r.path === "/ant/messages").at(-1)!.body;
  assert.deepEqual(firstBody.thinking, { type: "adaptive" });
  const marks = JSON.stringify(firstBody).match(/"cache_control"/gu)?.length ?? 0;
  assert.ok(marks <= 4, `缓存断点不得超过 4 个，实际 ${marks}`);

  const assistant: ChatMessage = {
    ...userMsg(""),
    id: "a1",
    role: "assistant",
    agentSteps: [
      {
        stepIndex: 0,
        reasoning: "先读文件",
        replay: replay.state,
        content: "我先读一下文件。",
        toolCalls: [{ id: "toolu_1", name: "read_file", argsJson: "{\"path\":\"a.ts\"}", output: "" }],
      },
    ],
  };
  const same = toAnthropicMessages([userMsg("修复 bug"), assistant], true, false, "claude-opus-4-6");
  const asst = same.find((m) => m.role === "assistant")!;
  assert.equal(asst.content[0]!.type, "thinking", "思考块必须位于 assistant 消息开头");
  assert.equal(asst.content[1]!.type, "redacted_thinking");
  assert.equal(asst.content.at(-1)!.type, "tool_use");
  const toolResult = same.at(-1)!.content[0] as { type: string; content: string };
  assert.equal(toolResult.type, "tool_result");
  assert.equal(toolResult.content, "（无输出）", "空工具输出需要占位，避免厂商拒绝空内容");

  const other = toAnthropicMessages([userMsg("修复 bug"), assistant], true, false, "claude-sonnet-4-6");
  assert.ok(
    other.every((m) => m.content.every((b) => b.type !== "thinking" && b.type !== "redacted_thinking")),
    "换模型后签名失效，不得回放",
  );
});

test("2. Anthropic 不支持 adaptive 时自动回退到固定预算，再回退到关闭思考", async () => {
  let calls = 0;
  handlers.set("/ant-old/messages", (body, res) => {
    calls += 1;
    const thinking = body.thinking as { type?: string } | undefined;
    if (thinking?.type === "adaptive" || thinking?.type === "enabled") {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: { type: "invalid_request_error", message: `thinking.type: ${thinking.type} is not supported for this model` } }));
      return;
    }
    sse(res, [
      { event: "content_block_delta", data: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "好的" } } },
      { event: "message_stop", data: { type: "message_stop" } },
    ]);
  });
  const c = conn("anthropic", "ant-old", "claude-3-5-sonnet");
  const events = await collect(anthropicAdapter.stream(baseOpts(c, "claude-3-5-sonnet")));
  assert.equal(calls, 3, "adaptive → budget → off 三次尝试");
  assert.ok(events.some((e) => e.type === "text-delta" && e.text === "好的"));
  const budgetBody = received.filter((r) => r.path === "/ant-old/messages")[1]!.body;
  const budget = (budgetBody.thinking as { budget_tokens: number }).budget_tokens;
  assert.ok((budgetBody.max_tokens as number) > budget, "max_tokens 必须大于思考预算");
});

test("3. Anthropic 流内 error 帧（过载）在零产出时抛出可重试错误", async () => {
  handlers.set("/ant-err/messages", (_b, res) =>
    sse(res, [{ event: "error", data: { type: "error", error: { type: "overloaded_error", message: "Overloaded" } } }]),
  );
  const c = conn("anthropic", "ant-err", "claude-opus-4-6");
  await assert.rejects(collect(anthropicAdapter.stream(baseOpts(c, "claude-opus-4-6"))), (err: unknown) => {
    assert.ok(err instanceof ProviderStreamError);
    assert.equal(err.retryable, true);
    assert.match(err.message, /overloaded/iu);
    return true;
  });
});

test("4. OpenAI 兼容：缺 index 的并行工具调用按 id 分槽，流内 error 帧会抛错", async () => {
  handlers.set("/oa/chat/completions", (_b, res) =>
    sse(res, [
      { data: { choices: [{ delta: { tool_calls: [{ id: "c1", function: { name: "read_file", arguments: "{\"path\":" } }] } }] } },
      { data: { choices: [{ delta: { tool_calls: [{ id: "c1", function: { arguments: "\"a.ts\"}" } }] } }] } },
      { data: { choices: [{ delta: { tool_calls: [{ id: "c2", function: { name: "read_file", arguments: "{\"path\":\"b.ts\"}" } }] } }] } },
      { data: { choices: [{ finish_reason: "tool_calls", delta: {} }] } },
      { data: "[DONE]" },
    ]),
  );
  const c = conn("openai-chat", "oa", "gpt-x");
  const events = await collect(openAICompatibleAdapter.stream(baseOpts(c, "gpt-x", { reasoningEffort: "off" })));
  const calls = events.filter((e) => e.type === "tool-call");
  assert.equal(calls.length, 2);
  assert.deepEqual(
    calls.map((e) => (e.type === "tool-call" ? JSON.parse(e.argsJson).path : "")),
    ["a.ts", "b.ts"],
  );
  assert.equal(events.filter((e) => e.type === "tool-call-start").length, 2);

  handlers.set("/oa-err/chat/completions", (_b, res) =>
    sse(res, [{ data: { error: { message: "Rate limit reached", type: "rate_limit_error", code: 429 } } }]),
  );
  const c2 = conn("openai-chat", "oa-err", "gpt-x");
  await assert.rejects(collect(openAICompatibleAdapter.stream(baseOpts(c2, "gpt-x", { reasoningEffort: "off" }))), (err: unknown) => {
    assert.ok(err instanceof ProviderStreamError && err.retryable);
    return true;
  });

  handlers.set("/oa-cut/chat/completions", (_b, res) => {
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.end();
  });
  const c3 = conn("openai-chat", "oa-cut", "gpt-x");
  await assert.rejects(
    collect(openAICompatibleAdapter.stream(baseOpts(c3, "gpt-x", { reasoningEffort: "off" }))),
    (err: unknown) => err instanceof ProviderStreamError && err.retryable,
    "零产出即断开应判为可重试断流",
  );
});

test("5. Gemini 捕获 thoughtSignature、工具调用 id 跨步唯一并在回放时带回签名", async () => {
  handlers.set("/gem/models/gemini-3-pro:streamGenerateContent", (_b, res) =>
    sse(res, [
      { data: { candidates: [{ content: { parts: [{ text: "想一想", thought: true }] } }] } },
      { data: { candidates: [{ content: { parts: [{ functionCall: { name: "read_file", args: { path: "a.ts" } }, thoughtSignature: "GSIG" }] }, finishReason: "STOP" }] } },
      { data: { usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 2 } } },
    ]),
  );
  const c = conn("gemini", "gem", "gemini-3-pro");
  const first = await collect(geminiAdapter.stream(baseOpts(c, "gemini-3-pro")));
  const second = await collect(geminiAdapter.stream(baseOpts(c, "gemini-3-pro")));
  const id1 = first.find((e) => e.type === "tool-call");
  const id2 = second.find((e) => e.type === "tool-call");
  assert.ok(id1?.type === "tool-call" && id2?.type === "tool-call");
  assert.notEqual(id1.id, id2.id, "跨步工具调用 id 不得重复");
  const replay = first.find((e) => e.type === "replay-state");
  assert.ok(replay?.type === "replay-state");
  assert.equal(replay.state.signatures?.[id1.id], "GSIG");

  const assistant: ChatMessage = {
    ...userMsg(""),
    id: "a-g",
    role: "assistant",
    agentSteps: [{ stepIndex: 0, replay: replay.state, toolCalls: [{ id: id1.id, name: "read_file", argsJson: "{\"path\":\"a.ts\"}", output: "x" }] }],
  };
  await collect(geminiAdapter.stream(baseOpts(c, "gemini-3-pro", { messages: [userMsg("修复 bug"), assistant] })));
  const sent = received.filter((r) => r.path.startsWith("/gem/")).at(-1)!.body as { contents: Array<{ role: string; parts: Array<Record<string, unknown>> }> };
  const modelTurn = sent.contents.find((cc) => cc.role === "model")!;
  assert.equal(modelTurn.parts[0]!.thoughtSignature, "GSIG");
});

test("6. 瞬时错误分类：过载/限流/断流可重试，鉴权与参数错误不可重试", () => {
  assert.equal(isRetryableStreamError(new Error("overloaded_error: Overloaded")), true);
  assert.equal(isRetryableStreamError(new TypeError("terminated")), true);
  assert.equal(isRetryableStreamError(new Error("HTTP 529")), true);
  assert.equal(isRetryableStreamError(new Error("invalid x-api-key")), false);
  assert.equal(isRetryableStreamError(new DOMException("Aborted", "AbortError")), false);
  assert.equal(isRetryableStreamError(new ProviderStreamError("whatever", false)), false);
  assert.equal(describeInlineStreamError({ choices: [] }), null);
  assert.equal(describeInlineStreamError({ type: "error", error: { type: "invalid_request_error", message: "bad" } })?.retryable, false);
});

test("7. 端到端：Claude 过载零产出自动重试 + 工具循环中 thinking 签名回放 + tool.preparing 即时播报", async () => {
  const { rmSync } = await import("node:fs");
  const { join } = await import("node:path");
  const { createMemorySecretStore } = await import("../src/backend/keychain");
  const { dispatchRpc } = await import("../src/backend/rpc-router");
  const { startVatraBackend } = await import("../src/backend/server");
  const dataDir = join(process.cwd(), "开发维护", "运行残留", `test-stage20-${Date.now()}`);
  const secrets = createMemorySecretStore();
  const backend = await startVatraBackend({ dataDir, secrets });
  const ctx = { db: backend.db, secrets, runs: backend.runs };
  let overloadedSent = false;
  const bodies: Array<Record<string, unknown>> = [];
  handlers.set("/e2e/messages", (body, res) => {
    bodies.push(body);
    const msgs = (body.messages ?? []) as Array<{ role: string; content: Array<{ type: string; signature?: string }> }>;
    const hasToolUse = msgs.some((m) => m.role === "assistant" && m.content.some((b) => b.type === "tool_use"));
    if (!overloadedSent) {
      overloadedSent = true;
      sse(res, [{ event: "error", data: { type: "error", error: { type: "overloaded_error", message: "Overloaded" } } }]);
      return;
    }
    if (!hasToolUse) {
      sse(res, [
        { event: "message_start", data: { type: "message_start", message: { usage: { input_tokens: 20 } } } },
        { event: "content_block_start", data: { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "" } } },
        { event: "content_block_delta", data: { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "列一下目录" } } },
        { event: "content_block_delta", data: { type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: "SIG-e2e" } } },
        { event: "content_block_start", data: { type: "content_block_start", index: 1, content_block: { type: "text", text: "" } } },
        { event: "content_block_delta", data: { type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "我先看一下目录。" } } },
        { event: "content_block_start", data: { type: "content_block_start", index: 2, content_block: { type: "tool_use", id: "toolu_e2e", name: "list_files", input: {} } } },
        { event: "content_block_delta", data: { type: "content_block_delta", index: 2, delta: { type: "input_json_delta", partial_json: "{\"path\":\".\"}" } } },
        { event: "message_delta", data: { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 9 } } },
        { event: "message_stop", data: { type: "message_stop" } },
      ]);
      return;
    }
    sse(res, [
      { event: "content_block_delta", data: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "目录已检查完成。" } } },
      { event: "message_delta", data: { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 4 } } },
      { event: "message_stop", data: { type: "message_stop" } },
    ]);
  });
  try {
    const saved = await dispatchRpc(ctx, "connections.save", {
      name: "E2E Claude",
      presetId: "claude",
      protocol: "anthropic",
      baseUrl: `http://127.0.0.1:${port}/e2e`,
      models: [{ id: "claude-opus-4-6", label: "Claude Opus", supportedEfforts: ["off", "low", "medium", "high", "max"] }],
      defaultModelId: "claude-opus-4-6",
      requiresApiKey: true,
      apiKey: "sk-ant-e2e",
    });
    const created = await dispatchRpc(ctx, "sessions.create", {
      connectionId: saved.connection.id,
      modelId: "claude-opus-4-6",
      reasoningEffort: "high",
    });
    const sid = created.summary.id;
    const events: Array<{ type: string } & Record<string, unknown>> = [];
    await new Promise<void>((resolve, reject) => {
      const unsub = backend.runs.subscribe(sid, (ev) => {
        events.push(ev as never);
        if (ev.type === "run.completed" || ev.type === "run.stopped" || ev.type === "run.error") {
          unsub();
          resolve();
        }
      });
      dispatchRpc(ctx, "chat.send", { sessionId: sid, content: "看看当前目录有什么" }).catch(reject);
    });
    const terminal = events.at(-1)!;
    assert.equal(terminal.type, "run.completed", `应正常完成：${String(terminal.errorText ?? "")}`);
    assert.ok(events.some((e) => e.type === "tool.preparing" && e.toolName === "list_files"), "工具参数生成期间应即时播报");
    const followUp = bodies.find((b) =>
      ((b.messages ?? []) as Array<{ role: string; content: Array<{ type: string }> }>).some(
        (m) => m.role === "assistant" && m.content.some((x) => x.type === "tool_use"),
      ),
    );
    assert.ok(followUp, "应发出携带工具结果的后续请求");
    const asst = ((followUp!.messages as Array<{ role: string; content: Array<{ type: string; signature?: string }> }>).find(
      (m) => m.role === "assistant" && m.content.some((x) => x.type === "tool_use"),
    ))!;
    assert.equal(asst.content[0]!.type, "thinking");
    assert.equal(asst.content[0]!.signature, "SIG-e2e", "后续请求必须原样回放同一步的思考签名");
    const finalMsg = (terminal as unknown as { message: ChatMessage }).message;
    assert.match(finalMsg.content, /目录已检查完成/u);
    assert.equal(finalMsg.status, "completed");
  } finally {
    await backend.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});
