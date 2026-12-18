import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import http from "node:http";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { VENDOR_PRESETS } from "../src/shared/model-presets";
import type { ChatStreamEvent } from "../src/shared/protocol";
import { createMemorySecretStore } from "../src/backend/keychain";
import { openAICompatibleAdapter } from "../src/backend/providers/openai-compatible";
import { executeSessionMcpToolCall } from "../src/backend/session-mcp";
import { MAX_CROSS_SESSION_DEPTH } from "../src/backend/session-mcp-defs";
import { startVatraBackend, type StartedBackendServer } from "../src/backend/server";
import { formatVoiceElapsed, resolvePrimaryActionMode } from "../src/renderer/lib/voice-action";
import { scratchPath } from "./helpers/scratch-dir";

const tmpRoot = scratchPath("test-session-mcp-voice");
mkdirSync(tmpRoot, { recursive: true });

interface RecordedChatReq {
  model: string;
  reasoning_effort?: string;
  userText: string;
  hasTools: boolean;
}

const recordedReqs: RecordedChatReq[] = [];
let forceDeepSeek400Once = false;
let mockServer: http.Server;
let mockPort = 0;

function writeSseChunk(res: http.ServerResponse, payload: unknown): void {
  res.write(`data: ${JSON.stringify(payload)}\n\n`);
}

function sendStdioRpc(
  child: ReturnType<typeof spawn>,
  messages: Array<Record<string, unknown>>,
): Promise<Array<Record<string, unknown>>> {
  return new Promise((resolve, reject) => {
    const out: Array<Record<string, unknown>> = [];
    const timer = setTimeout(() => reject(new Error("stdio MCP 响应超时")), 15000);
    let buf = "";
    child.stdout?.on("data", (chunk: Buffer) => {
      buf += chunk.toString("utf8");
      const lines = buf.split("\n");
      buf = lines.pop() ?? "";
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          out.push(JSON.parse(trimmed) as Record<string, unknown>);
        } catch {
          // ignore
        }
      }
      if (out.length >= messages.filter((m) => "id" in m).length) {
        clearTimeout(timer);
        resolve(out);
      }
    });
    child.once("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    for (const msg of messages) {
      child.stdin?.write(`${JSON.stringify(msg)}\n`);
    }
    child.stdin?.end();
  });
}

before(async () => {
  mockServer = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const bodyRaw = Buffer.concat(chunks).toString("utf8");
      const parsed = JSON.parse(bodyRaw || "{}") as {
        model?: string;
        reasoning_effort?: string;
        thinking?: unknown;
        messages?: Array<{ role: string; content: unknown; tool_call_id?: string }>;
        tools?: unknown[];
      };

      const msgs = parsed.messages ?? [];
      let lastUserIdx = -1;
      for (let i = msgs.length - 1; i >= 0; i -= 1) {
        if (msgs[i]?.role === "user") {
          lastUserIdx = i;
          break;
        }
      }
      const lastUser = lastUserIdx >= 0 ? msgs[lastUserIdx] : undefined;
      const userText =
        typeof lastUser?.content === "string"
          ? lastUser.content
          : JSON.stringify(lastUser?.content ?? "");
      const hasToolResult = lastUserIdx >= 0 && msgs.slice(lastUserIdx + 1).some((m) => m.role === "tool");

      recordedReqs.push({
        model: String(parsed.model ?? ""),
        reasoning_effort: parsed.reasoning_effort,
        userText,
        hasTools: Array.isArray(parsed.tools) && parsed.tools.length > 0,
      });

      if (forceDeepSeek400Once) {
        forceDeepSeek400Once = false;
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            error: {
              message: "Unknown field thinking / model deepseek-flash not found",
            },
          }),
        );
        return;
      }

      res.writeHead(200, {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache",
      });

      if (userText.includes("[TRIGGER_SELF_CONFIG]") && !hasToolResult) {
        writeSseChunk(res, {
          choices: [
            {
              delta: {
                tool_calls: [
                  {
                    index: 0,
                    id: "call_self_cfg",
                    type: "function",
                    function: {
                      name: "configure_session",
                      arguments: JSON.stringify({
                        sessionId: "self",
                        modelId: "deepseek-v4-pro",
                        reasoningEffort: "max",
                      }),
                    },
                  },
                ],
              },
              finish_reason: null,
            },
          ],
        });
        writeSseChunk(res, { choices: [{ delta: {}, finish_reason: "tool_calls" }] });
        res.write("data: [DONE]\n\n");
        res.end();
        return;
      }

      if (userText.includes("[TRIGGER_CROSS_MSG:") && !hasToolResult) {
        const m = /\[TRIGGER_CROSS_MSG:([^\]]+)\]/u.exec(userText);
        const targetSid = m?.[1] ?? "";
        writeSseChunk(res, {
          choices: [
            {
              delta: {
                tool_calls: [
                  {
                    index: 0,
                    id: "call_cross_send",
                    type: "function",
                    function: {
                      name: "send_session_message",
                      arguments: JSON.stringify({
                        sessionId: targetSid,
                        message: "请回答跨会话暗号 PING-OK",
                        modelId: "deepseek-v4-pro",
                        reasoningEffort: "high",
                        wait: true,
                      }),
                    },
                  },
                ],
              },
              finish_reason: null,
            },
          ],
        });
        writeSseChunk(res, { choices: [{ delta: {}, finish_reason: "tool_calls" }] });
        res.write("data: [DONE]\n\n");
        res.end();
        return;
      }

      const replyContent = userText.includes("PING-OK")
        ? `PONG-FROM-WORKER (model=${parsed.model}, effort=${parsed.reasoning_effort})`
        : `MOCK-FINAL (model=${parsed.model}, effort=${parsed.reasoning_effort})`;

      writeSseChunk(res, {
        choices: [{ delta: { reasoning_content: "checking... " }, finish_reason: null }],
      });
      writeSseChunk(res, {
        choices: [{ delta: { content: replyContent }, finish_reason: null }],
      });
      writeSseChunk(res, {
        choices: [{ delta: {}, finish_reason: "stop" }],
        usage: { prompt_tokens: 40, completion_tokens: 18 },
      });
      res.write("data: [DONE]\n\n");
      res.end();
    });
  });

  await new Promise<void>((resolve) => {
    mockServer.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = mockServer.address();
  assert.ok(addr && typeof addr !== "string");
  mockPort = addr.port;
});

after(() => {
  mockServer.close();
  rmSync(tmpRoot, { recursive: true, force: true });
});

test("1. Codex 式跨会话 MCP：self 实时切换模型/思考深度、新建/分叉/跨会话通信与环路防护", async () => {
  const dataDir = join(tmpRoot, "backend-1");
  const secrets = createMemorySecretStore();
  await secrets.set("conn-deepseek", "sk-test-mock-key");

  let backend: StartedBackendServer | undefined;
  backend = await startVatraBackend({ dataDir, secrets });
  const emitted: ChatStreamEvent[] = [];
  const unsub = backend.runs.subscribe("*", (ev) => emitted.push(ev));

  try {
    // 指向本地 mock OpenAI 服务器（保留 deepseek-flash + deepseek-v4-pro）
    const deepConn = backend.db.getConnection("conn-deepseek")!;
    backend.db.upsertConnection(
      {
        ...deepConn,
        enabled: true,
        baseUrl: `http://127.0.0.1:${mockPort}/v1`,
      },
      deepConn.id,
      deepConn.isLocal,
      true,
    );

    // builtin-vatra-app 默认种子并启用
    const appMcp = backend.db.getMcpServer("builtin-vatra-app");
    assert.equal(appMcp?.builtinId, "vatra-app-tools");
    assert.equal(appMcp?.enabled, true);

    const sessA = backend.db.createSession({
      id: `sess_${randomUUID()}`,
      title: "主协调会话",
      connectionId: "conn-deepseek",
      modelId: "deepseek-flash",
      reasoningEffort: "low",
    });

    // (a) 验证 self override：第一请求用 deepseek-flash/low，调用 configure_session('self') 后第二请求切为 deepseek-v4-pro/max
    recordedReqs.length = 0;
    const selfRun = await backend.runs.startRun(sessA.id, "[TRIGGER_SELF_CONFIG] 请自调模型后再回复");
    await backend.runs.waitForSessionIdle(sessA.id, 15000);
    assert.equal(selfRun.sessionId, sessA.id);
    assert.equal(recordedReqs.length, 2);
    assert.equal(recordedReqs[0]?.model, "deepseek-flash");
    assert.equal(recordedReqs[1]?.model, "deepseek-v4-pro");
    assert.equal(recordedReqs[1]?.reasoning_effort, "max");

    const updatedA = backend.db.getSessionSummary(sessA.id, backend.runs.runningSessionIds());
    assert.equal(updatedA?.modelId, "deepseek-v4-pro");
    assert.equal(updatedA?.reasoningEffort, "max");
    assert.ok(
      emitted.some((e) => e.type === "session.upserted" && e.sessionId === sessA.id && e.session.modelId === "deepseek-v4-pro"),
      "configure_session 后应推送 session.upserted 事件同步前端选择器",
    );

    // (b) create_session 从 sessA 分叉上下文并执行 initialMessage
    const createdRes = await executeSessionMcpToolCall(backend.runs.sessionMcpHost, {
      callerSessionId: sessA.id,
      crossSessionDepth: 0,
      toolName: "create_session",
      args: {
        title: "并行工位",
        forkFromSessionId: sessA.id,
        handoffSummary: "承接主会话核验任务",
        connectionId: "conn-deepseek",
        modelId: "deepseek-flash",
        reasoningEffort: "low",
        initialMessage: "收到交接，准备就绪",
        wait: true,
      },
    });
    assert.equal(createdRes.isError, undefined, createdRes.output);
    const workerId = createdRes.targetSessionId!;
    assert.ok(workerId.startsWith("sess_"));
    const createdPayload = JSON.parse(createdRes.output) as { reply?: string; sessionId: string };
    assert.ok(createdPayload.reply?.includes("MOCK-FINAL"));

    // (c) send_session_message：sessA 在推理中向 workerId 发送消息并切到 deepseek-v4-pro/high
    recordedReqs.length = 0;
    await backend.runs.startRun(sessA.id, `[TRIGGER_CROSS_MSG:${workerId}] 请调度子会话`);
    await backend.runs.waitForSessionIdle(sessA.id, 15000);
    const workerReq = recordedReqs.find((r) => r.userText.includes("PING-OK"));
    assert.equal(workerReq?.model, "deepseek-v4-pro");
    assert.equal(workerReq?.reasoning_effort, "high");

    const aDetail = backend.db.getSessionDetail(sessA.id, backend.runs.runningSessionIds());
    const lastA = aDetail?.messages.at(-1);
    const crossTool = lastA?.toolCalls.find((t) => t.name === "send_session_message");
    assert.equal(crossTool?.target, workerId);
    assert.ok(crossTool?.output?.includes("PONG-FROM-WORKER"));

    // (d) 安全边界：禁止给 self 发送 send_session_message 与超过 MAX_CROSS_SESSION_DEPTH 递归
    const selfCallErr = await executeSessionMcpToolCall(backend.runs.sessionMcpHost, {
      callerSessionId: sessA.id,
      toolName: "send_session_message",
      args: { sessionId: sessA.id, message: "loop" },
    });
    assert.equal(selfCallErr.isError, true);

    const depthErr = await executeSessionMcpToolCall(backend.runs.sessionMcpHost, {
      callerSessionId: sessA.id,
      crossSessionDepth: MAX_CROSS_SESSION_DEPTH,
      toolName: "send_session_message",
      args: { sessionId: workerId, message: "too deep" },
    });
    assert.equal(depthErr.isError, true);
  } finally {
    unsub();
    await backend.close();
  }
});

test("2. POST /api/mcp、runtime-endpoint.json 与独立 stdio MCP（在线代理 + 离线 SQLite 回退）", async () => {
  const dataDir = join(tmpRoot, "backend-mcp-stdio");
  const secrets = createMemorySecretStore();
  await secrets.set("conn-deepseek", "sk-test-mcp-stdio");
  const backend = await startVatraBackend({ dataDir, secrets });
  const endpointFile = join(dataDir, "runtime-endpoint.json");
  const stdioEntry = join(process.cwd(), "dist", "backend", "vatra-mcp-stdio.js");
  assert.ok(existsSync(stdioEntry), `缺少已编译的 stdio MCP 入口：${stdioEntry}`);

  try {
    assert.ok(existsSync(endpointFile), "后端启动后应生成 runtime-endpoint.json");
    const ep = JSON.parse(readFileSync(endpointFile, "utf8")) as {
      port: number;
      token: string;
      mcpUrl: string;
    };
    assert.equal(ep.port, backend.port);

    // HTTP /api/mcp tools/list & create_thread (Codex alias)
    const listResp = await fetch(ep.mcpUrl, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${ep.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    assert.equal(listResp.status, 200);
    const listJson = (await listResp.json()) as { result: { tools: Array<{ name: string }> } };
    const names = listJson.result.tools.map((t) => t.name);
    assert.ok(names.includes("list_sessions"));
    assert.ok(names.includes("configure_session"));
    assert.ok(names.includes("send_session_message"));

    const aliasResp = await fetch(ep.mcpUrl, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${ep.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "create_thread", arguments: { title: "MCP外部创建的会话" } },
      }),
    });
    assert.equal(aliasResp.status, 200);

    // Stdio live proxy mode
    const childLive = spawn(process.execPath, [stdioEntry], {
      env: { ...process.env, VATRA_DATA_DIR: dataDir },
      stdio: ["pipe", "pipe", "pipe"],
    });
    const liveReplies = await sendStdioRpc(childLive, [
      { jsonrpc: "2.0", id: 10, method: "initialize" },
      { jsonrpc: "2.0", id: 11, method: "tools/call", params: { name: "list_sessions", arguments: {} } },
    ]);
    assert.equal(liveReplies.length, 2);
    const sessionsText = String(
      ((liveReplies[1]?.result as { content?: Array<{ text?: string }> })?.content?.[0]?.text) ?? "",
    );
    assert.ok(sessionsText.includes("MCP外部创建的会话"));
  } finally {
    await backend.close();
  }

  assert.equal(existsSync(endpointFile), false, "后端关闭后应清理 runtime-endpoint.json");

  // Offline stdio fallback mode (backend is closed, direct SQLite still works for metadata/config)
  const childOffline = spawn(process.execPath, [stdioEntry], {
    env: { ...process.env, VATRA_DATA_DIR: dataDir },
    stdio: ["pipe", "pipe", "pipe"],
  });
  const offReplies = await sendStdioRpc(childOffline, [
    { jsonrpc: "2.0", id: 20, method: "tools/call", params: { name: "list_sessions", arguments: {} } },
    {
      jsonrpc: "2.0",
      id: 21,
      method: "tools/call",
      params: { name: "send_session_message", arguments: { sessionId: "sess_x", message: "hi" } },
    },
  ]);
  assert.equal(offReplies.length, 2);
  const offListText = String(
    ((offReplies[0]?.result as { content?: Array<{ text?: string }> })?.content?.[0]?.text) ?? "",
  );
  assert.ok(offListText.includes("MCP外部创建的会话"));
  assert.equal((offReplies[1]?.result as { isError?: boolean })?.isError, true);
});

test("3. DeepSeek HTTP 400 自动降级重试、火山方舟 Ark 预设与语音-发送融合按钮状态机", async () => {
  const volc = VENDOR_PRESETS["volcengine-ark"];
  assert.ok(volc, "应包含 volcengine-ark 预设（支持 console UUID 密钥与 ark.cn-beijing.volces.com）");
  assert.ok(volc.defaultBaseUrl.includes("volces.com"));

  recordedReqs.length = 0;
  forceDeepSeek400Once = true;

  const dsPreset = VENDOR_PRESETS.deepseek;
  assert.equal(
    dsPreset.defaultModels.some((m) => m.id === "deepseek-chat" || m.id === "deepseek-reasoner"),
    false,
    "DeepSeek Agent 预设不应包含 deepseek-chat / deepseek-reasoner 对话兼容模型",
  );
  const deepConn = {
    id: "conn-ds-fallback",
    name: "DeepSeek Test",
    presetId: "deepseek" as const,
    protocol: dsPreset.protocol,
    baseUrl: `http://127.0.0.1:${mockPort}/v1`,
    requiresApiKey: true,
    hasApiKey: true,
    enabled: true,
    isLocal: false,
    defaultModelId: "deepseek-flash",
    models: dsPreset.defaultModels,
    createdAt: 1,
    updatedAt: 1,
  };

  let textOut = "";
  for await (const ev of openAICompatibleAdapter.stream({
    connection: deepConn,
    apiKey: "sk-test-fallback",
    modelId: "deepseek-flash",
    reasoningEffort: "high",
    messages: [
      {
        id: "m1",
        sessionId: "s1",
        parentId: null,
        role: "user",
        content: "你好",
        thinkingSegments: [],
        toolCalls: [],
        status: "completed",
        createdAt: 1,
        updatedAt: 1,
      },
    ],
    signal: new AbortController().signal,
  })) {
    if (ev.type === "text-delta") textOut += ev.text;
  }
  assert.equal(recordedReqs.length, 2, "遇到 HTTP 400 应自动退回并重发 1 次");
  assert.equal(
    recordedReqs[1]?.model,
    "deepseek-flash",
    "HTTP 400 重试只能移除不兼容思考字段，绝不能退回 deepseek-chat / deepseek-reasoner",
  );
  assert.ok(textOut.includes("MOCK-FINAL"));

  // Voice-in-send composer primary button state transitions
  assert.equal(
    resolvePrimaryActionMode({
      isRunning: false,
      hasText: false,
      hasAttachments: false,
      voiceRecording: false,
      voiceBusy: false,
      voiceSupported: true,
    }),
    "voice_idle",
  );
  assert.equal(
    resolvePrimaryActionMode({
      isRunning: false,
      hasText: true,
      hasAttachments: false,
      voiceRecording: false,
      voiceBusy: false,
      voiceSupported: true,
    }),
    "send",
  );
  assert.equal(
    resolvePrimaryActionMode({
      isRunning: false,
      hasText: false,
      hasAttachments: false,
      voiceRecording: true,
      voiceBusy: false,
      voiceSupported: true,
    }),
    "voice_recording",
  );
  assert.equal(
    resolvePrimaryActionMode({
      isRunning: true,
      hasText: false,
      hasAttachments: false,
      voiceRecording: true,
      voiceBusy: false,
      voiceSupported: true,
    }),
    "voice_recording",
  );
  assert.equal(
    resolvePrimaryActionMode({
      isRunning: true,
      hasText: true,
      hasAttachments: false,
      voiceRecording: false,
      voiceBusy: false,
      voiceSupported: true,
    }),
    "running",
  );
  assert.equal(
    resolvePrimaryActionMode({
      isRunning: false,
      hasText: false,
      hasAttachments: false,
      voiceRecording: false,
      voiceBusy: true,
      voiceSupported: true,
    }),
    "voice_busy",
  );
  assert.equal(formatVoiceElapsed(65), "1:05");
});
