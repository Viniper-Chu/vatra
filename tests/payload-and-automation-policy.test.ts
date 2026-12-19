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
    // 标记与运行记录解耦：运行中删除自动化 / 运行记录后仍为无人值守
    const marked = db.createSession({ id: "s_marked", title: "k", connectionId: "c", modelId: "m", reasoningEffort: "low" });
    db.markUnattendedSession(marked.id);
    db.insertAutomationRun({
      id: "ar_2", automationId: "a_2", automationName: "x", sessionId: marked.id, projectId: null,
      status: "running", summary: "", unread: true, startedAt: Date.now(),
    });
    db.deleteAutomationRun("ar_2");
    assert.equal(db.isAutomationSession(marked.id), true);
  } finally {
    db.close();
  }
});

test("P-10：数据目录唯一解析，大小写敏感卷沿用旧小写目录", async (t) => {
  const { resolveDataDir } = await import("../src/backend/data-dir");
  const home = scratchPath("data-dir-home");
  mkdirSync(home, { recursive: true });
  t.after(() => rmSync(home, { recursive: true, force: true }));
  assert.equal(resolveDataDir({ HOME: "/h" }, "darwin"), "/h/Library/Application Support/Vatra");
  assert.equal(resolveDataDir({ HOME: "/h", XDG_CONFIG_HOME: "/x" }, "linux"), "/x/Vatra");
  assert.equal(resolveDataDir({ HOME: "/h", APPDATA: "/a" }, "win32"), join("/a", "Vatra"));
  assert.equal(resolveDataDir({ HOME: "/h", VATRA_DATA_DIR: "/d" }, "linux"), "/d");
  assert.equal(resolveDataDir({ HOME: home }, "linux"), join(home, ".config", "Vatra"));
  mkdirSync(join(home, ".config", "vatra"), { recursive: true });
  const onDisk = resolveDataDir({ HOME: home }, "linux");
  // 大小写不敏感卷上两者是同一目录；敏感卷上应沿用旧目录
  assert.ok(onDisk === join(home, ".config", "vatra") || onDisk === join(home, ".config", "Vatra"));
});

test("P-6：上下文预算统一尊重本地策略，真实窗口只收紧", async () => {
  const { contextBudgetFor } = await import("../src/backend/runtime/context-compactor");
  const conn = { models: [{ id: "m", label: "m", contextTokens: 100_000 }] } as never;
  const policy = { apiModel: "m", contextTokens: 50_000, compactionTriggerTokens: 90_000 } as never;
  assert.deepEqual(contextBudgetFor(conn, "m", undefined), { windowTokens: 100_000, triggerTokens: 75_000 });
  assert.deepEqual(contextBudgetFor(conn, "m", policy), { windowTokens: 100_000, triggerTokens: 90_000 });
  assert.deepEqual(contextBudgetFor(conn, "x", policy), { windowTokens: 50_000, triggerTokens: 37_500 }, "非策略模型不套用策略触发线");
  assert.deepEqual(contextBudgetFor(conn, "m", policy, 40_000), { windowTokens: 40_000, triggerTokens: 30_000 });
});

test("P-12：讲义引擎旧行就地去掉办公工具，办公工具不随引擎开关", (t) => {
  const root = scratchPath("math-doc-migration");
  mkdirSync(root, { recursive: true });
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dbPath = join(root, "vatra.db");
  const first = new VatraDatabase({ dbPath });
  first.db
    .prepare("UPDATE mcp_servers SET tool_names_json = ? WHERE id = 'builtin-math-doc'")
    .run(JSON.stringify(["math_doc_manage", "office_document_tool"]));
  first.close();
  const reopened = new VatraDatabase({ dbPath });
  try {
    const row = reopened.getMcpServer("builtin-math-doc");
    assert.deepEqual(row?.toolNames, ["math_doc_manage"]);
    assert.ok(!row?.description.includes("Word/Excel"));
  } finally {
    reopened.close();
  }
});

test("P-2：思考档位回退统一取最接近的受支持档", async () => {
  const { nearestSupportedEffort } = await import("../src/shared/model-presets");
  assert.equal(nearestSupportedEffort(["low", "high"], "high"), "high");
  assert.equal(nearestSupportedEffort(["low", "medium", "high"], "max"), "high");
  assert.equal(nearestSupportedEffort(["off", "low", "high"], "medium"), "low");
  assert.equal(nearestSupportedEffort(["low", "high"], "off"), "low");
  assert.equal(nearestSupportedEffort([], "high"), "low");
});

test("写入 .git/ 内部按敏感写入（防止经 git 配置让免审 git 命令执行程序）", async () => {
  const { isSensitiveWritePath } = await import("../src/backend/workspace-tools");
  const root = process.cwd();
  assert.equal(isSensitiveWritePath(root, ".git/config"), true);
  assert.equal(isSensitiveWritePath(root, "sub/.git/hooks/pre-commit"), true);
  assert.equal(isSensitiveWritePath(root, "src/notes.md"), false);
  assert.equal(isSensitiveWritePath(root, ".gitignore"), false);
  assert.equal(isSensitiveWritePath(root, "sub/.git"), true, "子目录 gitfile");
  assert.equal(isSensitiveWritePath(root, "a/b/.GIT/hooks/x"), true);
  assert.equal(isSensitiveWritePath(root, "repo.git/config"), true, "工作区内裸仓库配置");
  assert.equal(isSensitiveWritePath(root, "sub/.github/workflows/ci.yml"), false);
});
