import assert from "node:assert/strict";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { join } from "node:path";
import { test } from "node:test";
import { deflateSync } from "node:zlib";
import { VENDOR_PRESETS } from "../src/shared/model-presets";
import type { ChatStreamEvent, ConnectionConfig } from "../src/shared/protocol";
import { createMemorySecretStore } from "../src/backend/keychain";
import { resolveLocalPolicy } from "../src/backend/local-qwen-probe";
import { resolveModelSupportsVision } from "../src/backend/providers/types";
import { dispatchRpc } from "../src/backend/rpc-router";
import { startVatraBackend } from "../src/backend/server";

const liveEnabled = process.env.VATRA_LIVE_QWEN_TEST === "1";

function createSolidPngDataUrl(width: number, height: number, rgb: [number, number, number]): string {
  const crcTable = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    crcTable[n] = c >>> 0;
  }
  const crc32 = (buf: Buffer): number => {
    let c = 0xffffffff;
    for (const byte of buf) {
      c = crcTable[(c ^ byte) & 0xff] ^ (c >>> 8);
    }
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type: string, data: Buffer): Buffer => {
    const typeBuf = Buffer.from(type, "ascii");
    const lenBuf = Buffer.alloc(4);
    lenBuf.writeUInt32BE(data.length, 0);
    const crcBuf = Buffer.alloc(4);
    crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
    return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const raw = Buffer.alloc(height * (1 + width * 3));
  for (let y = 0; y < height; y++) {
    const rowStart = y * (1 + width * 3);
    raw[rowStart] = 0;
    for (let x = 0; x < width; x++) {
      const px = rowStart + 1 + x * 3;
      raw[px] = rgb[0];
      raw[px + 1] = rgb[1];
      raw[px + 2] = rgb[2];
    }
  }
  const png = Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(raw)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
  return `data:image/png;base64,${png.toString("base64")}`;
}

test("本地 Qwen4 离线适配：原生视觉识别、@文件前缀不可变性与未启动提示", async () => {
  const tmpDir = join(process.cwd(), "开发维护", "运行残留", `test-qwen4-offline-${Date.now()}`);
  const workDir = join(tmpDir, "work");
  mkdirSync(workDir, { recursive: true });
  const refFile = join(workDir, "spec.txt");
  writeFileSync(refFile, "ALPHA_IMMUTABLE_V1", "utf8");

  const presetConn: ConnectionConfig = {
    id: "conn-local-check",
    name: VENDOR_PRESETS["local-qwen4"].displayName,
    presetId: "local-qwen4",
    protocol: "openai-chat",
    baseUrl: VENDOR_PRESETS["local-qwen4"].defaultBaseUrl,
    models: VENDOR_PRESETS["local-qwen4"].defaultModels,
    defaultModelId: "qwen4-35b-a3b",
    requiresApiKey: false,
    hasApiKey: false,
    isLocal: true,
    enabled: true,
    createdAt: 1,
    updatedAt: 1,
  };
  assert.equal(resolveModelSupportsVision(presetConn, "qwen4-35b-a3b"), true);
  const policyBase = resolveLocalPolicy(presetConn);
  assert.ok(policyBase, "回环地址应解析出本地策略");
  assert.equal(
    resolveModelSupportsVision(presetConn, "qwen4-35b-a3b", { ...policyBase, visionEnabled: false }),
    false,
  );

  const recordedBodies: Array<Record<string, any>> = [];
  const mockServer = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const url = new URL(req.url || "/", "http://127.0.0.1");
    if (req.method === "GET" && (url.pathname.endsWith("/models") || url.pathname === "/health")) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ data: [{ id: "qwen4-35b-a3b" }] }));
      return;
    }
    if (req.method === "POST" && url.pathname.endsWith("/chat/completions")) {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, any>;
      recordedBodies.push(body);
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: "核验完成" } }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "已收到" } }] })}\n\n`);
      res.write(
        `data: ${JSON.stringify({
          usage: {
            prompt_tokens: recordedBodies.length === 1 ? 100 : 120,
            completion_tokens: 12,
            prompt_tokens_details: { cached_tokens: recordedBodies.length === 1 ? 0 : 100 },
          },
          timings: {
            prompt_ms: 15,
            predicted_n: 12,
            predicted_ms: 200,
            predicted_per_second: 84.67,
            cache_n: recordedBodies.length === 1 ? 0 : 100,
          },
        })}\n\n`,
      );
      res.write("data: [DONE]\n\n");
      res.end();
      return;
    }
    res.writeHead(404).end();
  });

  const closedServer = http.createServer();
  await new Promise<void>((resolve) => closedServer.listen(0, "127.0.0.1", () => resolve()));
  const closedAddr = closedServer.address();
  assert.ok(closedAddr && typeof closedAddr === "object");
  const closedPort = closedAddr.port;
  await new Promise<void>((resolve) => closedServer.close(() => resolve()));

  await new Promise<void>((resolve) => mockServer.listen(0, "127.0.0.1", () => resolve()));
  const mockAddr = mockServer.address();
  assert.ok(mockAddr && typeof mockAddr === "object");

  const secrets = createMemorySecretStore();
  const backend = await startVatraBackend({ dataDir: join(tmpDir, "data"), secrets });

  try {
    const savedMock = await dispatchRpc({ db: backend.db, secrets, runs: backend.runs }, "connections.save", {
      name: "本地模拟 Splash",
      presetId: "local-qwen4",
      protocol: "openai-chat",
      baseUrl: `http://127.0.0.1:${mockAddr.port}/v1`,
      models: VENDOR_PRESETS["local-qwen4"].defaultModels,
      defaultModelId: "qwen4-35b-a3b",
      requiresApiKey: false,
    });

    const sess = await dispatchRpc({ db: backend.db, secrets, runs: backend.runs }, "sessions.create", {
      connectionId: savedMock.connection.id,
      modelId: "qwen4-35b-a3b",
      reasoningEffort: "low",
      workspaceDir: workDir,
    });
    const sid = sess.summary.id;

    const sendAndWait = (targetSid: string, content: string) =>
      new Promise<ChatStreamEvent[]>((resolve, reject) => {
        const list: ChatStreamEvent[] = [];
        const unsub = backend.runs.subscribe(targetSid, (ev) => {
          list.push(ev);
          if (ev.type === "run.completed" || ev.type === "run.error" || ev.type === "run.stopped") {
            unsub();
            resolve(list);
          }
        });
        dispatchRpc({ db: backend.db, secrets, runs: backend.runs }, "chat.send", {
          sessionId: targetSid,
          content,
        }).catch((err) => {
          unsub();
          reject(err);
        });
      });

    const evs1 = await sendAndWait(sid, "请读取 @spec.txt 内容并确认");
    const done1 = evs1.find((e) => e.type === "run.completed");
    assert.ok(done1 && done1.type === "run.completed");
    assert.equal(done1.message.usage?.tokensPerSecond, 84.7, "应优先采信 Splash predicted_per_second");

    // 改写磁盘文件：第 2 轮历史中的第 1 条用户消息不得重读变化，否则 KV 前缀必然失效
    writeFileSync(refFile, "BETA_MUTATED_V2", "utf8");
    const evs2 = await sendAndWait(sid, "第二轮追问：之前版本标记是什么？");
    const done2 = evs2.find((e) => e.type === "run.completed");
    assert.ok(done2 && done2.type === "run.completed");
    assert.equal(recordedBodies.length, 2);

    const turn1UserMsg = recordedBodies[0].messages.find((m: any) => m.role === "user")?.content;
    const turn2FirstUserMsg = recordedBodies[1].messages.find((m: any) => m.role === "user")?.content;
    assert.equal(turn2FirstUserMsg, turn1UserMsg, "第 2 轮发送的第 1 轮 @file 前缀必须与第 1 轮逐字节一致");
    assert.ok(String(turn2FirstUserMsg).includes("ALPHA_IMMUTABLE_V1"));
    assert.equal(String(turn2FirstUserMsg).includes("BETA_MUTATED_V2"), false);

    assert.equal(recordedBodies[0].reasoning_effort, "low");
    assert.equal(recordedBodies[0].chat_template_kwargs?.reasoning_effort, "low");
    assert.equal(recordedBodies[0].chat_template_kwargs?.preserve_thinking, true);
    assert.equal(recordedBodies[0].parallel_tool_calls, false);

    const persistedMsgs = backend.db.listMessages(sid);
    assert.equal(persistedMsgs[0]?.content, "请读取 @spec.txt 内容并确认", "UI 原文应保持干净");
    assert.ok(persistedMsgs[0]?.referencedContextBlock?.includes("ALPHA_IMMUTABLE_V1"));

    // off 思考档应透传非思考保守采样参数（temperature 0.6 / top_p 0.8），避免默认高温度误触工具幻觉
    const offMockSess = await dispatchRpc({ db: backend.db, secrets, runs: backend.runs }, "sessions.create", {
      connectionId: savedMock.connection.id,
      modelId: "qwen4-35b-a3b",
      reasoningEffort: "off",
    });
    const offMockEvs = await sendAndWait(offMockSess.summary.id, "1+1=?");
    const offMockDone = offMockEvs.find((e) => e.type === "run.completed");
    assert.ok(offMockDone && offMockDone.type === "run.completed");
    assert.equal(recordedBodies.length, 3);
    assert.equal(recordedBodies[2].reasoning_effort, "none");
    assert.equal(recordedBodies[2].chat_template_kwargs?.reasoning_effort, "none");
    assert.equal(recordedBodies[2].temperature, 0.6);
    assert.equal(recordedBodies[2].top_p, 0.8);
    assert.equal(recordedBodies[2].top_k, 20);

    // 离线本地端点：只读探测为 offline 且发消息报清晰提示，不自动拉起模型
    const savedOffline = await dispatchRpc({ db: backend.db, secrets, runs: backend.runs }, "connections.save", {
      name: "本地离线端口",
      presetId: "local-qwen4",
      protocol: "openai-chat",
      baseUrl: `http://127.0.0.1:${closedPort}/v1`,
      models: VENDOR_PRESETS["local-qwen4"].defaultModels,
      defaultModelId: "qwen4-35b-a3b",
      requiresApiKey: false,
    });
    const offlineBoot = await dispatchRpc({ db: backend.db, secrets, runs: backend.runs }, "bootstrap.load", {});
    assert.equal(offlineBoot.modelStatuses[savedOffline.connection.id]?.online, false);

    const offlineSess = await dispatchRpc({ db: backend.db, secrets, runs: backend.runs }, "sessions.create", {
      connectionId: savedOffline.connection.id,
      modelId: "qwen4-35b-a3b",
      reasoningEffort: "low",
    });
    const offlineEvs = await sendAndWait(offlineSess.summary.id, "你好");
    const offlineErr = offlineEvs.find((e) => e.type === "run.error");
    assert.ok(offlineErr && offlineErr.type === "run.error");
    assert.match(offlineErr.errorText, /本地模型当前未启动.*手动启动模型后再发送，Vatra 不会自动拉起模型/u);
  } finally {
    await backend.close();
    await new Promise<void>((resolve) => mockServer.close(() => resolve()));
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test(
  "真机本地 Qwen4-35B-A3B 流式思考、数学公式与两轮前缀缓存命中",
  { skip: !liveEnabled ? "仅在显式开启 VATRA_LIVE_QWEN_TEST=1 时执行真机模型冒烟" : false },
  async () => {
    const tmpDir = join(process.cwd(), "开发维护", "运行残留", `test-qwen4-live-${Date.now()}`);
    const secrets = createMemorySecretStore();
    const backend = await startVatraBackend({ dataDir: tmpDir, secrets });

    try {
      const boot = await dispatchRpc({ db: backend.db, secrets, runs: backend.runs }, "bootstrap.load", {});
      const initialLocal = boot.connections.find((c) => c.isLocal);
      assert.ok(initialLocal, "应预置本地 Qwen4 连接");
      assert.equal(initialLocal.enabled, false, "新库本地 Qwen4 默认未激活，避免未启动服务报错");
      const enabledRes = await dispatchRpc({ db: backend.db, secrets, runs: backend.runs }, "connections.save", {
        id: initialLocal.id,
        name: initialLocal.name,
        presetId: initialLocal.presetId,
        protocol: initialLocal.protocol,
        baseUrl: initialLocal.baseUrl,
        models: initialLocal.models,
        defaultModelId: initialLocal.defaultModelId,
        requiresApiKey: initialLocal.requiresApiKey,
        enabled: true,
      });
      const localConn = enabledRes.connection;
      const status = enabledRes.modelStatus;
      assert.equal(status?.online, true, `本地模型未在线：${status?.message ?? "unknown"}`);

      const testConn = await dispatchRpc({ db: backend.db, secrets, runs: backend.runs }, "connections.test", {
        id: localConn.id,
      });
      assert.equal(testConn.ok, true);

      const session = await dispatchRpc({ db: backend.db, secrets, runs: backend.runs }, "sessions.create", {
        connectionId: localConn.id,
        modelId: localConn.defaultModelId,
        reasoningEffort: "low",
      });
      const sid = session.summary.id;

      const runTurn = (content: string) =>
        new Promise<ChatStreamEvent[]>((resolve, reject) => {
          const evs: ChatStreamEvent[] = [];
          const unsub = backend.runs.subscribe(sid, (ev) => {
            evs.push(ev);
            if (ev.type === "run.completed" || ev.type === "run.error" || ev.type === "run.stopped") {
              unsub();
              resolve(evs);
            }
          });
          dispatchRpc({ db: backend.db, secrets, runs: backend.runs }, "chat.send", { sessionId: sid, content }).catch(
            (err) => {
              unsub();
              reject(err);
            },
          );
        });

      const evs1 = await runTurn("已知函数 f(x) = x^2 - 4x + 5，求它在闭区间 [1, 3] 上的最大值与最小值，简洁作答。");
      const done1 = evs1.find((e) => e.type === "run.completed");
      assert.ok(done1 && done1.type === "run.completed", "第 1 轮应正常完成");
      assert.ok(done1.message.content.includes("1") && done1.message.content.includes("2"), "第 1 轮应给出正确最值 1 与 2");
      assert.ok(done1.message.thinkingSegments.length >= 1, "low 思考档应返回思考过程");

      const evs2 = await runTurn("如果把上题区间改成 [0, 3]，最大值变为多少？只给步骤和结果。");
      const done2 = evs2.find((e) => e.type === "run.completed");
      assert.ok(done2 && done2.type === "run.completed", "第 2 轮应正常完成");
      assert.ok(done2.message.content.includes("5"), "第 2 轮最大值应为 5");
      assert.ok(
        (done2.message.usage?.cacheHitRate ?? 0) >= 0.85,
        `第 2 轮应高比例命中 KV 前缀缓存 (>=0.85)，实得: ${JSON.stringify(done2.message.usage)}`,
      );
      console.log(
        "QWEN4_LIVE_METRICS",
        JSON.stringify({
          turn1Usage: done1.message.usage,
          turn1ThinkingMs: done1.message.thinkingSegments[0]?.durationMs,
          turn2Usage: done2.message.usage,
        }),
      );
    } finally {
      await backend.close();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  },
);

test(
  "真机本地 Qwen4 工作区 read_file 原生工具调用与多轮 reply-end 缓存命中实测",
  { skip: !liveEnabled ? "仅在显式开启 VATRA_LIVE_QWEN_TEST=1 时执行真机模型冒烟" : false },
  async () => {
    const tmpDir = join(process.cwd(), "开发维护", "运行残留", `test-qwen4-tool-${Date.now()}`);
    const workDir = join(tmpDir, "work");
    mkdirSync(workDir, { recursive: true });
    writeFileSync(
      join(workDir, "quiz.txt"),
      "内部验证题目：求函数 h(x) = 3x^2 - 12x + 17 的极小值（写出唯一整数结果）。\n",
      "utf8",
    );

    const secrets = createMemorySecretStore();
    const backend = await startVatraBackend({ dataDir: join(tmpDir, "data"), secrets });

    try {
      const boot = await dispatchRpc({ db: backend.db, secrets, runs: backend.runs }, "bootstrap.load", {});
      const initialLocal = boot.connections.find((c) => c.isLocal)!;
      const { connection: localConn } = await dispatchRpc(
        { db: backend.db, secrets, runs: backend.runs },
        "connections.save",
        {
          id: initialLocal.id,
          name: initialLocal.name,
          presetId: initialLocal.presetId,
          protocol: initialLocal.protocol,
          baseUrl: initialLocal.baseUrl,
          models: initialLocal.models,
          defaultModelId: initialLocal.defaultModelId,
          requiresApiKey: initialLocal.requiresApiKey,
          enabled: true,
        },
      );
      const session = await dispatchRpc({ db: backend.db, secrets, runs: backend.runs }, "sessions.create", {
        connectionId: localConn.id,
        modelId: localConn.defaultModelId,
        reasoningEffort: "low",
        permissionMode: "ask",
        workspaceDir: workDir,
      });
      const sid = session.summary.id;

      const runTurn = (content: string) =>
        new Promise<ChatStreamEvent[]>((resolve, reject) => {
          const list: ChatStreamEvent[] = [];
          const unsub = backend.runs.subscribe(sid, (ev) => {
            list.push(ev);
            if (ev.type === "run.completed" || ev.type === "run.error" || ev.type === "run.stopped") {
              unsub();
              resolve(list);
            }
          });
          dispatchRpc({ db: backend.db, secrets, runs: backend.runs }, "chat.send", {
            sessionId: sid,
            content,
          }).catch((err) => {
            unsub();
            reject(err);
          });
        });

      const evs = await runTurn("请调用 read_file 工具读取当前工作目录里的 quiz.txt 文件，然后计算并只回答最终整数值。");
      const completed = evs.find((e) => e.type === "run.completed");
      assert.ok(completed && completed.type === "run.completed", "应正常完成工具调用多轮");
      assert.ok(
        completed.message.toolCalls.some((tc) => tc.name === "read_file" && tc.status === "completed"),
        `Qwen4 应实际调用 read_file，实得: ${JSON.stringify(completed.message.toolCalls)}`,
      );
      assert.ok(completed.message.content.includes("5"), `极小值应为 5，实得: ${completed.message.content}`);

      const evs2 = await runTurn("把刚才得到的极小值乘以 3，只回答最终整数，不必重读文件。");
      const completed2 = evs2.find((e) => e.type === "run.completed");
      assert.ok(completed2 && completed2.type === "run.completed");
      assert.ok(completed2.message.content.includes("15"), `极小值乘以 3 应为 15，实得: ${completed2.message.content}`);
      assert.ok(
        (completed2.message.usage?.cacheHitRate ?? 0) >= 0.85,
        `工具回合后续问应高命中 reply-end/prefix 缓存 (>=0.85)，实得: ${JSON.stringify(completed2.message.usage)}`,
      );

      console.log(
        "QWEN4_LIVE_TOOL_METRICS",
        JSON.stringify({
          toolCount: completed.message.toolCalls.length,
          tools: completed.message.toolCalls.map((t) => `${t.name}:${t.status}`),
          turn1Usage: completed.message.usage,
          turn2Usage: completed2.message.usage,
          answerSnippet: completed.message.content.slice(0, 80),
        }),
      );
    } finally {
      await backend.close();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  },
);

test(
  "真机本地 Qwen4 思考档位 off 覆盖与原生视觉识图实测",
  { skip: !liveEnabled ? "仅在显式开启 VATRA_LIVE_QWEN_TEST=1 时执行真机模型冒烟" : false },
  async () => {
    const tmpDir = join(process.cwd(), "开发维护", "运行残留", `test-qwen4-vision-${Date.now()}`);
    const secrets = createMemorySecretStore();
    const backend = await startVatraBackend({ dataDir: tmpDir, secrets });

    try {
      const boot = await dispatchRpc({ db: backend.db, secrets, runs: backend.runs }, "bootstrap.load", {});
      const initialLocal = boot.connections.find((c) => c.isLocal)!;
      const { connection: localConn } = await dispatchRpc(
        { db: backend.db, secrets, runs: backend.runs },
        "connections.save",
        {
          id: initialLocal.id,
          name: initialLocal.name,
          presetId: initialLocal.presetId,
          protocol: initialLocal.protocol,
          baseUrl: initialLocal.baseUrl,
          models: initialLocal.models,
          defaultModelId: initialLocal.defaultModelId,
          requiresApiKey: initialLocal.requiresApiKey,
          enabled: true,
        },
      );

      // 1. 思考档位 off 应抑制思考过程并快速直出结论
      const offSess = await dispatchRpc({ db: backend.db, secrets, runs: backend.runs }, "sessions.create", {
        connectionId: localConn.id,
        modelId: localConn.defaultModelId,
        reasoningEffort: "off",
      });
      const offEvs = await new Promise<ChatStreamEvent[]>((resolve, reject) => {
        const list: ChatStreamEvent[] = [];
        const unsub = backend.runs.subscribe(offSess.summary.id, (ev) => {
          list.push(ev);
          if (ev.type === "tool.approval.requested") {
            void dispatchRpc({ db: backend.db, secrets, runs: backend.runs }, "tools.respondApproval", {
              sessionId: ev.sessionId,
              approvalId: ev.approval.id,
              decision: "deny",
            });
          }
          if (ev.type === "run.completed" || ev.type === "run.error" || ev.type === "run.stopped") {
            unsub();
            resolve(list);
          }
        });
        dispatchRpc({ db: backend.db, secrets, runs: backend.runs }, "chat.send", {
          sessionId: offSess.summary.id,
          content: "17 + 25 = ? 只输出数字。",
        }).catch((err) => {
          unsub();
          reject(err);
        });
      });
      const offDone = offEvs.find((e) => e.type === "run.completed");
      assert.ok(offDone && offDone.type === "run.completed");
      assert.equal(offDone.message.thinkingSegments.length, 0, "off 档位不得返回思考段");
      assert.ok(offDone.message.content.includes("42"), `17 + 25 应为 42，实得: ${offDone.message.content}`);

      // 2. 原生视觉识图（32x32 纯红 RGB PNG）
      const visSess = await dispatchRpc({ db: backend.db, secrets, runs: backend.runs }, "sessions.create", {
        connectionId: localConn.id,
        modelId: localConn.defaultModelId,
        reasoningEffort: "low",
      });
      const redPngUrl = createSolidPngDataUrl(32, 32, [235, 30, 30]);
      const visEvs = await new Promise<ChatStreamEvent[]>((resolve, reject) => {
        const list: ChatStreamEvent[] = [];
        const unsub = backend.runs.subscribe(visSess.summary.id, (ev) => {
          list.push(ev);
          if (ev.type === "tool.approval.requested") {
            void dispatchRpc({ db: backend.db, secrets, runs: backend.runs }, "tools.respondApproval", {
              sessionId: ev.sessionId,
              approvalId: ev.approval.id,
              decision: "deny",
            });
          }
          if (ev.type === "run.completed" || ev.type === "run.error" || ev.type === "run.stopped") {
            unsub();
            resolve(list);
          }
        });
        dispatchRpc({ db: backend.db, secrets, runs: backend.runs }, "chat.send", {
          sessionId: visSess.summary.id,
          content: "图片主体是什么颜色？用中文简短回答。",
          attachments: [
            {
              id: "att_red_png",
              name: "red-square.png",
              kind: "image",
              mimeType: "image/png",
              sizeBytes: 256,
              previewDataUrl: redPngUrl,
            },
          ],
        }).catch((err) => {
          unsub();
          reject(err);
        });
      });
      const visDone = visEvs.find((e) => e.type === "run.completed");
      assert.ok(visDone && visDone.type === "run.completed");
      assert.match(visDone.message.content, /红|red/iu, `视觉识图应识别为红色，实得: ${visDone.message.content}`);
      console.log(
        "QWEN4_LIVE_EFFORT_AND_VISION",
        JSON.stringify({
          offUsage: offDone.message.usage,
          offThinkingCount: offDone.message.thinkingSegments.length,
          visionAnswer: visDone.message.content,
          visionUsage: visDone.message.usage,
        }),
      );
    } finally {
      await backend.close();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  },
);
