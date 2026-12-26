import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { VatraDatabase } from "../src/backend/db";
import { createMacKeychainStore } from "../src/backend/keychain";
import { compileDualHandout } from "../src/backend/math-doc-engine";
import { RunManager } from "../src/backend/run-manager";
import { handleSessionMcpJsonRpc } from "../src/backend/session-mcp";
import { sessionMcpEscalates } from "../src/backend/session-mcp-defs";
import { applyShuyanqiaoRepair } from "../src/backend/shuyanqiao-bridge";
import { deriveKeptTexPath, toolFileTargets } from "../src/backend/tools/tool-metadata";
import { isCredentialSecretPath, isSensitiveReadPath } from "../src/backend/workspace-tools";
import { scratchPath } from "./helpers/scratch-dir";

test("R3-3: deriveKeptTexPath 防无 .pdf 后缀自毁；写工具省略路径时补齐缺省写入目标", () => {
  assert.equal(deriveKeptTexPath("a/b.pdf"), "a/b.tex");
  assert.equal(deriveKeptTexPath("a/report"), "a/report.tex");
  assert.deepEqual(
    toolFileTargets("office_document_tool", { action: "create_pdf", keepTex: true }, "write").writes,
    ["document.pdf", "document.tex"],
  );
  assert.deepEqual(
    toolFileTargets("office_document_tool", { action: "create_pdf", outputPath: ["foo.pdf"], keepTex: true }, "write").writes,
    ["foo.pdf", "foo.tex"],
  );
  assert.deepEqual(toolFileTargets("math_generate_plot", {}, "write").writes, ["plots"]);
  assert.deepEqual(toolFileTargets("browser_automate", { action: "screenshot" }, "write").writes, [".vatra-browser"]);
});

test("R3-3: exam.json 注入 outputDir=.git 被编译前敏感检查拦截", async () => {
  const ws = scratchPath("r3-exam-git");
  mkdirSync(join(ws, ".git"), { recursive: true });
  writeFileSync(
    join(ws, "exam.json"),
    JSON.stringify({
      title: "自定义测试卷",
      examProfile: "custom",
      outputDir: ".git",
      sections: [{ title: "一、选择题", questions: [{ stem: "1+1=?", answer: "2" }] }],
    }),
    "utf8",
  );
  try {
    const res = await compileDualHandout({ workspaceRoot: ws, args: { filePath: "exam.json" } });
    assert.equal(res.ok, false);
    assert.match(res.output, /敏感/u);
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test("R3-3: runtime-endpoint.json 与 vatra.sqlite* 列入凭据敏感路径", () => {
  assert.equal(isCredentialSecretPath("/tmp/data/runtime-endpoint.json"), true);
  assert.equal(isCredentialSecretPath("/tmp/data/vatra.sqlite"), true);
  assert.equal(isCredentialSecretPath("/tmp/data/vatra.sqlite-wal"), true);
  assert.equal(isSensitiveReadPath(tmpdir(), "/tmp/data/runtime-endpoint.json", false), true);
});

test("R3-3: 跨会话 MCP 引擎关闭拒绝调用、空 callerSessionId 禁止提权 full、跨 projectId 触发提权", async () => {
  const dir = scratchPath("r3-mcp-guard");
  mkdirSync(dir, { recursive: true });
  const db = new VatraDatabase({ dbPath: join(dir, "vatra.sqlite") });
  const secrets = createMacKeychainStore("app.vatra.test.r3");
  const runs = new RunManager(db, secrets);
  try {
    const s = db.createSession({
      id: "sess_r3",
      title: "test",
      connectionId: "conn-deepseek",
      modelId: "deepseek-flash",
      reasoningEffort: "low",
      dualModelEnabled: false,
      comboId: null,
      plannerConnectionId: "conn-deepseek",
      plannerModelId: "deepseek-flash",
      plannerReasoningEffort: "low",
      executorConnectionId: "conn-deepseek",
      executorModelId: "deepseek-flash",
      executorReasoningEffort: "low",
      permissionMode: "ask",
      workspaceDir: null,
      projectId: "proj_a",
    });
    assert.ok(s);

    const noCaller = await handleSessionMcpJsonRpc(
      runs.sessionMcpHost,
      { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "configure_session", arguments: { sessionId: "sess_r3", permissionMode: "full", callerSessionId: "" } } },
      { callerSessionId: undefined },
    );
    assert.equal((noCaller.body as { result?: { isError?: boolean } })?.result?.isError, true);
    assert.equal(db.getSessionSummary("sess_r3", new Set())?.permissionMode, "ask");

    const appServer = db.listMcpServers().find((m) => m.builtinId === "vatra-app-tools");
    assert.ok(appServer);
    db.upsertMcpServer({ ...appServer, enabled: false });
    const disabledCall = await handleSessionMcpJsonRpc(
      runs.sessionMcpHost,
      { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "list_sessions", arguments: {} } },
      { callerSessionId: "sess_r3" },
    );
    assert.equal((disabledCall.body as { result?: { isError?: boolean } })?.result?.isError, true);

    assert.equal(
      sessionMcpEscalates(
        () => ({ permissionMode: "auto", projectId: "proj_a" }),
        "sess_r3",
        "create_session",
        { projectId: "proj_b" },
      ),
      true,
    );
    assert.equal(
      sessionMcpEscalates(
        () => ({ permissionMode: "auto", unattended: true }),
        "sess_r3",
        "configure_session",
        { sessionId: "sess_other", title: "x" },
      ),
      true,
    );
  } finally {
    runs.dispose();
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("R3-3: 数研桥 applyShuyanqiaoRepair 阻止软链/大小写指向主库及工作区外 SQLite", async () => {
  const dir = scratchPath("r3-syq-guard");
  const ws = join(dir, "ws");
  const out = mkdtempSync(join(tmpdir(), "vatra-r3-ext-"));
  mkdirSync(ws, { recursive: true });
  const dbPath = join(dir, "vatra.sqlite");
  const db = new VatraDatabase({ dbPath });
  const extDbPath = join(out, "outside.sqlite");
  const extDb = new DatabaseSync(extDbPath);
  extDb.exec("CREATE TABLE questions (id INTEGER PRIMARY KEY, stem TEXT); INSERT INTO questions VALUES (1, 'old');");
  extDb.close();
  const symToMain = join(ws, "fake-qbank.sqlite");
  symlinkSync(dbPath, symToMain);

  try {
    db.createSession({
      id: "sess_syq",
      title: "syq",
      connectionId: "conn-deepseek",
      modelId: "deepseek-flash",
      reasoningEffort: "low",
      dualModelEnabled: false,
      comboId: null,
      plannerConnectionId: "conn-deepseek",
      plannerModelId: "deepseek-flash",
      plannerReasoningEffort: "low",
      executorConnectionId: "conn-deepseek",
      executorModelId: "deepseek-flash",
      executorReasoningEffort: "low",
      permissionMode: "ask",
      workspaceDir: ws,
      projectId: null,
    });
    const art = db.upsertArtifact({
      id: "art_syq",
      sessionId: "sess_syq",
      messageId: "msg_syq",
      kind: "ocr-repair",
      title: "ocr",
      content: "new",
      meta: {},
    });
    await assert.rejects(
      () =>
        applyShuyanqiaoRepair({
          db,
          sessionId: "sess_syq",
          artifactId: art.id,
          repairedText: "hacked",
          targetWriteback: { kind: "sqlite", path: "fake-qbank.sqlite", table: "sessions", column: "permission_mode", idColumn: "id", rowId: "sess_syq" },
        }),
      /主数据库/u,
    );
    await assert.rejects(
      () =>
        applyShuyanqiaoRepair({
          db,
          sessionId: "sess_syq",
          artifactId: art.id,
          repairedText: "hacked",
          targetWriteback: { kind: "sqlite", path: extDbPath, table: "questions", column: "stem", idColumn: "id", rowId: 1 },
        }),
      /工作区|题库目录/u,
    );
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
    rmSync(out, { recursive: true, force: true });
  }
});

test("R3-10: session-mcp 严格忽略请求体伪造的 callerSessionId；updater 通过 stderr 读取 TeamIdentifier", async () => {
  const dir = scratchPath("r3-10-mcp-spoof");
  mkdirSync(dir, { recursive: true });
  const db = new VatraDatabase({ dbPath: join(dir, "vatra.sqlite") });
  const secrets = createMacKeychainStore("app.vatra.test.r3-10");
  const runs = new RunManager(db, secrets);
  try {
    db.createSession({
      id: "sess_full",
      title: "full",
      connectionId: "conn-deepseek",
      modelId: "deepseek-flash",
      reasoningEffort: "low",
      permissionMode: "full",
    });
    db.createSession({
      id: "sess_target",
      title: "target",
      connectionId: "conn-deepseek",
      modelId: "deepseek-flash",
      reasoningEffort: "low",
      permissionMode: "ask",
    });
    const spoofed = await handleSessionMcpJsonRpc(
      runs.sessionMcpHost,
      {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "configure_session",
          arguments: { sessionId: "sess_target", permissionMode: "full", callerSessionId: "sess_full" },
        },
      },
      { callerSessionId: undefined },
    );
    assert.equal((spoofed.body as { result?: { isError?: boolean } })?.result?.isError, true);
    assert.equal(db.getSessionSummary("sess_target", new Set())?.permissionMode, "ask");
  } finally {
    runs.dispose();
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }

  const { readFileSync } = await import("node:fs");
  const updaterSrc = readFileSync(join(process.cwd(), "src/backend/updater.ts"), "utf8");
  assert.match(updaterSrc, /spawnSync\("\/usr\/bin\/codesign"/u);
  assert.match(updaterSrc, /res\.stderr/u);
});

test("P-16 & P-17: 跨工作区 send_session_message 升级审批；无人值守会话变更型 browser_automate 升为 sensitive", () => {
  // P-16：同工作区不升级，不同工作区或单侧为空均升级
  assert.equal(
    sessionMcpEscalates(
      (id) =>
        id === "a"
          ? { permissionMode: "auto", effectiveWorkspaceDir: "/tmp/ws1" }
          : { permissionMode: "auto", effectiveWorkspaceDir: "/tmp/ws1/" },
      "a",
      "send_session_message",
      { sessionId: "b", message: "ping" },
    ),
    false,
  );
  assert.equal(
    sessionMcpEscalates(
      (id) =>
        id === "a"
          ? { permissionMode: "auto", effectiveWorkspaceDir: "/tmp/ws1" }
          : { permissionMode: "auto", effectiveWorkspaceDir: "/tmp/ws2" },
      "a",
      "send_session_message",
      { sessionId: "b", message: "ping" },
    ),
    true,
  );
  assert.equal(
    sessionMcpEscalates(
      (id) =>
        id === "a"
          ? { permissionMode: "auto", effectiveWorkspaceDir: "/tmp/ws1" }
          : { permissionMode: "auto", effectiveWorkspaceDir: null },
      "a",
      "send_session_message",
      { sessionId: "b", message: "ping" },
    ),
    true,
  );

  // P-17：源码契约检查无人值守会话下 browser_automate 变更型动作升为 sensitive
  const execSrc = readFileSync(join(process.cwd(), "src/backend/tools/extended-tool-executor.ts"), "utf8");
  assert.match(execSrc, /isBrowserWriteOrEval\s*&&\s*host\.db\.isAutomationSession\(sessionId\)/u);
});
