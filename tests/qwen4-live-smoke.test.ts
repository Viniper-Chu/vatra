import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import type { ChatStreamEvent } from "../src/shared/protocol";
import { createMemorySecretStore } from "../src/backend/keychain";
import { dispatchRpc } from "../src/backend/rpc-router";
import { startVatreBackend } from "../src/backend/server";

const liveEnabled = process.env.VATRE_LIVE_QWEN_TEST === "1";

test(
  "真机本地 Qwen4-35B-A3B 流式思考、数学公式与两轮前缀缓存命中",
  { skip: !liveEnabled ? "仅在显式开启 VATRE_LIVE_QWEN_TEST=1 时执行真机模型冒烟" : false },
  async () => {
    const tmpDir = join(process.cwd(), "开发维护", "运行残留", `test-qwen4-live-${Date.now()}`);
    const secrets = createMemorySecretStore();
    const backend = await startVatreBackend({ dataDir: tmpDir, secrets });

    try {
      const boot = await dispatchRpc({ db: backend.db, secrets, runs: backend.runs }, "bootstrap.load", {});
      const localConn = boot.connections.find((c) => c.isLocal);
      assert.ok(localConn, "应预置本地 Qwen4 连接");
      const status = boot.modelStatuses[localConn.id];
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
        (done2.message.usage?.cacheReadTokens ?? 0) > 0,
        `第 2 轮应命中 KV 前缀缓存，实得: ${JSON.stringify(done2.message.usage)}`,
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
