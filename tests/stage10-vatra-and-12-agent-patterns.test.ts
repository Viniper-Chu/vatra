import assert from "node:assert/strict";
import { mkdirSync, rmSync } from "node:fs";
import http from "node:http";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, before, test } from "node:test";
import type { ChatStreamEvent } from "../src/shared/protocol";
import { VatraDatabase } from "../src/backend/db";
import { createMemorySecretStore } from "../src/backend/keychain";
import { executeMemoryManageTool } from "../src/backend/memory-store";
import { VATRA_BASE_SYSTEM_PROMPT } from "../src/backend/providers/types";
import { dispatchRpc, type RpcContext } from "../src/backend/rpc-router";
import { RunManager } from "../src/backend/run-manager";
import { classifyTurnIntent } from "../src/backend/runtime/intent-router";
import { executePromptChainTool, executeEvaluateAndOptimizeTool } from "../src/backend/runtime/quality-loops";
import { startVatraBackend } from "../src/backend/server";
import { analyzeChecklistTransition, normalizeIncomingSteps } from "../src/backend/runtime/step-checklist";

const tmpRoot = join(process.cwd(), "开发维护", "运行残留", `test-stage10-${Date.now()}`);
const wsDir = join(tmpRoot, "workspace");
const dbPath = join(tmpRoot, "vatra-stage10.db");
const secrets = createMemorySecretStore();

let db: VatraDatabase;
let runs: RunManager;
let ctx: RpcContext;
let mockServer: http.Server;
let mockPort = 0;

let chainDraftAttempt = 0;
let evalRoundCounter = 0;
let workerFailOnce = true;
const capturedRouteGuides: string[] = [];

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function writeSse(res: http.ServerResponse, delta: Record<string, unknown>, usage?: { in: number; out: number }) {
  res.writeHead(200, { "Content-Type": "text/event-stream" });
  res.write(
    `data: ${JSON.stringify({
      choices: [{ delta }],
      ...(usage ? { usage: { prompt_tokens: usage.in, completion_tokens: usage.out } } : {}),
    })}\n\n`,
  );
  res.write("data: [DONE]\n\n");
  res.end();
}

before(async () => {
  mkdirSync(wsDir, { recursive: true });
  mockServer = http.createServer(async (req, res) => {
    const reqUrl = new URL(req.url || "/", "http://127.0.0.1");
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const bodyStr = Buffer.concat(chunks).toString("utf8");

    if (req.method === "GET" && reqUrl.pathname.endsWith("/models")) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ data: [{ id: "mock-vatra-model" }] }));
      return;
    }

    if (req.method === "POST" && reqUrl.pathname.endsWith("/chat/completions")) {
      const body = JSON.parse(bodyStr) as {
        messages: Array<Record<string, unknown>>;
        tools?: Array<Record<string, unknown>>;
      };
      const sysMsg = String(body.messages.find((m) => m.role === "system")?.content ?? "");
      const lastMsg = body.messages.at(-1)!;
      const userMsgs = body.messages.filter((m) => m.role === "user");
      const lastUser = String(userMsgs.at(-1)?.content ?? "");
      for (const um of userMsgs) {
        const txt = String(um.content ?? "");
        const m = /\[路由策略：[^\]]+\]/u.exec(txt);
        if (m) capturedRouteGuides.push(m[0]);
      }

      if (sysMsg.includes("Prompt Chaining")) {
        if (lastUser.includes("阶段 2")) {
          chainDraftAttempt += 1;
          if (chainDraftAttempt === 1) {
            writeSse(res, { content: "[STAGE_INVALID] 短" });
            return;
          }
          writeSse(res, { content: "已完成包含边界讨论的完整初稿，结论：$x = 2$。" });
          return;
        }
        writeSse(res, { content: "结构化阶段交付物：明确约束、核心方程与最终验证结果（完整无误）。" });
        return;
      }

      if (sysMsg.includes("独立") && sysMsg.includes("评估器")) {
        evalRoundCounter += 1;
        if (evalRoundCounter === 1) {
          writeSse(res, {
            content: JSON.stringify({
              passed: false,
              score: 64,
              issues: ["缺少正负区间完整讨论"],
              guidance: "补充导数变号区间",
            }),
          });
          return;
        }
        writeSse(res, {
          content: JSON.stringify({
            passed: true,
            score: 95,
            issues: [],
            guidance: "完全达标",
          }),
        });
        return;
      }

      if (sysMsg.includes("优化器") || sysMsg.includes("修改草稿")) {
        writeSse(res, { content: "优化后终稿：已补充正负区间与边界检验，结论严格成立。" });
        return;
      }

      if (sysMsg.includes("交叉审查员")) {
        writeSse(res, { content: "交叉审查通过：规划员方案与调研员代码位置高度一致，无冲突。" });
        return;
      }

      if (sysMsg.includes("Planner") || sysMsg.includes("Researcher") || sysMsg.includes("Reviewer")) {
        if (sysMsg.includes("Reviewer") && workerFailOnce) {
          workerFailOnce = false;
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: { message: "transient worker glitch" } }));
          return;
        }
        writeSse(res, { content: `${sysMsg.includes("Planner") ? "规划员结论" : sysMsg.includes("Reviewer") ? "审校员重试结论" : "调研员结论"}：已核查目标路径并汇总。` });
        return;
      }

      if (
        lastUser.includes("[系统路由结果校验]") &&
        lastUser.includes("math_doc_manage") &&
        lastUser.includes("office_document_tool")
      ) {
        const hasTools = Array.isArray(body.tools) && body.tools.some((t) => (t.function as { name?: string })?.name === "office_document_tool");
        if (hasTools && lastMsg.role !== "tool") {
          writeSse(res, {
            tool_calls: [
              {
                index: 0,
                id: "tc_reroute_doc_1",
                type: "function",
                function: {
                  name: "office_document_tool",
                  arguments: JSON.stringify({
                    action: "create_docx",
                    outputPath: "rerouted-handout.docx",
                    title: "重路由讲义",
                    sections: [{ heading: "导数极值", paragraphs: ["验证工具重派写入成功"] }],
                  }),
                },
              },
            ],
          });
          return;
        }
        writeSse(res, { content: "已完成文档路由后验补救并生成 `rerouted-handout.docx`。" });
        return;
      }

      if (lastUser.includes("REROUTE_DOC_TOOL_TEST")) {
        writeSse(res, { content: "初稿仅给出口头说明，尚未生成真实文件。" });
        return;
      }

      if (lastUser.includes("系统路由结果校验")) {
        writeSse(res, { content: "补全文档交付说明：已触发重路由并给出说明。" });
        return;
      }

      if (lastUser.includes("REROUTE_EMPTY_TEST")) {
        if (lastMsg.role !== "tool") {
          writeSse(res, {
            tool_calls: [
              {
                index: 0,
                id: "tc_list_1",
                type: "function",
                function: { name: "list_files", arguments: JSON.stringify({ maxDepth: 1 }) },
              },
            ],
          });
          return;
        }
        writeSse(res, { content: "" });
        return;
      }

      if (lastUser.includes("HITL_REVISE_TEST")) {
        if (lastMsg.role !== "tool") {
          writeSse(res, {
            tool_calls: [
              {
                index: 0,
                id: "tc_hitl_1",
                type: "function",
                function: { name: "write_file", arguments: JSON.stringify({ path: "draft.txt", content: "v1" }) },
              },
            ],
          });
          return;
        }
        const toolOut = String(lastMsg.content ?? "");
        if (toolOut.includes("修改方案")) {
          writeSse(res, { content: `已收到您的修改建议并停止原写入：${toolOut}` });
          return;
        }
        writeSse(res, { content: "执行完毕" });
        return;
      }

      if (lastUser.includes("REACT_AND_PLAN_TEST")) {
        const toolCount = body.messages.filter((m) => m.role === "tool").length;
        if (toolCount === 0) {
          writeSse(res, {
            reasoning_content: "先建立带前置依赖的计划表单",
            tool_calls: [
              {
                index: 0,
                id: "tc_plan_1",
                type: "function",
                function: {
                  name: "update_steps",
                  arguments: JSON.stringify({
                    steps: [
                      { id: "s1", title: "调研需求", status: "done" },
                      { id: "s2", title: "实现逻辑", status: "in_progress", dependsOn: ["s1"] },
                    ],
                  }),
                },
              },
            ],
          });
          return;
        }
        if (toolCount === 1) {
          writeSse(res, {
            reasoning_content: "反馈需要追加验证步骤，动态修订计划",
            tool_calls: [
              {
                index: 0,
                id: "tc_plan_2",
                type: "function",
                function: {
                  name: "update_steps",
                  arguments: JSON.stringify({
                    adjustmentReason: "发现边界条件需独立符号验算",
                    steps: [
                      { id: "s1", title: "调研需求", status: "done" },
                      { id: "s2", title: "实现逻辑", status: "done", dependsOn: ["s1"] },
                      { id: "s3", title: "符号核验", status: "done", dependsOn: ["s2"], note: "已补齐" },
                    ],
                  }),
                },
              },
            ],
          });
          return;
        }
        writeSse(res, { content: "已完成 ReAct 与动态规划修正闭环。" });
        return;
      }

      if (lastUser.includes("COLLAB_WAVE_TEST")) {
        const toolCount = body.messages.filter((m) => m.role === "tool").length;
        if (toolCount === 0) {
          writeSse(res, {
            tool_calls: [
              {
                index: 0,
                id: "tc_sub_w1",
                type: "function",
                function: {
                  name: "delegate_subagents",
                  arguments: JSON.stringify({
                    mode: "collaborative",
                    sharedContext: "项目采用严格 TS 与 Day-1 单一真源架构",
                    crossReview: true,
                    tasks: [
                      { role: "planner", title: "拆解模块边界", prompt: "梳理职责" },
                      { role: "reviewer", title: "交叉核查规范", prompt: "审查边界" },
                    ],
                  }),
                },
              },
            ],
          });
          return;
        }
        writeSse(res, { content: "多智能体第 1 波协作与交叉审查已完成。" });
        return;
      }

      writeSse(res, { content: "直出问答完成（无需额外工具）。" }, { in: 30, out: 12 });
    }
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

test("1. Vatra 身份人设、内置 vatra-* MCP 与旧 vatre SQLite 数据无损迁移", async () => {
  assert.ok(VATRA_BASE_SYSTEM_PROMPT.includes("你是 Vatra"));

  const legacyDir = join(tmpRoot, "legacy-data");
  mkdirSync(legacyDir, { recursive: true });
  const legacyDbFile = join(legacyDir, "vatre.sqlite");
  const raw = new DatabaseSync(legacyDbFile);
  raw.exec(`
    CREATE TABLE settings (
      id INTEGER PRIMARY KEY,
      theme_mode TEXT DEFAULT 'system',
      update_repo TEXT NOT NULL DEFAULT 'Viniper-Chu/vatre'
    );
    INSERT INTO settings (id, theme_mode, update_repo) VALUES (1, 'light', 'Viniper-Chu/vatre');
    CREATE TABLE mcp_servers (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      transport TEXT NOT NULL DEFAULT 'builtin',
      builtin_id TEXT,
      enabled INTEGER NOT NULL DEFAULT 1,
      tool_names_json TEXT NOT NULL DEFAULT '[]',
      updated_at INTEGER NOT NULL DEFAULT 0
    );
    INSERT INTO mcp_servers (id, name, description, transport, builtin_id, enabled, tool_names_json, updated_at)
    VALUES ('builtin-math-solver', 'vatre-math-solver (SymPy)', 'old', 'builtin', 'vatre-math-solver', 1, '["math_sympy_solve"]', 100);
  `);
  raw.close();

  const migratedServer = await startVatraBackend({ dataDir: legacyDir, secrets });
  try {
    assert.equal(migratedServer.db.getSettings().updateRepo, "Viniper-Chu/vatra");
    const solver = migratedServer.db.getMcpServer("builtin-math-solver");
    assert.equal(solver?.builtinId, "vatra-math-solver");
    assert.ok(solver?.name.startsWith("vatra-math-solver"));
  } finally {
    await migratedServer.close();
  }
});

test("2. 意图路由 (05 Routing) 与 Planning 前置依赖/动态调整 (03 Planning)", async () => {
  const mathRoute = classifyTurnIntent({
    userText: "求函数 $f(x)=x\\ln x$ 的极小值",
    hasBoundWorkspace: false,
    workflowMode: "default",
  });
  assert.equal(mathRoute.decision.kind, "math_reasoning");

  const clarifyRoute = classifyTurnIntent({
    userText: "帮我改一下",
    hasBoundWorkspace: true,
    workflowMode: "default",
  });
  assert.equal(clarifyRoute.decision.kind, "clarify_fallback");
  assert.ok(clarifyRoute.decision.confidence < 0.6);

  const prevSteps = normalizeIncomingSteps({
    steps: [
      { id: "s1", title: "分析需求", status: "in_progress" },
      { id: "s2", title: "编码实现", status: "in_progress", dependsOn: ["s1"] },
    ],
  });
  const transWarn = analyzeChecklistTransition(undefined, prevSteps);
  assert.ok(transWarn.dependencyWarnings.length === 1);

  const conn = await dispatchRpc(ctx, "connections.save", {
    name: "Vatra Mock",
    presetId: "openai",
    protocol: "openai-chat",
    baseUrl: `http://127.0.0.1:${mockPort}/v1`,
    models: [{ id: "mock-vatra-model", label: "MockVatra", supportedEfforts: ["low"] }],
    defaultModelId: "mock-vatra-model",
    requiresApiKey: false,
  });

  const sess = await dispatchRpc(ctx, "sessions.create", {
    connectionId: conn.connection.id,
    modelId: "mock-vatra-model",
    reasoningEffort: "low",
    workspaceDir: wsDir,
  });

  await dispatchRpc(ctx, "chat.send", {
    sessionId: sess.summary.id,
    content: "REACT_AND_PLAN_TEST 请按步骤核验",
  });
  while (runs.isRunning(sess.summary.id)) await sleep(20);

  const detail1 = await dispatchRpc(ctx, "sessions.get", { sessionId: sess.summary.id });
  const a1 = detail1.messages.at(-1)!;
  assert.ok((a1.agentSteps?.length ?? 0) >= 2, "应记录多轮 ReAct 步骤");
  assert.ok((a1.patternTrace?.planRevisions?.length ?? 0) >= 1, "应记录计划动态调整轨迹");
  assert.equal(a1.taskSteps?.at(-1)?.note, "已补齐");

  // 路由结果无效触发重路由标记（1. 仅返回文本补全）
  await dispatchRpc(ctx, "chat.send", {
    sessionId: sess.summary.id,
    content: "请生成一页 PDF REROUTE_EMPTY_TEST",
  });
  while (runs.isRunning(sess.summary.id)) await sleep(20);
  const detail2 = await dispatchRpc(ctx, "sessions.get", { sessionId: sess.summary.id });
  const a2 = detail2.messages.at(-1)!;
  assert.equal(a2.patternTrace?.route?.kind, "doc_publishing");
  assert.equal(a2.patternTrace?.route?.rerouted, true);
  assert.ok(a2.content.includes("补全"));

  // 2. [P1 & P2] 非 clarify_fallback 路由策略尾部注入 + 文档路由零工具后验重路由真正执行工具调用并保留前序正文分隔
  const docSess = await dispatchRpc(ctx, "sessions.create", {
    connectionId: conn.connection.id,
    modelId: "mock-vatra-model",
    reasoningEffort: "low",
    workspaceDir: wsDir,
    permissionMode: "auto",
  });
  await dispatchRpc(ctx, "chat.send", {
    sessionId: docSess.summary.id,
    content: "请导出讲义 DOCX REROUTE_DOC_TOOL_TEST",
  });
  while (runs.isRunning(docSess.summary.id)) await sleep(20);
  const docDetail = await dispatchRpc(ctx, "sessions.get", { sessionId: docSess.summary.id });
  const aDoc = docDetail.messages.at(-1)!;
  assert.equal(aDoc.patternTrace?.route?.kind, "doc_publishing");
  assert.equal(aDoc.patternTrace?.route?.rerouted, true);
  assert.ok(aDoc.toolCalls.some((tc) => tc.name === "office_document_tool" && tc.status === "completed"), "文档路由重派必须真实执行工具调用");
  assert.match(aDoc.content, /尚未生成真实文件.*\n\n.*rerouted-handout\.docx/s, "重路由前后正文之间应有双换行分隔且保留完整交付路径");
  assert.ok(capturedRouteGuides.includes("[路由策略：讲义与文档]"), "专业路由策略提示必须按尾部消息注入上下文");
});

test("3. 提示词链重试 (04)、独立评估器-优化器 (07/08)、记忆召回搜索去重 (11) 与协同黑板 (09/10)", async () => {
  const conn = db.listConnections().find((c) => c.name === "Vatra Mock")!;
  chainDraftAttempt = 0;
  evalRoundCounter = 0;

  const chainRes = await executePromptChainTool(
    {
      db,
      sessionId: "unit-loop",
      assistantMessageId: "unit-msg",
      phase: "single",
      connection: conn,
      modelId: "mock-vatra-model",
      signal: new AbortController().signal,
    },
    { goal: "导出核心边界与结论", sourceMaterial: "条件 a > 0" },
    () => undefined,
  );
  assert.equal(chainRes.stages.length, 3);
  assert.equal(chainRes.stages[1]?.attempts, 2, "阶段 2 校验失败后应自动重试一次");
  assert.equal(chainRes.stages[1]?.status, "passed");

  const qlRes = await executeEvaluateAndOptimizeTool(
    {
      db,
      sessionId: "unit-loop",
      assistantMessageId: "unit-msg",
      phase: "single",
      connection: conn,
      modelId: "mock-vatra-model",
      signal: new AbortController().signal,
    },
    {
      mode: "evaluator_optimizer",
      taskPrompt: "求解导数零点并讨论单调性",
      candidateDraft: "初稿结论 x=2",
      sympyCheckExpr: "diff(x*ln(x), x)",
      maxIterations: 2,
    },
    () => undefined,
  );
  assert.equal(qlRes.trace.status, "passed");
  assert.equal(qlRes.trace.rounds.length, 2, "第 1 轮未达标应触发优化器改写并在第 2 轮通过");
  assert.equal(qlRes.trace.rounds[1]?.score, 95);

  // 11 Memory：保存去重 + search 检索 + 相关性排序
  const save1 = executeMemoryManageTool({
    dataDir: db.dataDir,
    workspaceRoot: wsDir,
    args: {
      action: "save",
      scope: "project",
      type: "feedback",
      name: "排版数学规范",
      description: "统一使用标准分数",
      content: "所有正态分布与对数一律使用正体算子。",
    },
  });
  assert.equal(save1.savedTrace?.deduplicated, false);

  const save2 = executeMemoryManageTool({
    dataDir: db.dataDir,
    workspaceRoot: wsDir,
    args: {
      action: "save",
      scope: "project",
      type: "feedback",
      name: "排版数学规范",
      description: "更新去重版",
      content: "所有对数一律使用 \\ln，分式统一使用 \\frac。",
    },
  });
  assert.equal(save2.savedTrace?.deduplicated, true, "同名记忆再次写入应自动去重更新");

  const memSearch = executeMemoryManageTool({
    dataDir: db.dataDir,
    workspaceRoot: wsDir,
    args: { action: "search", query: "数学规范 对数" },
  });
  assert.match(memSearch.output, /排版数学规范/u);

  // 09 & 10 Multi-Agent：planner + reviewer 自动重试 + 共享上下文 + 交叉审查
  const sess = await dispatchRpc(ctx, "sessions.create", {
    connectionId: conn.id,
    modelId: "mock-vatra-model",
    reasoningEffort: "low",
    workspaceDir: wsDir,
  });
  workerFailOnce = true;
  await dispatchRpc(ctx, "chat.send", {
    sessionId: sess.summary.id,
    content: "COLLAB_WAVE_TEST 启动多角色协同与排版数学规范记忆召回",
  });
  while (runs.isRunning(sess.summary.id)) await sleep(20);

  const detail = await dispatchRpc(ctx, "sessions.get", { sessionId: sess.summary.id });
  const msg = detail.messages.at(-1)!;
  assert.ok(msg.subagentRuns?.some((r) => r.role === "planner"));
  assert.ok(msg.subagentRuns?.some((r) => r.role === "reviewer" && r.retried === true));
  assert.ok((msg.patternTrace?.multiAgent?.sharedBlackboard.length ?? 0) >= 2);
  assert.match(msg.patternTrace?.multiAgent?.crossReviewSummary ?? "", /交叉审查通过/);
  assert.ok((msg.patternTrace?.memory?.recalled.length ?? 0) >= 1, "应召回相关项目记忆");
});

test("4. Human-in-the-Loop (12) 三路人工审批（修改意见 revise 返回与超时自动终止）", async () => {
  const conn = db.listConnections().find((c) => c.name === "Vatra Mock")!;
  const sess = await dispatchRpc(ctx, "sessions.create", {
    connectionId: conn.id,
    modelId: "mock-vatra-model",
    reasoningEffort: "low",
    workspaceDir: wsDir,
    permissionMode: "ask",
  });

  const events: ChatStreamEvent[] = [];
  const unsub = runs.subscribe(sess.summary.id, (ev) => events.push(ev));

  try {
    await dispatchRpc(ctx, "chat.send", {
      sessionId: sess.summary.id,
      content: "HITL_REVISE_TEST 写入测试文件",
    });

    const deadline = Date.now() + 3000;
    while (!runs.getPendingApproval(sess.summary.id) && Date.now() < deadline) {
      await sleep(15);
    }
    const pending = runs.getPendingApproval(sess.summary.id);
    assert.ok(pending, "ask 模式下写入文件必须弹出人工审批卡");

    await dispatchRpc(ctx, "tools.respondApproval", {
      sessionId: sess.summary.id,
      approvalId: pending.id,
      decision: "revise",
      feedback: "请改为只输出文本不要创建 draft.txt",
    });

    while (runs.isRunning(sess.summary.id)) await sleep(20);

    const detail = await dispatchRpc(ctx, "sessions.get", { sessionId: sess.summary.id });
    const aMsg = detail.messages.at(-1)!;
    assert.equal(aMsg.patternTrace?.hitlDecisions?.[0]?.decision, "revise");
    assert.match(aMsg.content, /修改方案|只输出文本/);

    // 审批超时自动中止验证（RunManager 配置 approvalTimeoutMs = 120ms）
    const sess2 = await dispatchRpc(ctx, "sessions.create", {
      connectionId: conn.id,
      modelId: "mock-vatra-model",
      reasoningEffort: "low",
      workspaceDir: wsDir,
      permissionMode: "ask",
    });
    await dispatchRpc(ctx, "chat.send", {
      sessionId: sess2.summary.id,
      content: "HITL_REVISE_TEST 超时不操作",
    });
    while (runs.isRunning(sess2.summary.id)) await sleep(25);
    const detailTimeout = await dispatchRpc(ctx, "sessions.get", { sessionId: sess2.summary.id });
    const aTimeout = detailTimeout.messages.at(-1)!;
    assert.equal(aTimeout.patternTrace?.hitlDecisions?.[0]?.decision, "timeout");
  } finally {
    unsub();
  }
});
