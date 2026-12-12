import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import http from "node:http";
import { join } from "node:path";
import { after, before, test } from "node:test";
import type { ChatStreamEvent } from "../src/shared/protocol";
import { createMemorySecretStore } from "../src/backend/keychain";
import { dispatchRpc } from "../src/backend/rpc-router";
import { startVatraBackend, type StartedBackendServer } from "../src/backend/server";

const tmpDir = join(process.cwd(), "开发维护", "运行残留", `test-unit-${Date.now()}`);
const secrets = createMemorySecretStore();
let mockServer: http.Server;
let mockPort = 0;
let backend: StartedBackendServer;

before(async () => {
  mockServer = http.createServer(async (req, res) => {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const bodyStr = Buffer.concat(chunks).toString("utf8");

    // 测试连通性路由
    if (req.method === "GET" && url.pathname === "/openai/v1/models") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ data: [{ id: "mock-openai-model" }] }));
      return;
    }
    if (req.method === "GET" && url.pathname === "/anthropic/v1/models") {
      assert.equal(req.headers["x-api-key"], "sk-ant-test");
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ data: [{ id: "claude-sonnet-4-6" }] }));
      return;
    }
    if (req.method === "GET" && url.pathname === "/gemini/v1beta/models") {
      assert.equal(req.headers["x-goog-api-key"], "AIza-gem-test");
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ models: [{ name: "models/gemini-2.5-pro" }] }));
      return;
    }

    // OpenAI Chat 流式模拟（含慢速测试停止开关）
    if (req.method === "POST" && url.pathname === "/openai/v1/chat/completions") {
      const parsed = JSON.parse(bodyStr) as { model?: string; messages?: Array<{ role: string; content: string }> };
      const lastUser = parsed.messages?.at(-1)?.content ?? "";
      res.writeHead(200, { "Content-Type": "text/event-stream" });

      if (lastUser.includes("__SLOW__")) {
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: "第一段慢速推理" } }] })}\n\n`);
        await new Promise((r) => setTimeout(r, 80));
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "部分正文" } }] })}\n\n`);
        await new Promise((r) => setTimeout(r, 5000));
        res.end("data: [DONE]\n\n");
        return;
      }

      res.write(`data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: "先求导验证" } }] })}\n\n`);
      await new Promise((r) => setTimeout(r, 60));
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: "极值点" } }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "由题意得 $f'(x)=\\frac{1}{x}-a$。" } }] })}\n\n`);
      res.write(
        `data: ${JSON.stringify({
          usage: { prompt_tokens: 120, completion_tokens: 24, prompt_cache_hit_tokens: 90 },
          timings: { cache_n: 90, prompt_n: 30, prompt_ms: 42, predicted_n: 24, predicted_ms: 400 },
        })}\n\n`,
      );
      res.write("data: [DONE]\n\n");
      res.end();
      return;
    }

    // Anthropic Messages 流式模拟
    if (req.method === "POST" && url.pathname === "/anthropic/v1/messages") {
      assert.equal(req.headers["x-api-key"], "sk-ant-test");
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write(
        `event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { usage: { input_tokens: 50, cache_read_input_tokens: 30 } } })}\n\n`,
      );
      res.write(
        `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", delta: { type: "thinking_delta", thinking: "Claude 思考中" } })}\n\n`,
      );
      await new Promise((r) => setTimeout(r, 40));
      res.write(
        `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", delta: { type: "text_delta", text: "Claude 回复：$$x_1+x_2>\\frac{2}{a}$$" } })}\n\n`,
      );
      res.write(
        `event: message_delta\ndata: ${JSON.stringify({ type: "message_delta", usage: { output_tokens: 18 } })}\n\n`,
      );
      res.end();
      return;
    }

    // Gemini 原生流式模拟
    if (req.method === "POST" && url.pathname.startsWith("/gemini/v1beta/models/")) {
      assert.equal(req.headers["x-goog-api-key"], "AIza-gem-test");
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write(
        `data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text: "Gemini 思考", thought: true }] } }] })}\n\n`,
      );
      await new Promise((r) => setTimeout(r, 40));
      res.write(
        `data: ${JSON.stringify({
          candidates: [{ content: { parts: [{ text: "Gemini 回复成立。" }] } }],
          usageMetadata: { promptTokenCount: 80, candidatesTokenCount: 12, thoughtsTokenCount: 10, cachedContentTokenCount: 40 },
        })}\n\n`,
      );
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
    dataDir: tmpDir,
    secrets,
  });
});

after(async () => {
  await backend.close();
  await new Promise<void>((resolve) => mockServer.close(() => resolve()));
  rmSync(tmpDir, { recursive: true, force: true });
});

async function waitForTerminalEvent(sessionId: string, action: () => Promise<void>): Promise<ChatStreamEvent[]> {
  const events: ChatStreamEvent[] = [];
  return new Promise<ChatStreamEvent[]>((resolve, reject) => {
    const unsub = backend.runs.subscribe(sessionId, (ev) => {
      events.push(ev);
      if (ev.type === "run.completed" || ev.type === "run.stopped" || ev.type === "run.error") {
        unsub();
        resolve(events);
      }
    });
    action().catch((err) => {
      unsub();
      reject(err);
    });
  });
}

test("三大协议、钥匙串隔离、思考分段计时、中断停止与持久化", async () => {
  const boot = await dispatchRpc({ db: backend.db, secrets, runs: backend.runs }, "bootstrap.load", {});
  const dsConn = boot.connections.find((c) => c.presetId === "deepseek");
  const localConn = boot.connections.find((c) => c.presetId === "local-qwen4");
  assert.ok(dsConn && dsConn.enabled === true, "应预置并默认启用 DeepSeek 预设");
  assert.ok(localConn && localConn.enabled === false, "本机 Qwen4 预设首次启动应默认未激活");

  // 1. 保存并测试三大协议连接，确认明文密钥绝不出现在配置返回中
  const openaiSaved = await dispatchRpc({ db: backend.db, secrets, runs: backend.runs }, "connections.save", {
    name: "测试 OpenAI/DeepSeek",
    presetId: "deepseek",
    protocol: "openai-chat",
    baseUrl: `http://127.0.0.1:${mockPort}/openai/v1`,
    models: [{ id: "deepseek-flash", label: "DeepSeek V4.1 Flash", supportedEfforts: ["off", "low", "high", "max"] }],
    defaultModelId: "deepseek-flash",
    requiresApiKey: true,
    apiKey: "sk-openai-test",
  });
  assert.equal(openaiSaved.connection.hasApiKey, true);
  assert.equal(JSON.stringify(openaiSaved.connection).includes("sk-openai-test"), false);

  await assert.rejects(
    () =>
      dispatchRpc({ db: backend.db, secrets, runs: backend.runs }, "connections.save", {
        name: "非法 DeepSeek Chat",
        presetId: "deepseek",
        protocol: "openai-chat",
        baseUrl: `http://127.0.0.1:${mockPort}/openai/v1`,
        models: [{ id: "deepseek-chat", label: "DeepSeek Chat", supportedEfforts: ["off", "high"] }],
        defaultModelId: "deepseek-chat",
        requiresApiKey: true,
        apiKey: "sk-openai-test",
      }),
    /Agent 模式/u,
  );
  await assert.rejects(
    () =>
      dispatchRpc({ db: backend.db, secrets, runs: backend.runs }, "connections.save", {
        name: "非法 DeepSeek Reasoner",
        presetId: "deepseek",
        protocol: "openai-chat",
        baseUrl: "https://api.deepseek.com",
        models: [{ id: "deepseek-reasoner", label: "DeepSeek Reasoner", supportedEfforts: ["high"] }],
        defaultModelId: "deepseek-reasoner",
        requiresApiKey: true,
        apiKey: "sk-openai-test",
      }),
    /Agent 模式/u,
  );

  const claudeSaved = await dispatchRpc({ db: backend.db, secrets, runs: backend.runs }, "connections.save", {
    name: "测试 Claude",
    presetId: "claude",
    protocol: "anthropic",
    baseUrl: `http://127.0.0.1:${mockPort}/anthropic/v1`,
    models: [{ id: "claude-sonnet-4-6", label: "Claude Sonnet", supportedEfforts: ["off", "low", "medium", "high", "max"] }],
    defaultModelId: "claude-sonnet-4-6",
    requiresApiKey: true,
    apiKey: "sk-ant-test",
  });

  const geminiSaved = await dispatchRpc({ db: backend.db, secrets, runs: backend.runs }, "connections.save", {
    name: "测试 Gemini",
    presetId: "gemini",
    protocol: "gemini",
    baseUrl: `http://127.0.0.1:${mockPort}/gemini/v1beta`,
    models: [{ id: "gemini-2.5-pro", label: "Gemini Pro", supportedEfforts: ["off", "minimal", "low", "medium", "high"] }],
    defaultModelId: "gemini-2.5-pro",
    requiresApiKey: true,
    apiKey: "AIza-gem-test",
  });

  for (const conn of [openaiSaved.connection, claudeSaved.connection, geminiSaved.connection]) {
    const testRes = await dispatchRpc({ db: backend.db, secrets, runs: backend.runs }, "connections.test", { id: conn.id });
    assert.equal(testRes.ok, true, `${conn.name} 连接测试应通过: ${testRes.message}`);
  }

  // 2. 创建会话并用 OpenAI 协议流式问答（验证首句自动重命名 + 思考分段独立定格 + usage）
  const created = await dispatchRpc({ db: backend.db, secrets, runs: backend.runs }, "sessions.create", {
    connectionId: openaiSaved.connection.id,
    modelId: "deepseek-flash",
    reasoningEffort: "high",
  });
  const sid = created.summary.id;
  const openaiEvents = await waitForTerminalEvent(sid, async () => {
    await dispatchRpc({ db: backend.db, secrets, runs: backend.runs }, "chat.send", {
      sessionId: sid,
      content: "证明对数函数单调性并在区间内讨论零点",
    });
  });

  assert.ok(openaiEvents.some((e) => e.type === "session.renamed" && e.title.startsWith("证明对数函数单调性")));
  const segDone = openaiEvents.find((e) => e.type === "thinking.segment.completed");
  assert.ok(segDone && segDone.type === "thinking.segment.completed" && segDone.durationMs >= 50);
  const completed = openaiEvents.find((e) => e.type === "run.completed");
  assert.ok(completed && completed.type === "run.completed");
  assert.match(completed.message.content, /f'\(x\)/u);
  assert.equal(completed.message.usage?.cacheHitRate, 0.75);

  // 3. 同一会话切到 Claude 与 Gemini 协议验证全通
  await dispatchRpc({ db: backend.db, secrets, runs: backend.runs }, "sessions.updateModel", {
    sessionId: sid,
    connectionId: claudeSaved.connection.id,
    modelId: "claude-sonnet-4-6",
    reasoningEffort: "high",
  });
  const claudeEvents = await waitForTerminalEvent(sid, async () => {
    await dispatchRpc({ db: backend.db, secrets, runs: backend.runs }, "chat.send", {
      sessionId: sid,
      content: "继续用 Claude 核对极值点偏移",
    });
  });
  const claudeDone = claudeEvents.find((e) => e.type === "run.completed");
  assert.ok(claudeDone && claudeDone.type === "run.completed");
  assert.equal(claudeDone.message.thinkingSegments[0]?.text, "Claude 思考中");
  assert.match(claudeDone.message.content, /Claude 回复/u);

  await dispatchRpc({ db: backend.db, secrets, runs: backend.runs }, "sessions.updateModel", {
    sessionId: sid,
    connectionId: geminiSaved.connection.id,
    modelId: "gemini-2.5-pro",
    reasoningEffort: "medium",
  });
  const geminiEvents = await waitForTerminalEvent(sid, async () => {
    await dispatchRpc({ db: backend.db, secrets, runs: backend.runs }, "chat.send", {
      sessionId: sid,
      content: "再用 Gemini 复查结论",
    });
  });
  const geminiDone = geminiEvents.find((e) => e.type === "run.completed");
  assert.ok(geminiDone && geminiDone.type === "run.completed");
  assert.equal(geminiDone.message.thinkingSegments[0]?.text, "Gemini 思考");
  assert.equal(geminiDone.message.content, "Gemini 回复成立。");

  // 4. 验证流式中途停止（chat.stop）且运行中拒绝删除
  await dispatchRpc({ db: backend.db, secrets, runs: backend.runs }, "sessions.updateModel", {
    sessionId: sid,
    connectionId: openaiSaved.connection.id,
    modelId: "deepseek-flash",
    reasoningEffort: "high",
  });
  const stopEvents = await waitForTerminalEvent(sid, async () => {
    await dispatchRpc({ db: backend.db, secrets, runs: backend.runs }, "chat.send", {
      sessionId: sid,
      content: "__SLOW__ 请等待停止",
    });
    await assert.rejects(
      () => dispatchRpc({ db: backend.db, secrets, runs: backend.runs }, "sessions.delete", { sessionId: sid }),
      /仍在运行/u,
    );
    await new Promise((r) => setTimeout(r, 150));
    const stoppedRes = await dispatchRpc({ db: backend.db, secrets, runs: backend.runs }, "chat.stop", { sessionId: sid });
    assert.equal(stoppedRes.stopped, true);
  });
  const stoppedEv = stopEvents.find((e) => e.type === "run.stopped");
  assert.ok(stoppedEv && stoppedEv.type === "run.stopped");
  assert.equal(stoppedEv.message.status, "stopped");
  assert.match(stoppedEv.message.content, /部分正文/u);

  // 5. 验证外观设置持久化、会话手动重命名、连接删除清理密钥、删除会话
  const themeUpdated = await dispatchRpc({ db: backend.db, secrets, runs: backend.runs }, "settings.update", {
    themeMode: "dark",
    sidebarCollapsed: true,
  });
  assert.equal(themeUpdated.themeMode, "dark");
  assert.equal(themeUpdated.sidebarCollapsed, true);

  const renamed = await dispatchRpc({ db: backend.db, secrets, runs: backend.runs }, "sessions.rename", {
    sessionId: sid,
    title: "高三导数第12讲",
  });
  assert.equal(renamed.title, "高三导数第12讲");

  await dispatchRpc({ db: backend.db, secrets, runs: backend.runs }, "connections.delete", { id: geminiSaved.connection.id });
  assert.equal(await secrets.get(geminiSaved.connection.id), undefined);

  await dispatchRpc({ db: backend.db, secrets, runs: backend.runs }, "sessions.delete", { sessionId: sid });
  const afterReload = await dispatchRpc({ db: backend.db, secrets, runs: backend.runs }, "bootstrap.load", {});
  assert.equal(afterReload.sessions.some((s) => s.id === sid), false);
});
