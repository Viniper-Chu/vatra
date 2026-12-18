import assert from "node:assert/strict";
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { VatraDatabase } from "../src/backend/db";
import { MAX_ATTACHMENT_BYTES, MAX_RPC_BODY_BYTES, MAX_VOICE_BYTES } from "../src/shared/payload-limits";
import { scratchPath } from "./helpers/scratch-dir";

test("P-7：RPC 请求体上限能容纳 base64 后的最大附件与语音", () => {
  for (const max of [MAX_ATTACHMENT_BYTES, MAX_VOICE_BYTES]) {
    assert.ok(MAX_RPC_BODY_BYTES > Math.ceil((max * 4) / 3) + 64 * 1024, String(max));
  }
});

test("P-14：定时自动化创建的会话可被识别为无人值守", (t) => {
  const root = scratchPath("automation-session");
  mkdirSync(root, { recursive: true });
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const db = new VatraDatabase({ dbPath: join(root, "vatra.db") });
  try {
    const auto = db.createSession({ id: "s_auto", title: "a", connectionId: "c", modelId: "m", reasoningEffort: "low" });
    const manual = db.createSession({ id: "s_manual", title: "m", connectionId: "c", modelId: "m", reasoningEffort: "low" });
    db.insertAutomationRun({
      id: "ar_1",
      automationId: "a_1",
      automationName: "巡检",
      sessionId: auto.id,
      projectId: null,
      status: "running",
      summary: "",
      unread: true,
      startedAt: Date.now(),
    });
    assert.equal(db.isAutomationSession(auto.id), true);
    assert.equal(db.isAutomationSession(manual.id), false);
  } finally {
    db.close();
  }
});

test("P-10：数据目录以 Electron userData 规则为准", async () => {
  const { resolveDataDir } = await import("../src/backend/data-dir");
  assert.equal(resolveDataDir(undefined, { HOME: "/h" }, "darwin"), "/h/Library/Application Support/Vatra");
  assert.equal(resolveDataDir(undefined, { HOME: "/h" }, "linux"), "/h/.config/Vatra");
  assert.equal(resolveDataDir(undefined, { HOME: "/h", XDG_CONFIG_HOME: "/x" }, "linux"), "/x/Vatra");
  assert.equal(resolveDataDir(undefined, { HOME: "/h", APPDATA: "/a" }, "win32"), join("/a", "Vatra"));
  assert.equal(resolveDataDir("/userData", { HOME: "/h" }, "linux"), "/userData");
  assert.equal(resolveDataDir("/userData", { HOME: "/h", VATRA_DATA_DIR: "/d" }, "linux"), "/d");
});

test("P-6：上下文预算统一尊重本地策略，真实窗口只收紧", async () => {
  const { contextBudgetFor } = await import("../src/backend/runtime/context-compactor");
  const conn = { models: [{ id: "m", label: "m", contextTokens: 100_000 }] } as never;
  const policy = { contextTokens: 50_000, compactionTriggerTokens: 90_000 } as never;
  assert.deepEqual(contextBudgetFor(conn, "m", undefined), { windowTokens: 100_000, triggerTokens: 75_000 });
  assert.deepEqual(contextBudgetFor(conn, "m", policy), { windowTokens: 100_000, triggerTokens: 90_000 });
  assert.deepEqual(contextBudgetFor(conn, "x", policy), { windowTokens: 50_000, triggerTokens: 90_000 });
  assert.deepEqual(contextBudgetFor(conn, "m", policy, 40_000), { windowTokens: 40_000, triggerTokens: 30_000 });
});
