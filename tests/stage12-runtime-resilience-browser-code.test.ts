import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import http from "node:http";
import { join } from "node:path";
import { after, before, test } from "node:test";
import type { AgentStepRecord } from "../src/shared/protocol";
import { repairAndParseToolArgs } from "../src/shared/path-utils";
import { closeAllBrowserSessions, executeBrowserAutomateTool } from "../src/backend/browser-automation";
import { TurnCheckpointCollector } from "../src/backend/checkpoint-store";
import { executeCodeIntelligenceTool } from "../src/backend/code-intelligence";
import { VatraDatabase } from "../src/backend/db";
import { createMemorySecretStore } from "../src/backend/keychain";
import { fetchWithTransientRetry } from "../src/backend/providers/fetch-retry";
import { dispatchRpc } from "../src/backend/rpc-router";
import type { RpcContext } from "../src/backend/rpc/context";
import { RunManager } from "../src/backend/run-manager";
import { compactInFlightSteps } from "../src/backend/runtime/context-compactor";
import { ToolLoopGuard } from "../src/backend/runtime/loop-guard";
import { applySmartTextEdit, executeShellCommandInWorkspace } from "../src/backend/workspace-edit-exec";
import { withWorkspaceWriteLock } from "../src/backend/workspace-lock";

import { requireHost } from "./helpers/host-capabilities";
import { scratchPath } from "./helpers/scratch-dir";
const tmpRoot = scratchPath("test-stage12");
const wsDir = join(tmpRoot, "workspace");
const outsideDir = join(tmpRoot, "outside-sandbox");
const dbPath = join(tmpRoot, "vatra-stage12.db");
const secrets = createMemorySecretStore();

let db: VatraDatabase;
let runs: RunManager;
let ctx: RpcContext;
let mockServer: http.Server;
let mockPort = 0;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function writeSse(res: http.ServerResponse, delta: Record<string, unknown>) {
  res.writeHead(200, { "Content-Type": "text/event-stream" });
  res.write(`data: ${JSON.stringify({ choices: [{ delta }] })}\n\n`);
  res.write("data: [DONE]\n\n");
  res.end();
}

before(async () => {
  mkdirSync(wsDir, { recursive: true });
  mkdirSync(outsideDir, { recursive: true });

  mockServer = http.createServer(async (req, res) => {
    const reqUrl = new URL(req.url || "/", "http://127.0.0.1");
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const bodyStr = Buffer.concat(chunks).toString("utf8");

    if (req.method === "GET" && reqUrl.pathname.endsWith("/models")) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ data: [{ id: "mock-resilience" }] }));
      return;
    }

    if (req.method === "POST" && reqUrl.pathname.endsWith("/chat/completions")) {
      const body = JSON.parse(bodyStr) as { messages: Array<Record<string, unknown>> };
      const lastMsg = body.messages.at(-1)!;
      const lastUser = String(body.messages.filter((m) => m.role === "user").at(-1)?.content ?? "");

      if (lastUser.includes("XML_FALLBACK_TEST")) {
        if (lastMsg.role !== "tool") {
          writeSse(res, {
            content:
              '准备通过 XML 兜底写入文件：\n<tool_call>{"name":"write_file","arguments":{"path":"xml-fallback.txt","content":"from-xml"}}</tool_call>',
          });
          return;
        }
        writeSse(res, { content: "XML 兜底工具调用已执行完成。" });
        return;
      }

      if (lastUser.includes("TRUNCATED_ARGS_TEST")) {
        if (lastMsg.role !== "tool") {
          writeSse(res, {
            tool_calls: [
              {
                index: 0,
                id: "tc_truncated",
                type: "function",
                function: { name: "write_file", arguments: '{"path":"bad.txt","content":"cut' },
              },
            ],
          });
          return;
        }
        writeSse(res, { content: `TRUNCATED_DIAG:${String(lastMsg.content ?? "")}` });
        return;
      }

      writeSse(res, { content: "ok" });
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
  closeAllBrowserSessions();
  runs.dispose();
  db.close();
  mockServer.close();
  rmSync(tmpRoot, { recursive: true, force: true });
});

test("1. 工具 JSON 参数自愈/截断拦截 与 <tool_call> XML 兜底提取", async () => {
  const repaired = repairAndParseToolArgs("```json\n{\n  \"path\": \"note.md\",\n  \"content\": \"line1\nline2\",\n}\n```");
  assert.equal(repaired.ok, true);
  assert.equal(repaired.value.path, "note.md");
  assert.equal(repaired.value.content, "line1\nline2");

  const truncated = repairAndParseToolArgs('{"path":"broken.ts","content":"unterminated');
  assert.equal(truncated.ok, false);
  assert.ok(truncated.error && truncated.error.length > 0);

  const conn = await dispatchRpc(ctx, "connections.save", {
    name: "Resilience Mock",
    presetId: "openai",
    protocol: "openai-chat",
    baseUrl: `http://127.0.0.1:${mockPort}/v1`,
    models: [{ id: "mock-resilience", label: "MockResilience", supportedEfforts: ["low"] }],
    defaultModelId: "mock-resilience",
    requiresApiKey: false,
  });

  const sess = await dispatchRpc(ctx, "sessions.create", {
    connectionId: conn.connection.id,
    modelId: "mock-resilience",
    reasoningEffort: "low",
    workspaceDir: wsDir,
    permissionMode: "full",
  });

  await dispatchRpc(ctx, "chat.send", { sessionId: sess.summary.id, content: "XML_FALLBACK_TEST" });
  while (runs.isRunning(sess.summary.id)) await sleep(20);
  const d1 = await dispatchRpc(ctx, "sessions.get", { sessionId: sess.summary.id });
  const a1 = d1.messages.at(-1)!;
  assert.equal(readFileSync(join(wsDir, "xml-fallback.txt"), "utf8"), "from-xml");
  assert.ok(!a1.content.includes("<tool_call>"), "解析后的 XML 工具块应从最终文本中剥离");
  assert.ok(a1.toolCalls.some((tc) => tc.name === "write_file" && tc.status === "completed"));

  await dispatchRpc(ctx, "chat.send", { sessionId: sess.summary.id, content: "TRUNCATED_ARGS_TEST" });
  while (runs.isRunning(sess.summary.id)) await sleep(20);
  const d2 = await dispatchRpc(ctx, "sessions.get", { sessionId: sess.summary.id });
  const a2 = d2.messages.at(-1)!;
  assert.equal(existsSync(join(wsDir, "bad.txt")), false, "截断参数不得落盘空文件");
  assert.ok(
    a2.toolCalls.some((tc) => tc.isError && String(tc.output).includes("工具参数 JSON 解析失败")),
    "截断参数应返回明确的 JSON 解析失败诊断",
  );
});

test("2. ToolLoopGuard 重复自愈/拦截、变更解锁重读 与 compactInFlightSteps 单轮滚动微压缩", () => {
  const guard = new ToolLoopGuard();
  const out1 = guard.recordAfterCall("read_file", '{"path":"a.ts","startLine":1}', false, "ok");
  assert.equal(out1, "ok");
  const out2 = guard.recordAfterCall("read_file", '{"startLine":1,"path":"a.ts"}', false, "ok");
  assert.ok(out2.includes("[自愈提示"), "第 2 次等价调用应注入自愈提示");
  assert.equal(guard.checkBeforeCall("read_file", '{"path":"a.ts","startLine":1}').blocked, false);
  guard.recordAfterCall("read_file", '{"path":"a.ts","startLine":1}', false, "ok");
  const blocked = guard.checkBeforeCall("read_file", '{"path":"a.ts","startLine":1}');
  assert.equal(blocked.blocked, true, "连续 3 次未改动下的相同参数调用，第 4 次应被防死循环拦截");

  // 若成功执行了写入修改，应清除旧读取重复计数以便再次复读核验
  guard.recordAfterCall("edit_file", '{"path":"a.ts","target":"x","replacement":"y"}', false, "edited");
  assert.equal(guard.checkBeforeCall("read_file", '{"path":"a.ts","startLine":1}').blocked, false);

  const errGuard = new ToolLoopGuard();
  errGuard.recordAfterCall("edit_file", '{"path":"x.ts","target":"foo"}', true, "err1");
  const errOut2 = errGuard.recordAfterCall("edit_file", '{"target":"foo","path":"x.ts"}', true, "err2");
  assert.ok(errOut2.includes("[自愈提示"));
  assert.equal(errGuard.checkBeforeCall("edit_file", '{"path":"x.ts","target":"foo"}').blocked, true);

  const steps: AgentStepRecord[] = Array.from({ length: 7 }, (_, i) => ({
    stepIndex: i,
    content: `step ${i}`,
    toolCalls: [
      {
        id: `tc_${i}`,
        name: "read_file",
        argsJson: "{}",
        output: `${i}:` + "Z".repeat(6000),
      },
    ],
  }));
  const compacted = compactInFlightSteps(steps);
  assert.equal(compacted.compactedTools, 3);
  assert.ok(String(steps[0]!.toolCalls[0]!.output).includes("已折叠"), "早先步骤大输出应被折叠");
  assert.ok(String(steps[2]!.toolCalls[0]!.output).includes("已折叠"));
  assert.equal(String(steps[3]!.toolCalls[0]!.output).length, 6002, "最近 4 步输出必须完整保留");
  assert.equal(String(steps[6]!.toolCalls[0]!.output).length, 6002);
});

test("3. applySmartTextEdit 三级容错匹配、Shell 头尾截断、进程组超时查杀与 macOS sandbox-exec", async () => {
  const crlfDoc = "const a = 1;   \r\nconst b = 2;\t\r\n";
  const wsRes = applySmartTextEdit(crlfDoc, "const a = 1;\nconst b = 2;", "const a = 10;\nconst b = 20;");
  assert.equal(wsRes.ok, true);
  assert.equal(wsRes.strategy, "whitespace");
  assert.equal(wsRes.updatedText, "const a = 10;\r\nconst b = 20;\r\n");

  const indDoc = "function demo() {\n    const x = 1;\n    return x;\n}\n";
  const indRes = applySmartTextEdit(indDoc, "const x = 1;\nreturn x;", "const x = 42;\nreturn x + 1;");
  assert.equal(indRes.ok, true);
  assert.equal(indRes.strategy, "indent");
  assert.ok(indRes.updatedText?.includes("    const x = 42;\n    return x + 1;"));

  const missRes = applySmartTextEdit(indDoc, "const x = 1;\nreturn missingToken;", "noop");
  assert.equal(missRes.ok, false);
  assert.ok(missRes.closestHint?.includes("L1-L"), `应给出最近行号提示: ${missRes.closestHint}`);

  const ac = new AbortController();
  const bigOut = await executeShellCommandInWorkspace(
    wsDir,
    `${JSON.stringify(process.execPath)} -e "process.stdout.write('START_HDR\\n' + 'M'.repeat(22000) + '\\nEND_FTR\\n')"`,
    10000,
    ac.signal,
  );
  assert.equal(bigOut.isError, undefined);
  assert.ok(bigOut.output.includes("START_HDR") && bigOut.output.includes("END_FTR"));
  assert.ok(bigOut.output.includes("中间省略"));

  const t0 = Date.now();
  const timeoutRes = await executeShellCommandInWorkspace(wsDir, "sleep 8", 350, ac.signal);
  assert.equal(timeoutRes.isError, true);
  assert.ok(Date.now() - t0 < 4000, "超时进程组应迅速终止");

  if (process.platform === "darwin" && existsSync("/usr/bin/sandbox-exec")) {
    const okWrite = await executeShellCommandInWorkspace(wsDir, "printf 'ok' > inside-sb.txt", 8000, ac.signal, true);
    assert.equal(okWrite.isError, undefined, okWrite.output);
    assert.equal(readFileSync(join(wsDir, "inside-sb.txt"), "utf8"), "ok");

    const blockedTarget = join(outsideDir, "blocked.txt");
    const denyWrite = await executeShellCommandInWorkspace(
      wsDir,
      `printf 'nope' > ${JSON.stringify(blockedTarget)}`,
      8000,
      ac.signal,
      true,
    );
    assert.equal(denyWrite.isError, true, "sandbox-exec 应拦截工作区外目录写入");
    assert.equal(existsSync(blockedTarget), false);
  }
});

test("4. code_intelligence 大纲/批量读写搜/原子回滚 multi_edit 与 withWorkspaceWriteLock", async () => {
  const alphaPath = join(wsDir, "alpha.ts");
  const betaPath = join(wsDir, "beta.ts");
  writeFileSync(alphaPath, "export function computeAlpha(n: number) {\n  return n + 1;\n}\n", "utf8");
  writeFileSync(betaPath, "export function computeBeta(n: number) {\n  return computeAlpha(n) * 2;\n}\n", "utf8");

  const sig = new AbortController().signal;
  const outRes = await executeCodeIntelligenceTool({ workspaceRoot: wsDir, args: { action: "outline", paths: ["alpha.ts"] }, signal: sig });
  assert.ok(!outRes.isError && outRes.output.includes("computeAlpha"));

  const readRes = await executeCodeIntelligenceTool({
    workspaceRoot: wsDir,
    args: { action: "batch_read", slices: [{ path: "alpha.ts", startLine: 1, endLine: 2 }, { path: "beta.ts", startLine: 1, endLine: 2 }] },
    signal: sig,
  });
  assert.ok(!readRes.isError && readRes.output.includes("computeAlpha") && readRes.output.includes("computeBeta"));

  const searchRes = await executeCodeIntelligenceTool({
    workspaceRoot: wsDir,
    args: { action: "batch_search", queries: [{ pattern: "computeAlpha" }, { pattern: "computeBeta" }] },
    signal: sig,
  });
  assert.ok(!searchRes.isError && searchRes.output.includes("alpha.ts") && searchRes.output.includes("beta.ts"));

  const failMulti = await executeCodeIntelligenceTool({
    workspaceRoot: wsDir,
    args: {
      action: "multi_edit",
      edits: [
        { path: "alpha.ts", hunks: [{ target: "return n + 1;", replacement: "return n + 99;" }] },
        { path: "beta.ts", hunks: [{ target: "NON_EXISTENT_LINE", replacement: "oops" }] },
      ],
    },
    signal: sig,
  });
  assert.equal(failMulti.isError, true);
  assert.ok(readFileSync(alphaPath, "utf8").includes("return n + 1;"), "任一文件 hunk 失败时必须整批回滚不落盘");

  const ciSess = await dispatchRpc(ctx, "sessions.create", { workspaceDir: wsDir });
  const collector = new TurnCheckpointCollector(db, ciSess.summary.id, null, wsDir);
  const okMulti = await executeCodeIntelligenceTool({
    workspaceRoot: wsDir,
    args: {
      action: "multi_edit",
      edits: [
        { path: "alpha.ts", hunks: [{ target: "return n + 1;", replacement: "return n + 2;" }] },
        { path: "beta.ts", hunks: [{ target: "computeAlpha(n) * 2;", replacement: "computeAlpha(n) * 3;" }] },
      ],
    },
    collector,
    signal: sig,
  });
  assert.ok(!okMulti.isError && okMulti.meta?.diffPatch && (okMulti.meta?.diffStat?.added ?? 0) >= 2 && okMulti.checkpointUpdate);
  assert.ok(readFileSync(alphaPath, "utf8").includes("return n + 2;"));
  assert.ok(readFileSync(betaPath, "utf8").includes("computeAlpha(n) * 3;"));

  const timeline: string[] = [];
  await Promise.all([
    withWorkspaceWriteLock(["b.ts", "a.ts"], async () => {
      timeline.push("s1");
      await sleep(30);
      timeline.push("e1");
    }),
    withWorkspaceWriteLock(["a.ts", "b.ts"], async () => {
      timeline.push("s2");
      await sleep(10);
      timeline.push("e2");
    }),
  ]);
  assert.deepEqual(timeline, ["s1", "e1", "s2", "e2"]);
});

test("5. browser_automate 端口防环绕、无头 Chrome CDP 交互、console.error 捕获与截图", { skip: requireHost("chrome") }, async () => {
  const html = `<!doctype html><html><body>
    <input id="name-in" placeholder="输入姓名" />
    <button id="go-btn">提交</button>
    <div id="out">waiting</div>
    <script>
      document.getElementById("go-btn").addEventListener("click", () => {
        const v = document.getElementById("name-in").value;
        document.getElementById("out").textContent = "HELLO:" + v;
        console.error("planted-ui-error");
      });
    </script>
  </body></html>`;

  const webServer = http.createServer((_req, res) => {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(html);
  });
  await new Promise<void>((resolveListen) => webServer.listen(0, "127.0.0.1", () => resolveListen()));
  const webPort = (webServer.address() as { port: number }).port;
  const sig = new AbortController().signal;

  try {
    await assert.rejects(
      () =>
        executeBrowserAutomateTool({
          sessionId: "sess-browser-test",
          workspaceRoot: wsDir,
          excludedLocalPorts: new Set([49999]),
          args: { action: "navigate", url: "http://127.0.0.1:49999/" },
          signal: sig,
        }),
      /内部服务端口/,
    );

    const nav = await executeBrowserAutomateTool({
      sessionId: "sess-browser-test",
      workspaceRoot: wsDir,
      excludedLocalPorts: new Set([49999]),
      args: { action: "navigate", url: `http://127.0.0.1:${webPort}/` },
      signal: sig,
    });
    assert.ok(!nav.isError && nav.output.includes("[1]") && nav.output.includes("[2]"), `navigate 应返回交互元素编号快照: ${nav.output}`);

    await executeBrowserAutomateTool({
      sessionId: "sess-browser-test",
      workspaceRoot: wsDir,
      args: { action: "fill", ref: 1, value: "VatraAgent" },
      signal: sig,
    });
    const clicked = await executeBrowserAutomateTool({
      sessionId: "sess-browser-test",
      workspaceRoot: wsDir,
      args: { action: "click", ref: 2 },
      signal: sig,
    });
    assert.ok(!clicked.isError && clicked.output.includes("HELLO:VatraAgent"));
    assert.ok(clicked.output.includes("planted-ui-error"), `应捕获 console.error: ${clicked.output}`);

    const ev = await executeBrowserAutomateTool({
      sessionId: "sess-browser-test",
      workspaceRoot: wsDir,
      args: { action: "evaluate", expression: "document.getElementById('out').textContent" },
      signal: sig,
    });
    assert.ok(!ev.isError && ev.output.includes("HELLO:VatraAgent"));

    const shot = await executeBrowserAutomateTool({
      sessionId: "sess-browser-test",
      workspaceRoot: wsDir,
      args: { action: "screenshot", outputPath: "stage12-shot.png" },
      signal: sig,
    });
    assert.ok(!shot.isError && shot.screenshotPath && existsSync(shot.screenshotPath));
    assert.ok(statSync(shot.screenshotPath!).size > 500);

    const closed = await executeBrowserAutomateTool({
      sessionId: "sess-browser-test",
      workspaceRoot: wsDir,
      args: { action: "close" },
      signal: sig,
    });
    assert.ok(!closed.isError);
  } finally {
    closeAllBrowserSessions();
    await new Promise<void>((r) => webServer.close(() => r()));
  }
});

test("6. fetchWithTransientRetry 在云端与本地 503 自动退避重试，显式 maxRetries: 0 时直通", async () => {
  let count = 0;
  const retryServer = http.createServer((_req, res) => {
    count += 1;
    if (count === 1) {
      res.writeHead(503, { "Retry-After": "0" });
      res.end("busy");
      return;
    }
    res.writeHead(200, { "Content-Type": "text/plain" });
    res.end("recovered");
  });
  await new Promise<void>((resolveListen) => retryServer.listen(0, "127.0.0.1", () => resolveListen()));
  const retryPort = (retryServer.address() as { port: number }).port;
  const sig = new AbortController().signal;

  try {
    const noRetryRes = await fetchWithTransientRetry(
      `http://127.0.0.1:${retryPort}/v1/chat`,
      {},
      { signal: sig, isLocal: true, maxRetries: 0 },
    );
    assert.equal(noRetryRes.status, 503);
    await noRetryRes.text();

    count = 0;
    const localRes = await fetchWithTransientRetry(`http://127.0.0.1:${retryPort}/v1/chat`, {}, { signal: sig, isLocal: true });
    assert.equal(localRes.status, 200);
    assert.equal(await localRes.text(), "recovered");
    assert.equal(count, 2);

    count = 0;
    const cloudRes = await fetchWithTransientRetry(`http://127.0.0.1:${retryPort}/v1/chat`, {}, { signal: sig, isLocal: false });
    assert.equal(cloudRes.status, 200);
    assert.equal(await cloudRes.text(), "recovered");
    assert.equal(count, 2);
  } finally {
    await new Promise<void>((r) => retryServer.close(() => r()));
  }
});
