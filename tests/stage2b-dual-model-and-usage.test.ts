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
import { scratchPath } from "./helpers/scratch-dir";

const tmpRoot = scratchPath("test-stage2b");
const secrets = createMemorySecretStore();
let mockServer: http.Server;
let mockPort = 0;
let backend: StartedBackendServer;

interface MockReqLog {
  role: "planner" | "executor";
  model: string;
  system: string;
  toolNames: string[];
}
const mockLogs: MockReqLog[] = [];

before(async () => {
  mkdirSync(tmpRoot, { recursive: true });
  mockServer = http.createServer(async (req, res) => {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const bodyStr = Buffer.concat(chunks).toString("utf8");

    if (req.method === "GET" && url.pathname.endsWith("/models")) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ data: [{ id: "mock-model" }] }));
      return;
    }

    if (req.method === "POST" && url.pathname.endsWith("/v1/chat/completions")) {
      const body = JSON.parse(bodyStr) as Record<string, any>;
      const model = String(body.model ?? "");
      const msgs = body.messages as Array<Record<string, any>>;
      const system = String(msgs.find((m) => m.role === "system")?.content ?? "");
      const toolNames: string[] = Array.isArray(body.tools)
        ? body.tools.map((t: any) => String(t?.function?.name ?? ""))
        : [];
      const isPlanner = model.includes("planner");
      mockLogs.push({ role: isPlanner ? "planner" : "executor", model, system, toolNames });

      res.writeHead(200, { "Content-Type": "text/event-stream" });

      const last = msgs.at(-1)!;
      const lastUser = String(([...msgs].reverse().find((m) => m.role === "user")?.content ?? ""));

      if (isPlanner) {
        if (lastUser.includes("SIMPLE_GREETING")) {
          res.write(
            `data: ${JSON.stringify({
              choices: [{ delta: { reasoning_content: "纯问候无需方案。", content: "你好！我在，随时准备开始推导。" } }],
              usage: { prompt_tokens: 60, completion_tokens: 18, completion_tokens_details: { reasoning_tokens: 6 } },
            })}\n\n`,
          );
          res.write("data: [DONE]\n\n");
          res.end();
          return;
        }

        const isReplan = system.includes("重审再规划");
        if (last.role !== "tool" && !isReplan && lastUser.includes("COMPLEX_TASK")) {
          // 第 1 步先流出一段过渡文字 + 只读工具 read_file，测 resetContent 清理过渡文本
          res.write(
            `data: ${JSON.stringify({
              choices: [
                {
                  delta: {
                    reasoning_content: "先只读查阅 spec.txt。",
                    content: "过渡文本（移交后应自动清空）",
                    tool_calls: [
                      {
                        index: 0,
                        id: "plan_read_1",
                        type: "function",
                        function: { name: "read_file", arguments: JSON.stringify({ path: "spec.txt" }) },
                      },
                    ],
                  },
                },
              ],
              usage: { prompt_tokens: 120, completion_tokens: 28 },
            })}\n\n`,
          );
          res.write("data: [DONE]\n\n");
          res.end();
          return;
        }

        const planBody = isReplan
          ? "1. 根据执行阶段反馈改为写入 revised.md\n2. 写入新版校验结论"
          : "1. 已读取 spec.txt\n2. 请执行模型使用 write_file 写入 result.md";
        res.write(
          `data: ${JSON.stringify({
            choices: [
              {
                delta: {
                  reasoning_content: isReplan ? "收到退回，生成修订方案。" : "已掌握文件信息，整理方案移交。",
                  tool_calls: [
                    {
                      index: 0,
                      id: isReplan ? "exit_plan_2" : "exit_plan_1",
                      type: "function",
                      function: { name: "exit_plan_mode", arguments: JSON.stringify({ plan: planBody }) },
                    },
                  ],
                },
              },
            ],
            usage: { prompt_tokens: 180, completion_tokens: 45, prompt_cache_hit_tokens: 100 },
            timings: { predicted_n: 45, predicted_ms: 900, prompt_ms: 200 },
          })}\n\n`,
        );
        res.write("data: [DONE]\n\n");
        res.end();
        return;
      }

      // 执行模型逻辑
      if (last.role === "tool") {
        res.write(
          `data: ${JSON.stringify({
            choices: [
              {
                delta: {
                  content: system.includes("revised.md")
                    ? "已按修订方案完成 revised.md 写入。"
                    : "已按规划方案完成 result.md 写入。",
                },
              },
            ],
            usage: { prompt_tokens: 210, completion_tokens: 32, prompt_cache_hit_tokens: 150 },
            timings: { predicted_n: 32, predicted_ms: 640, prompt_ms: 150 },
          })}\n\n`,
        );
        res.write("data: [DONE]\n\n");
        res.end();
        return;
      }

      if (lastUser.includes("TRIGGER_REPLAN") && !system.includes("revised.md")) {
        res.write(
          `data: ${JSON.stringify({
            choices: [
              {
                delta: {
                  reasoning_content: "原方案目标文件冲突，请求重审。",
                  tool_calls: [
                    {
                      index: 0,
                      id: "replan_call_1",
                      type: "function",
                      function: {
                        name: "enter_plan_mode",
                        arguments: JSON.stringify({ reason: "原定 result.md 与现场需求冲突，建议改为 revised.md" }),
                      },
                    },
                  ],
                },
              },
            ],
            usage: { prompt_tokens: 140, completion_tokens: 24 },
          })}\n\n`,
        );
        res.write("data: [DONE]\n\n");
        res.end();
        return;
      }

      const targetPath = system.includes("revised.md") ? "revised.md" : "result.md";
      res.write(
        `data: ${JSON.stringify({
          choices: [
            {
              delta: {
                reasoning_content: "开始落地执行规划。",
                tool_calls: [
                  {
                    index: 0,
                    id: `exec_write_${targetPath}`,
                    type: "function",
                    function: {
                      name: "write_file",
                      arguments: JSON.stringify({
                        path: targetPath,
                        content: `# ${targetPath}\n由执行模型按方案写入\n`,
                      }),
                    },
                  },
                ],
              },
            },
          ],
          usage: { prompt_tokens: 190, completion_tokens: 36, prompt_cache_hit_tokens: 95 },
          timings: { predicted_n: 36, predicted_ms: 600, prompt_ms: 180 },
        })}\n\n`,
      );
      res.write("data: [DONE]\n\n");
      res.end();
      return;
    }

    res.writeHead(404);
    res.end();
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

test("1. 阶段 2 到阶段 2B SQLite 无损迁移与历史 Token 账本回填", () => {
  const legacyPath = join(tmpRoot, "legacy-stage2.db");
  const raw = new DatabaseSync(legacyPath);
  raw.exec(`
    CREATE TABLE settings (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      theme_mode TEXT NOT NULL,
      sidebar_collapsed INTEGER NOT NULL,
      sidebar_sort_mode TEXT NOT NULL,
      new_session_draft TEXT NOT NULL,
      default_permission_mode TEXT NOT NULL
    );
    INSERT INTO settings VALUES (1, 'dark', 0, 'project', '', 'sensitive');
    CREATE TABLE connections (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, preset_id TEXT NOT NULL, protocol TEXT NOT NULL,
      base_url TEXT NOT NULL, models_json TEXT NOT NULL, default_model_id TEXT NOT NULL,
      requires_api_key INTEGER NOT NULL, has_api_key INTEGER NOT NULL, is_local INTEGER NOT NULL,
      enabled INTEGER NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
    );
    INSERT INTO connections VALUES ('c_old', '历史连接', 'deepseek', 'openai-chat', 'https://api.example.com/v1', '[]', 'deepseek-chat', 1, 1, 0, 1, 100, 100);
    CREATE TABLE projects (id TEXT PRIMARY KEY, name TEXT NOT NULL, folder_path TEXT, collapsed INTEGER NOT NULL DEFAULT 0, sort_order INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
    CREATE TABLE sessions (
      id TEXT PRIMARY KEY, title TEXT NOT NULL, connection_id TEXT NOT NULL, model_id TEXT NOT NULL,
      reasoning_effort TEXT NOT NULL, project_id TEXT, permission_mode TEXT NOT NULL,
      workspace_dir TEXT, pinned INTEGER NOT NULL DEFAULT 0, sort_order INTEGER NOT NULL DEFAULT 0,
      draft_text TEXT NOT NULL DEFAULT '', active_leaf_id TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
    );
    INSERT INTO sessions VALUES ('s_old', '旧会话', 'c_old', 'deepseek-chat', 'medium', NULL, 'sensitive', NULL, 0, 0, '', 'm_old_a', 1000, 1000);
    CREATE TABLE messages (
      id TEXT PRIMARY KEY, session_id TEXT NOT NULL, parent_id TEXT, role TEXT NOT NULL,
      content TEXT NOT NULL, reasoning_raw TEXT, thinking_segments_json TEXT NOT NULL,
      tool_calls_json TEXT NOT NULL DEFAULT '[]', usage_json TEXT, connection_id TEXT,
      model_id TEXT, reasoning_effort TEXT, status TEXT NOT NULL, error_text TEXT,
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
    );
    INSERT INTO messages VALUES (
      'm_old_a', 's_old', NULL, 'assistant', '旧解答', NULL, '[]', '[]',
      '{"inputTokens":500,"outputTokens":120,"reasoningTokens":40,"cacheReadTokens":300,"cacheHitRate":0.6,"promptMs":100,"tokensPerSecond":31.5}',
      'c_old', 'deepseek-chat', 'medium', 'completed', NULL, ${Date.now() - 1000}, ${Date.now() - 1000}
    );
  `);
  raw.close();

  const migrated = new VatraDatabase({ dbPath: legacyPath });
  try {
    const settings = migrated.getSettings();
    assert.equal(settings.defaultDualModelEnabled, false);
    assert.equal(settings.defaultPlannerEffort, "high");

    const session = migrated.getSessionSummary("s_old", new Set())!;
    assert.equal(session.dualModelEnabled, false);
    assert.equal(session.plannerConnectionId, "c_old");
    assert.equal(session.executorModelId, "deepseek-flash");

    const analytics = migrated.queryUsageAnalytics("7d");
    assert.equal(analytics.totals.requests, 1);
    assert.equal(analytics.totals.inputTokens, 500);
    assert.equal(analytics.totals.outputTokens, 120);
    assert.equal(analytics.totals.reasoningTokens, 40);
    assert.equal(analytics.totals.cacheReadTokens, 300);
    assert.equal(analytics.byModel[0].connectionName, "历史连接");
    assert.equal(analytics.byModel[0].singleRequests, 1);
  } finally {
    migrated.close();
  }
});

test("2. 双模型 Plan-Execute 协同：只读勘察移交、简单问题直答与退回重审", async () => {
  const ctx = { db: backend.db, secrets, runs: backend.runs };
  const workDir = join(tmpRoot, "dual-work");
  mkdirSync(workDir, { recursive: true });
  writeFileSync(join(workDir, "spec.txt"), "项目目标参数：alpha=7", "utf8");

  const plannerSave = await dispatchRpc(ctx, "connections.save", {
    name: "规划集群",
    presetId: "deepseek",
    protocol: "openai-chat",
    baseUrl: `http://127.0.0.1:${mockPort}/v1`,
    models: [
      { id: "planner-think-pro", label: "Planner Pro", supportedEfforts: ["low", "high", "xhigh"] },
    ],
    defaultModelId: "planner-think-pro",
    requiresApiKey: true,
    apiKey: "sk-planner-test",
  });

  const executorSave = await dispatchRpc(ctx, "connections.save", {
    name: "执行集群",
    presetId: "openai",
    protocol: "openai-chat",
    baseUrl: `http://127.0.0.1:${mockPort}/v1`,
    models: [
      { id: "exec-fast-code", label: "Executor Fast", supportedEfforts: ["off", "low", "high"] },
    ],
    defaultModelId: "exec-fast-code",
    requiresApiKey: true,
    apiKey: "sk-executor-test",
  });

  // 在设置中配置默认双模协同
  const nextSettings = await dispatchRpc(ctx, "settings.update", {
    defaultDualModelEnabled: true,
    defaultPlannerConnectionId: plannerSave.connection.id,
    defaultPlannerModelId: "planner-think-pro",
    defaultPlannerEffort: "high",
    defaultExecutorConnectionId: executorSave.connection.id,
    defaultExecutorModelId: "exec-fast-code",
    defaultExecutorEffort: "low",
  });
  assert.equal(nextSettings.defaultDualModelEnabled, true);

  const created = await dispatchRpc(ctx, "sessions.create", {
    workspaceDir: workDir,
    permissionMode: "full",
  });
  assert.equal(created.summary.dualModelEnabled, true);
  assert.equal(created.summary.plannerModelId, "planner-think-pro");
  assert.equal(created.summary.executorModelId, "exec-fast-code");

  // 子场景 A：复杂任务（规划模型只读 read_file + exit_plan_mode 移交 -> 执行模型 write_file + 生成结果）
  mockLogs.length = 0;
  const eventsA: ChatStreamEvent[] = [];
  const endA = await waitRunEnd(created.summary.id, eventsA, () =>
    dispatchRpc(ctx, "chat.send", {
      sessionId: created.summary.id,
      content: "COMPLEX_TASK 请读 spec 并写出 result.md",
    }),
  );
  assert.equal(endA.type, "run.completed");

  const plannerLog = mockLogs.find((l) => l.role === "planner")!;
  const executorLog = mockLogs.find((l) => l.role === "executor")!;
  assert.ok(plannerLog.toolNames.includes("exit_plan_mode"));
  assert.ok(plannerLog.toolNames.includes("read_file"));
  assert.equal(plannerLog.toolNames.includes("write_file"), false, "规划阶段不得暴露写工具");
  assert.ok(executorLog.toolNames.includes("write_file"));
  assert.ok(executorLog.toolNames.includes("enter_plan_mode"));

  assert.ok(eventsA.some((e) => e.type === "plan.started"));
  const handoffEv = eventsA.find((e) => e.type === "plan.handoff");
  assert.ok(handoffEv && handoffEv.type === "plan.handoff");
  assert.equal(handoffEv.resetContent, true, "移交时应通知前端清除规划过渡文本");
  assert.ok(eventsA.some((e) => e.type === "plan.completed"));

  const detailA = await dispatchRpc(ctx, "sessions.get", { sessionId: created.summary.id });
  const assistantA = detailA.messages.at(-1)!;
  assert.equal(assistantA.content, "已按规划方案完成 result.md 写入。");
  assert.equal(assistantA.planHandoffs?.length, 1);
  assert.equal(assistantA.planHandoffs![0].status, "completed");
  assert.ok(existsSync(join(workDir, "result.md")));
  assert.match(readFileSync(join(workDir, "result.md"), "utf8"), /由执行模型按方案写入/u);

  // 子场景 B：简单寒暄（规划模型不调用 exit_plan_mode，直接完成，不调用执行模型）
  mockLogs.length = 0;
  const eventsB: ChatStreamEvent[] = [];
  const endB = await waitRunEnd(created.summary.id, eventsB, () =>
    dispatchRpc(ctx, "chat.send", {
      sessionId: created.summary.id,
      content: "SIMPLE_GREETING 你好呀",
    }),
  );
  assert.equal(endB.type, "run.completed");
  assert.equal(mockLogs.some((l) => l.role === "executor"), false, "简单问答不该多余调用执行模型");
  assert.equal(mockLogs.filter((l) => l.role === "planner").length, 1);

  // 子场景 C：执行模型调用 enter_plan_mode 退回规划重审，然后重新移交执行完成
  mockLogs.length = 0;
  const eventsC: ChatStreamEvent[] = [];
  const endC = await waitRunEnd(created.summary.id, eventsC, () =>
    dispatchRpc(ctx, "chat.send", {
      sessionId: created.summary.id,
      content: "TRIGGER_REPLAN 需要根据冲突重审方案",
    }),
  );
  assert.equal(endC.type, "run.completed");
  const detailC = await dispatchRpc(ctx, "sessions.get", { sessionId: created.summary.id });
  const assistantC = detailC.messages.at(-1)!;
  assert.equal(assistantC.planHandoffs?.length, 2, "重审流程应留下 2 条完整规划移交记录");
  assert.ok(assistantC.planHandoffs![1].replanReason?.includes("revised.md"));
  assert.ok(existsSync(join(workDir, "revised.md")));
  assert.equal(assistantC.content, "已按修订方案完成 revised.md 写入。");
});

test("3. usage.query 按时间窗口、模型与阶段精确聚合真实 Token 消耗", async () => {
  const ctx = { db: backend.db, secrets, runs: backend.runs };
  // 额外关闭双模开关并切换单模型跑 1 轮，验证 3 个 phase 都在统计内
  const list = backend.db.listSessions(new Set());
  const sess = list[0]!;
  await dispatchRpc(ctx, "sessions.updateModel", {
    sessionId: sess.id,
    dualModelEnabled: false,
    connectionId: sess.executorConnectionId,
    modelId: sess.executorModelId,
    reasoningEffort: "low",
  });
  const endSingle = await waitRunEnd(sess.id, [], () =>
    dispatchRpc(ctx, "chat.send", {
      sessionId: sess.id,
      content: "最后跑一次单模型验证",
    }),
  );
  assert.equal(endSingle.type, "run.completed");

  const stats7d = await dispatchRpc(ctx, "usage.query", { range: "7d" });
  const stats1d = await dispatchRpc(ctx, "usage.query", { range: "1d" });
  const statsAll = await dispatchRpc(ctx, "usage.query", { range: "all" });

  assert.equal(stats7d.buckets.length, 7);
  assert.equal(stats1d.buckets.length, 12);
  assert.ok(statsAll.totals.requests >= 9);
  assert.ok(statsAll.totals.totalTokens > 0);
  assert.ok(statsAll.totals.cacheHitRate !== null && statsAll.totals.cacheHitRate > 0);

  const plannerRow = stats7d.byModel.find((m) => m.modelId === "planner-think-pro")!;
  const executorRow = stats7d.byModel.find((m) => m.modelId === "exec-fast-code")!;
  assert.ok(plannerRow && plannerRow.planRequests >= 4);
  assert.equal(plannerRow.executeRequests, 0);
  assert.ok(executorRow && executorRow.executeRequests >= 5);
  assert.ok(executorRow.singleRequests >= 2);

  const planPhase = stats7d.byPhase.find((p) => p.phase === "plan")!;
  const execPhase = stats7d.byPhase.find((p) => p.phase === "execute")!;
  const singlePhase = stats7d.byPhase.find((p) => p.phase === "single")!;
  assert.equal(
    planPhase.totalTokens + execPhase.totalTokens + singlePhase.totalTokens,
    stats7d.totals.totalTokens,
  );

  // 设置中调整“规划与执行”开关或执行档位后，现有会话应实时同步生效
  await dispatchRpc(ctx, "settings.update", {
    defaultDualModelEnabled: true,
    defaultExecutorEffort: "high",
  });
  const synced = await dispatchRpc(ctx, "sessions.get", { sessionId: sess.id });
  assert.equal(synced.summary.dualModelEnabled, true);
  assert.equal(synced.summary.executorReasoningEffort, "high");
});

test("4. 自定义规划执行组合、自动化规则、外观字号与技能扫描契约闭环", async () => {
  const ctx = { db: backend.db, secrets, runs: backend.runs };
  const allConns = ctx.db.listConnections();
  const plannerConn = allConns.find((c) => c.models.some((m) => m.id === "planner-think-pro"))!;
  const execConn = allConns.find((c) => c.models.some((m) => m.id === "exec-fast-code"))!;
  assert.ok(plannerConn && execConn);

  // 创建并命名自定义组合并设为默认
  const savedComboRes = await dispatchRpc(ctx, "combos.save", {
    name: "深度教研双模",
    plannerConnectionId: plannerConn.id,
    plannerModelId: "planner-think-pro",
    plannerEffort: "high",
    executorConnectionId: execConn.id,
    executorModelId: "exec-fast-code",
    executorEffort: "medium",
    setAsDefault: true,
  });
  assert.equal(savedComboRes.combo.name, "深度教研双模");
  assert.equal(savedComboRes.settings.defaultComboId, savedComboRes.combo.id);

  // 改名已有组合应保留 ID 并同步列出
  const renamedRes = await dispatchRpc(ctx, "combos.save", {
    id: savedComboRes.combo.id,
    name: "高精度几何推演组",
    plannerConnectionId: plannerConn.id,
    plannerModelId: "planner-think-pro",
    plannerEffort: "xhigh",
    executorConnectionId: execConn.id,
    executorModelId: "exec-fast-code",
    executorEffort: "low",
  });
  assert.equal(renamedRes.combo.id, savedComboRes.combo.id);
  assert.equal(renamedRes.combo.name, "高精度几何推演组");

  // 用自定义组合创建会话并切换回单模型，再切回该组合
  const comboSession = await dispatchRpc(ctx, "sessions.create", {
    comboId: savedComboRes.combo.id,
    dualModelEnabled: true,
    permissionMode: "ask",
  });
  assert.equal(comboSession.summary.comboId, savedComboRes.combo.id);
  assert.equal(comboSession.summary.dualModelEnabled, true);
  assert.equal(comboSession.summary.plannerReasoningEffort, "xhigh");

  const updatedToSingle = await dispatchRpc(ctx, "sessions.updateModel", {
    sessionId: comboSession.summary.id,
    comboId: null,
    dualModelEnabled: false,
    connectionId: execConn.id,
    modelId: "exec-fast-code",
    reasoningEffort: "low",
  });
  assert.equal(updatedToSingle.comboId, null);
  assert.equal(updatedToSingle.dualModelEnabled, false);

  const backToCombo = await dispatchRpc(ctx, "sessions.updateModel", {
    sessionId: comboSession.summary.id,
    comboId: savedComboRes.combo.id,
    dualModelEnabled: true,
  });
  assert.equal(backToCombo.comboId, savedComboRes.combo.id);
  assert.equal(backToCombo.executorModelId, "exec-fast-code");

  // 删除组合后，引用会话的 comboId 应安全置空且 defaultComboId 清理
  const deletedComboRes = await dispatchRpc(ctx, "combos.delete", {
    id: savedComboRes.combo.id,
  });
  assert.equal(deletedComboRes.deletedId, savedComboRes.combo.id);
  assert.equal(deletedComboRes.settings.defaultComboId, null);
  const afterDelSession = await dispatchRpc(ctx, "sessions.get", { sessionId: comboSession.summary.id });
  assert.equal(afterDelSession.summary.comboId, null);

  // 自动化任务增改删与项目动态图标、字号档位持久化
  const autoSave = await dispatchRpc(ctx, "automations.save", {
    name: "每日错题讲义巡检",
    prompt: "检查最新试卷讲义中的排版与 LaTeX 分隔符问题",
    frequency: "daily",
    scheduleText: "每日 08:30",
    enabled: true,
  });
  assert.ok(autoSave.automations.some((a) => a.id === autoSave.automation.id && a.enabled));

  const autoDel = await dispatchRpc(ctx, "automations.delete", { id: autoSave.automation.id });
  assert.equal(autoDel.automations.some((a) => a.id === autoSave.automation.id), false);

  const styledSettings = await dispatchRpc(ctx, "settings.update", { fontScale: "comfortable" });
  assert.equal(styledSettings.fontScale, "comfortable");

  const proj = await dispatchRpc(ctx, "projects.create", {
    name: "线性代数专栏",
    iconKind: "math",
  });
  assert.equal(proj.iconKind, "math");
  const projCollapsed = await dispatchRpc(ctx, "projects.update", {
    projectId: proj.id,
    collapsed: true,
    iconKind: "code",
  });
  assert.equal(projCollapsed.collapsed, true);
  assert.equal(projCollapsed.iconKind, "code");

  // 技能与插件列表与 bootstrap 返回闭环
  const extRes = await dispatchRpc(ctx, "extensions.list", { workspaceDir: tmpRoot });
  assert.ok(Array.isArray(extRes.skills));
  const appleSkill = extRes.skills.find((s) => s.name === "apple-design");
  assert.ok(appleSkill, "应发现内置 apple-design 技能");
  assert.ok(appleSkill.description.includes("Apple HIG") && appleSkill.description !== ">");

  const boot = await dispatchRpc(ctx, "bootstrap.load", {});
  assert.ok(Array.isArray(boot.modelCombos));
  assert.ok(Array.isArray(boot.automations));
});

test("3. 混合双模型自定义组合（本机免密钥规划 + 云端密钥执行）严格隔离 API Key", async () => {
  const localAuthHeaders: string[] = [];
  const cloudAuthHeaders: string[] = [];

  const isolationServer = http.createServer(async (req, res) => {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    const auth = String(req.headers.authorization ?? "");
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const bodyStr = Buffer.concat(chunks).toString("utf8");

    if (url.pathname.startsWith("/local/")) {
      localAuthHeaders.push(auth);
      if (auth !== "Bearer local-qwen-only") {
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            error: {
              message: "invalid or missing API key",
              type: "invalid_request_error",
              code: "authentication_error",
            },
          }),
        );
        return;
      }
      if (req.method === "GET" && url.pathname.endsWith("/models")) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ data: [{ id: "qwen4-local-iso" }] }));
        return;
      }
      if (req.method === "POST" && url.pathname.endsWith("/chat/completions")) {
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.write(
          `data: ${JSON.stringify({
            choices: [
              {
                delta: {
                  reasoning_content: "本机只读规划就绪。",
                  tool_calls: [
                    {
                      index: 0,
                      id: "iso_exit_plan",
                      type: "function",
                      function: {
                        name: "exit_plan_mode",
                        arguments: JSON.stringify({ plan: "1. 交由云端模型直接解答" }),
                      },
                    },
                  ],
                },
              },
            ],
            usage: { prompt_tokens: 40, completion_tokens: 16 },
          })}\n\n`,
        );
        res.write("data: [DONE]\n\n");
        res.end();
        return;
      }
    }

    if (url.pathname.startsWith("/cloud/")) {
      cloudAuthHeaders.push(auth);
      if (auth !== "Bearer sk-cloud-exec-only") {
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: { message: "invalid cloud api key" } }));
        return;
      }
      if (req.method === "GET" && url.pathname.endsWith("/models")) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ data: [{ id: "deepseek-flash" }] }));
        return;
      }
      if (req.method === "POST" && url.pathname.endsWith("/chat/completions")) {
        const parsed = JSON.parse(bodyStr || "{}") as Record<string, unknown>;
        assert.equal(parsed.model, "deepseek-flash");
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.write(
          `data: ${JSON.stringify({
            choices: [{ delta: { reasoning_content: "云端确认无误。", content: "混合双模密钥隔离完成。" } }],
            usage: { prompt_tokens: 55, completion_tokens: 14 },
          })}\n\n`,
        );
        res.write("data: [DONE]\n\n");
        res.end();
        return;
      }
    }

    res.writeHead(404).end();
  });

  await new Promise<void>((resolve) => isolationServer.listen(0, "127.0.0.1", () => resolve()));
  const isoPort = (isolationServer.address() as { port: number }).port;

  try {
    const ctx = { db: backend.db, secrets, runs: backend.runs };
    const localPlanRes = await dispatchRpc(ctx, "connections.save", {
      name: "本机无Key规划",
      presetId: "local-qwen4",
      protocol: "openai-chat",
      baseUrl: `http://127.0.0.1:${isoPort}/local/v1`,
      models: [{ id: "qwen4-local-iso", label: "Qwen4 Local", supportedEfforts: ["off", "low", "high", "xhigh"] }],
      defaultModelId: "qwen4-local-iso",
      requiresApiKey: false,
      enabled: true,
    });
    const cloudExecRes = await dispatchRpc(ctx, "connections.save", {
      name: "云端有Key执行",
      presetId: "deepseek",
      protocol: "openai-chat",
      baseUrl: `http://127.0.0.1:${isoPort}/cloud/v1`,
      models: [{ id: "deepseek-flash", label: "DeepSeek Flash", supportedEfforts: ["off", "low", "high", "max"] }],
      defaultModelId: "deepseek-flash",
      requiresApiKey: true,
      enabled: true,
      apiKey: "sk-cloud-exec-only",
    });

    const comboRes = await dispatchRpc(ctx, "combos.save", {
      name: "本地规划+云端执行隔离测试",
      plannerConnectionId: localPlanRes.connection.id,
      plannerModelId: "qwen4-local-iso",
      plannerEffort: "xhigh",
      executorConnectionId: cloudExecRes.connection.id,
      executorModelId: "deepseek-flash",
      executorEffort: "max",
    });

    const sess = await dispatchRpc(ctx, "sessions.create", {
      comboId: comboRes.combo.id,
      dualModelEnabled: true,
      permissionMode: "ask",
    });

    const events: ChatStreamEvent[] = [];
    const terminal = await waitRunEnd(sess.summary.id, events, () =>
      dispatchRpc(ctx, "chat.send", {
        sessionId: sess.summary.id,
        content: "请简单测试混合双模协同是否成功",
      }),
    );

    assert.equal(terminal.type, "run.completed");
    assert.ok(localAuthHeaders.length >= 1);
    assert.ok(localAuthHeaders.every((h) => h === "Bearer local-qwen-only"));
    assert.ok(cloudAuthHeaders.length >= 1);
    assert.ok(cloudAuthHeaders.every((h) => h === "Bearer sk-cloud-exec-only"));
    assert.ok(terminal.type === "run.completed" && terminal.message.content.includes("混合双模密钥隔离完成"));
  } finally {
    await new Promise<void>((resolve) => isolationServer.close(() => resolve()));
  }
});
