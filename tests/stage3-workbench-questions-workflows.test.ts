import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, before, test } from "node:test";
import type { ChatStreamEvent } from "../src/shared/protocol";
import { VatraDatabase } from "../src/backend/db";
import { createMemorySecretStore } from "../src/backend/keychain";
import { dispatchRpc } from "../src/backend/rpc-router";
import { startVatraBackend, type StartedBackendServer } from "../src/backend/server";
import {
  compileMathExpression,
  findLevelCrossings,
  numericDerivative,
} from "../src/renderer/lib/math-expr";
import { scratchPath } from "./helpers/scratch-dir";

const tmpRoot = scratchPath("test-stage3");
const secrets = createMemorySecretStore();
let mockServer: http.Server;
let mockPort = 0;
let backend: StartedBackendServer;

interface RecordedStage3Request {
  model: string;
  system: string;
  toolNames: string[];
  lastRole: string;
  lastUser: string;
}
const reqLogs: RecordedStage3Request[] = [];

before(async () => {
  mkdirSync(tmpRoot, { recursive: true });
  mockServer = http.createServer(async (req, res) => {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const bodyStr = Buffer.concat(chunks).toString("utf8");

    if (req.method === "GET" && url.pathname.endsWith("/models")) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ data: [{ id: "mock-stage3-model" }] }));
      return;
    }

    if (req.method === "POST" && url.pathname.endsWith("/v1/chat/completions")) {
      const body = JSON.parse(bodyStr) as Record<string, any>;
      const model = String(body.model ?? "");
      const msgs = body.messages as Array<Record<string, any>>;
      const system = msgs
        .filter((m) => m.role === "system")
        .map((m) => String(m.content ?? ""))
        .join("\n");
      const toolNames: string[] = Array.isArray(body.tools)
        ? body.tools.map((t: any) => String(t?.function?.name ?? ""))
        : [];
      const last = msgs.at(-1)!;
      const lastUser = String([...msgs].reverse().find((m) => m.role === "user")?.content ?? "");
      reqLogs.push({ model, system, toolNames, lastRole: String(last.role), lastUser });

      res.writeHead(200, { "Content-Type": "text/event-stream" });

      // 场景 2：/grill-me 先呼问询卡 -> 收答后发布定稿 Markdown 至工作台
      if (lastUser.includes("GRILL_FLOW")) {
        if (last.role !== "tool") {
          res.write(
            `data: ${JSON.stringify({
              choices: [
                {
                  delta: {
                    reasoning_content: "先通过两道结构化选择题对齐需求边界。",
                    tool_calls: [
                      {
                        index: 0,
                        id: "ask_grill_1",
                        type: "function",
                        function: {
                          name: "ask_user_question",
                          arguments: JSON.stringify({
                            title: "讲义编制偏好对齐",
                            questions: [
                              {
                                id: "q_audience",
                                header: "目标年级",
                                question: "本次导数讲义主要面向哪一阶段？",
                                multiSelect: false,
                                options: [
                                  { id: "opt_review", label: "高三一轮压轴强化", recommended: true, description: "偏综合零点与极值点偏移" },
                                  { id: "opt_sync", label: "高二同步巩固" },
                                ],
                              },
                              {
                                id: "q_features",
                                header: "版式需求",
                                question: "希望包含哪些辅助交付模块？",
                                multiSelect: true,
                                options: [
                                  { id: "opt_ans", label: "师生双版对照" },
                                  { id: "opt_graph", label: "导数配图" },
                                ],
                              },
                            ],
                          }),
                        },
                      },
                    ],
                  },
                },
              ],
            })}\n\n`,
          );
          res.write("data: [DONE]\n\n");
          res.end();
          return;
        }

        const prevToolName = [...msgs].reverse().find((m) => m.role === "assistant" && Array.isArray(m.tool_calls))
          ?.tool_calls?.[0]?.function?.name;
        if (prevToolName === "ask_user_question") {
          res.write(
            `data: ${JSON.stringify({
              choices: [
                {
                  delta: {
                    reasoning_content: "收到确认结论，发布需求纪要。",
                    tool_calls: [
                      {
                        index: 0,
                        id: "pub_grill_art",
                        type: "function",
                        function: {
                          name: "publish_artifact",
                          arguments: JSON.stringify({
                            kind: "markdown",
                            title: "导数讲义需求定稿",
                            content: `# 导数讲义需求定稿\n\n用户确认结果：${String(last.content).slice(0, 300)}`,
                          }),
                        },
                      },
                    ],
                  },
                },
              ],
            })}\n\n`,
          );
          res.write("data: [DONE]\n\n");
          res.end();
          return;
        }

        res.write(
          `data: ${JSON.stringify({
            choices: [{ delta: { content: "已完成苏格拉底对齐，并将需求定稿同步到右侧工作台。" } }],
            usage: { prompt_tokens: 110, completion_tokens: 24 },
          })}\n\n`,
        );
        res.write("data: [DONE]\n\n");
        res.end();
        return;
      }

      // 场景 3：/plan 只读规划产物 -> plans.approve 批准后写文件
      if (system.includes("approved_plan")) {
        if (last.role !== "tool") {
          res.write(
            `data: ${JSON.stringify({
              choices: [
                {
                  delta: {
                    reasoning_content: "已获批准，按方案写入 module.ts。",
                    tool_calls: [
                      {
                        index: 0,
                        id: "write_mod_1",
                        type: "function",
                        function: {
                          name: "write_file",
                          arguments: JSON.stringify({
                            path: "src/module.ts",
                            content: "export const derivativeNote = 'verified';\n",
                          }),
                        },
                      },
                    ],
                  },
                },
              ],
            })}\n\n`,
          );
          res.write("data: [DONE]\n\n");
          res.end();
          return;
        }
        res.write(
          `data: ${JSON.stringify({
            choices: [{ delta: { content: "已严格按批准方案写入 `src/module.ts`。" } }],
            usage: { prompt_tokens: 140, completion_tokens: 22 },
          })}\n\n`,
        );
        res.write("data: [DONE]\n\n");
        res.end();
        return;
      }

      if (lastUser.includes("PLAN_FLOW")) {
        if (last.role !== "tool") {
          res.write(
            `data: ${JSON.stringify({
              choices: [
                {
                  delta: {
                    reasoning_content: "只读阶段整理分步执行方案并请求批准。",
                    tool_calls: [
                      {
                        index: 0,
                        id: "pub_plan_1",
                        type: "function",
                        function: {
                          name: "publish_artifact",
                          arguments: JSON.stringify({
                            kind: "plan",
                            title: "导数模块重构方案",
                            awaitApproval: true,
                            content: "1. 在 `src/module.ts` 中写出导数常量导出\n2. 核验编译结果",
                          }),
                        },
                      },
                    ],
                  },
                },
              ],
            })}\n\n`,
          );
          res.write("data: [DONE]\n\n");
          res.end();
          return;
        }
        res.write(
          `data: ${JSON.stringify({
            choices: [{ delta: { content: "已生成只读方案卡片，请在右侧工作台确认并点击批准执行。" } }],
            usage: { prompt_tokens: 95, completion_tokens: 19 },
          })}\n\n`,
        );
        res.write("data: [DONE]\n\n");
        res.end();
        return;
      }

      // 场景 4：/goal 多轮自动核验（第 1 轮标记未完成 -> RunManager 自动驱动第 2 轮达成 achieved）
      if (lastUser.includes("GOAL_FLOW")) {
        const isSecondIter = /第 2(?:\/\d+)? 轮/u.test(system);
        if (last.role !== "tool") {
          res.write(
            `data: ${JSON.stringify({
              choices: [
                {
                  delta: {
                    reasoning_content: isSecondIter ? "复核全部标准达标，标为 achieved。" : "登记初始标准并推进。",
                    tool_calls: [
                      {
                        index: 0,
                        id: isSecondIter ? "goal_upd_2" : "goal_upd_1",
                        type: "function",
                        function: {
                          name: "update_goal_state",
                          arguments: JSON.stringify(
                            isSecondIter
                              ? {
                                  objective: "GOAL_FLOW 完成公式校验",
                                  status: "achieved",
                                  summary: "两项标准均已通过复核",
                                  criteria: [
                                    { id: "c1", title: "分式上下结构", status: "passed", evidence: "KaTeX dfrac" },
                                    { id: "c2", title: "单测全过", status: "passed", evidence: "Stage 3 全部通过" },
                                  ],
                                }
                              : {
                                  objective: "GOAL_FLOW 完成公式校验",
                                  status: "active",
                                  criteria: [
                                    { id: "c1", title: "分式上下结构", status: "passed", evidence: "KaTeX dfrac" },
                                    { id: "c2", title: "单测全过", status: "in_progress" },
                                  ],
                                },
                          ),
                        },
                      },
                    ],
                  },
                },
              ],
            })}\n\n`,
          );
          res.write("data: [DONE]\n\n");
          res.end();
          return;
        }

        res.write(
          `data: ${JSON.stringify({
            choices: [
              {
                delta: {
                  content: isSecondIter ? "全部目标验收标准均已达成。" : "第 1 轮已核查分式，继续核验单测。",
                },
              },
            ],
            usage: { prompt_tokens: 80, completion_tokens: 16 },
          })}\n\n`,
        );
        res.write("data: [DONE]\n\n");
        res.end();
        return;
      }

      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "默认响应完成。" } }] })}\n\n`);
      res.write("data: [DONE]\n\n");
      res.end();
    }
  });

  await new Promise<void>((resolve) => {
    mockServer.listen(0, "127.0.0.1", () => {
      mockPort = (mockServer.address() as { port: number }).port;
      resolve();
    });
  });

  backend = await startVatraBackend({
    dataDir: join(tmpRoot, "app-data"),
    secrets,
  });
});

after(async () => {
  await backend?.close();
  await new Promise<void>((resolve) => mockServer?.close(() => resolve()));
  rmSync(tmpRoot, { recursive: true, force: true });
});

async function waitRunEnd(
  sessionId: string,
  events: ChatStreamEvent[],
  action: () => Promise<unknown>,
): Promise<ChatStreamEvent> {
  let doneResolver!: (ev: ChatStreamEvent) => void;
  const donePromise = new Promise<ChatStreamEvent>((r) => {
    doneResolver = r;
  });
  const unsub = backend.runs.subscribe(sessionId, (ev) => {
    events.push(ev);
    if (ev.type === "run.completed" || ev.type === "run.error" || ev.type === "run.stopped") {
      unsub();
      doneResolver(ev);
    }
  });
  await action();
  return donePromise;
}

test("1. 阶段 2B 到阶段 3 SQLite 无损迁移与零 eval 数学表达式解析器", async () => {
  const legacyPath = join(tmpRoot, "legacy-stage2b.db");
  const raw = new DatabaseSync(legacyPath);
  raw.exec(`
    CREATE TABLE settings (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      theme_mode TEXT NOT NULL,
      font_scale TEXT NOT NULL,
      sidebar_collapsed INTEGER NOT NULL,
      sidebar_sort_mode TEXT NOT NULL,
      new_session_draft TEXT NOT NULL,
      default_permission_mode TEXT NOT NULL
    );
    INSERT INTO settings VALUES (1, 'light', 'default', 0, 'project', '', 'ask');
    CREATE TABLE connections (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, preset_id TEXT NOT NULL, protocol TEXT NOT NULL,
      base_url TEXT NOT NULL, models_json TEXT NOT NULL, default_model_id TEXT NOT NULL,
      requires_api_key INTEGER NOT NULL, has_api_key INTEGER NOT NULL, is_local INTEGER NOT NULL,
      enabled INTEGER NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
    );
    INSERT INTO connections VALUES ('c_s2b', 'Stage2B连接', 'openai', 'openai-chat', 'https://api.example.com/v1', '[]', 'gpt-test', 1, 1, 0, 1, 100, 100);
    CREATE TABLE projects (id TEXT PRIMARY KEY, name TEXT NOT NULL, folder_path TEXT, collapsed INTEGER NOT NULL DEFAULT 0, sort_order INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
    CREATE TABLE sessions (
      id TEXT PRIMARY KEY, title TEXT NOT NULL, connection_id TEXT NOT NULL, model_id TEXT NOT NULL,
      reasoning_effort TEXT NOT NULL, project_id TEXT, permission_mode TEXT NOT NULL,
      workspace_dir TEXT, pinned INTEGER NOT NULL DEFAULT 0, sort_order INTEGER NOT NULL DEFAULT 0,
      draft_text TEXT NOT NULL DEFAULT '', active_leaf_id TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
    );
    INSERT INTO sessions VALUES ('sess_old', '历史会话', 'c_s2b', 'gpt-test', 'medium', NULL, 'ask', NULL, 0, 0, '', NULL, 1000, 1000);
    CREATE TABLE messages (
      id TEXT PRIMARY KEY, session_id TEXT NOT NULL, parent_id TEXT, role TEXT NOT NULL,
      content TEXT NOT NULL, reasoning_raw TEXT, thinking_segments_json TEXT NOT NULL,
      tool_calls_json TEXT NOT NULL DEFAULT '[]', usage_json TEXT, connection_id TEXT,
      model_id TEXT, reasoning_effort TEXT, status TEXT NOT NULL, error_text TEXT,
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
    );
  `);
  raw.close();

  const migrated = new VatraDatabase({ dbPath: legacyPath });
  try {
    const sum = migrated.getSessionSummary("sess_old", new Set())!;
    assert.equal(sum.workflowMode, "default");
    assert.equal(sum.goalState, null);
    assert.equal(sum.artifactCount, 0);

    const art = migrated.upsertArtifact({
      sessionId: "sess_old",
      kind: "latex",
      title: "导数测试公式",
      content: "f'(x)=\\frac{2}{x}+\\mathrm{e}^x-7",
    });
    assert.equal(migrated.listArtifacts("sess_old").length, 1);
    assert.equal(migrated.getSessionSummary("sess_old", new Set())!.artifactCount, 1);
    migrated.deleteArtifact("sess_old", art.id);
    assert.equal(migrated.listArtifacts("sess_old").length, 0);
  } finally {
    migrated.close();
  }

  // 零 eval 数学表达式解析器测试（隐式乘法、对数、求导、实根与错误提示）
  const mainCompiled = compileMathExpression("2*ln(x) + exp(x) - 7*x + 4");
  assert.equal(mainCompiled.error, null);
  assert.ok(mainCompiled.fn);
  const yAt1 = mainCompiled.fn!(1);
  assert.ok(Math.abs(yAt1 - (Math.E - 3)) < 1e-6);
  const derivAt1 = numericDerivative(mainCompiled.fn!, 1);
  assert.ok(Math.abs(derivAt1 - (2 + Math.E - 7)) < 1e-4);

  const roots = findLevelCrossings(mainCompiled.fn!, 0.08, 2.66, -0.25);
  assert.equal(roots.length, 3, `应检测到 3 个实根，实际：${roots.length}`);

  const implicit = compileMathExpression("2x(x-1)^2");
  assert.equal(implicit.error, null);
  assert.ok(Math.abs(implicit.fn!(3) - 2 * 3 * 4) < 1e-6);

  const paramCompiled = compileMathExpression("x^2 - k*x + 1");
  assert.equal(paramCompiled.error, null);
  assert.equal(findLevelCrossings(paramCompiled.fn!, -4, 4, 0, 2.5, "k").length, 2);

  const badCompiled = compileMathExpression("sin(x");
  assert.equal(badCompiled.fn, null);
  assert.ok(badCompiled.error);
});

test("2. Claude 式问询卡 + /grill-me 访谈澄清与右侧工作台产物发布", async () => {
  const ctx = { db: backend.db, secrets, runs: backend.runs };
  const conn = await dispatchRpc(ctx, "connections.save", {
    name: "Stage3测试连接",
    presetId: "openai",
    protocol: "openai-chat",
    baseUrl: `http://127.0.0.1:${mockPort}/v1`,
    models: [{ id: "mock-stage3-model", label: "Mock Stage3", supportedEfforts: ["off", "low", "high"] }],
    defaultModelId: "mock-stage3-model",
    requiresApiKey: true,
    apiKey: "sk-stage3-test",
  });

  const session = await dispatchRpc(ctx, "sessions.create", {
    connectionId: conn.connection.id,
    modelId: "mock-stage3-model",
    reasoningEffort: "low",
  });
  const sid = session.summary.id;

  reqLogs.length = 0;
  const events: ChatStreamEvent[] = [];
  let questionResponded = false;

  const unsub = backend.runs.subscribe(sid, (ev) => {
    events.push(ev);
    if (ev.type === "question.requested" && !questionResponded) {
      questionResponded = true;
      setTimeout(() => {
        const pending = dispatchRpc(ctx, "sessions.get", { sessionId: sid }).then((detail) => {
          assert.ok(detail.pendingQuestion, "sessions.get 应透出待回复问询卡");
          return dispatchRpc(ctx, "questions.respond", {
            sessionId: sid,
            questionRequestId: ev.question.id,
            answers: [
              { questionId: "q_audience", selectedOptionIds: ["opt_review"], customText: "重点突出极值点偏移" },
              { questionId: "q_features", selectedOptionIds: ["opt_ans", "opt_graph"] },
            ],
          });
        });
        void pending;
      }, 20);
    }
  });

  const endEv = await waitRunEnd(sid, events, () =>
    dispatchRpc(ctx, "chat.send", {
      sessionId: sid,
      content: "/grill-me GRILL_FLOW 设计一份高三导数专题讲义",
    }),
  );
  unsub();

  assert.equal(endEv.type, "run.completed");
  assert.ok(events.some((e) => e.type === "question.requested"));
  assert.ok(events.some((e) => e.type === "question.resolved"));
  assert.ok(events.some((e) => e.type === "artifact.upserted"));

  const detail = await dispatchRpc(ctx, "sessions.get", { sessionId: sid });
  assert.equal(detail.pendingQuestion, null);
  assert.equal(detail.summary.workflowMode, "default", "/grill-me 完成后应收敛回 default");
  assert.equal(detail.artifacts.length, 1);
  assert.equal(detail.artifacts[0].title, "导数讲义需求定稿");
  assert.match(detail.artifacts[0].content, /极值点偏移/u);

  const lastAssistant = detail.messages.at(-1)!;
  assert.equal(lastAssistant.questionRecords?.length, 1);
  assert.equal(lastAssistant.questionRecords![0].answers[0].customText, "重点突出极值点偏移");
  assert.ok(lastAssistant.artifactIds?.includes(detail.artifacts[0].id));
});

test("3. /plan 只读规划方案产出与 plans.approve 批准后执行落地", async () => {
  const ctx = { db: backend.db, secrets, runs: backend.runs };
  const workDir = join(tmpRoot, "plan-work");
  mkdirSync(workDir, { recursive: true });

  const conn = await dispatchRpc(ctx, "connections.save", {
    name: "Plan测试连接",
    presetId: "openai",
    protocol: "openai-chat",
    baseUrl: `http://127.0.0.1:${mockPort}/v1`,
    models: [{ id: "mock-stage3-model", label: "Mock Plan", supportedEfforts: ["low", "high"] }],
    defaultModelId: "mock-stage3-model",
    requiresApiKey: true,
    apiKey: "sk-plan-test",
  });

  const created = await dispatchRpc(ctx, "sessions.create", {
    connectionId: conn.connection.id,
    modelId: "mock-stage3-model",
    permissionMode: "full",
    workspaceDir: workDir,
  });
  const sid = created.summary.id;

  reqLogs.length = 0;
  const planEvents: ChatStreamEvent[] = [];
  const planEnd = await waitRunEnd(sid, planEvents, () =>
    dispatchRpc(ctx, "chat.send", {
      sessionId: sid,
      content: "/plan PLAN_FLOW 整理导数模块写入计划",
    }),
  );
  assert.equal(planEnd.type, "run.completed");

  const planReq = reqLogs[0];
  assert.ok(planReq.toolNames.includes("read_file"));
  assert.ok(planReq.toolNames.includes("publish_artifact"));
  assert.equal(planReq.toolNames.includes("write_file"), false, "/plan 阶段不得暴露写文件工具");
  assert.equal(planReq.toolNames.includes("run_command"), false, "/plan 阶段不得暴露命令工具");
  assert.equal(existsSync(join(workDir, "src", "module.ts")), false);

  const afterPlan = await dispatchRpc(ctx, "sessions.get", { sessionId: sid });
  const planArt = afterPlan.artifacts.find((a) => a.kind === "plan");
  assert.ok(planArt, "应产出 plan 类型工作台产物");
  assert.equal(planArt.meta.approvalStatus, "awaiting_approval");

  // 用户在右侧工作台点击「批准并开始执行」
  const execEvents: ChatStreamEvent[] = [];
  const execEnd = await waitRunEnd(sid, execEvents, () =>
    dispatchRpc(ctx, "plans.approve", {
      sessionId: sid,
      artifactId: planArt.id,
      note: "按方案写入文件",
    }),
  );
  assert.equal(execEnd.type, "run.completed");
  assert.ok(existsSync(join(workDir, "src", "module.ts")));
  assert.match(readFileSync(join(workDir, "src", "module.ts"), "utf8"), /derivativeNote/u);

  const afterExec = await dispatchRpc(ctx, "sessions.get", { sessionId: sid });
  const updatedPlanArt = afterExec.artifacts.find((a) => a.id === planArt.id)!;
  assert.equal(updatedPlanArt.meta.approvalStatus, "completed");
  assert.ok(afterExec.checkpoints.length >= 1);
});

test("4. /goal 目标清单进度条、自动多轮核验与工作台产物 CRUD", async () => {
  const ctx = { db: backend.db, secrets, runs: backend.runs };
  const conn = await dispatchRpc(ctx, "connections.save", {
    name: "Goal测试连接",
    presetId: "openai",
    protocol: "openai-chat",
    baseUrl: `http://127.0.0.1:${mockPort}/v1`,
    models: [{ id: "mock-stage3-model", label: "Mock Goal", supportedEfforts: ["low", "high"] }],
    defaultModelId: "mock-stage3-model",
    requiresApiKey: true,
    apiKey: "sk-goal-test",
  });

  const created = await dispatchRpc(ctx, "sessions.create", {
    connectionId: conn.connection.id,
    modelId: "mock-stage3-model",
  });
  const sid = created.summary.id;

  const events: ChatStreamEvent[] = [];
  const endEv = await waitRunEnd(sid, events, () =>
    dispatchRpc(ctx, "chat.send", {
      sessionId: sid,
      content: "/goal GOAL_FLOW 完成分式上下结构与全量核验",
    }),
  );
  assert.equal(endEv.type, "run.completed");

  const goalEvents = events.filter((e) => e.type === "goal.updated");
  assert.ok(goalEvents.length >= 3, "应至少触发初始/第2轮核验/达成/重置状态事件");

  const detail = await dispatchRpc(ctx, "sessions.get", { sessionId: sid });
  assert.ok(detail.summary.goalState);
  assert.equal(detail.summary.goalState.status, "achieved");
  assert.equal(detail.summary.goalState.currentIteration, 2);
  assert.equal(detail.summary.goalState.criteria.length, 2);
  assert.ok(detail.summary.goalState.criteria.every((c) => c.status === "passed"));
  assert.equal(detail.summary.workflowMode, "default");

  // 手动工作台保存 / 删除产物 & 清除目标横幅 RPC 校验
  const saved = await dispatchRpc(ctx, "artifacts.save", {
    sessionId: sid,
    kind: "math-canvas",
    title: "自定义函数曲线",
    content: "f(x) = x^3 - 3x",
    meta: {
      mathSpec: {
        expressions: [{ expr: "x^3 - 3*x", label: "f(x)" }],
        domain: [-2.5, 2.5],
        showDerivative: true,
      },
    },
  });
  assert.equal(saved.artifacts.length, 1);
  assert.equal(saved.summary.artifactCount, 1);

  const deleted = await dispatchRpc(ctx, "artifacts.delete", {
    sessionId: sid,
    artifactId: saved.artifact.id,
  });
  assert.equal(deleted.artifacts.length, 0);
  assert.equal(deleted.summary.artifactCount, 0);

  const cleared = await dispatchRpc(ctx, "sessions.updateWorkflow", {
    sessionId: sid,
    workflowMode: "default",
    clearGoal: true,
  });
  assert.equal(cleared.goalState, null);
});
