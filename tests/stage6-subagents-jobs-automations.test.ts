import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, before, test } from "node:test";
import type { ChatStreamEvent } from "../src/shared/protocol";
import { VatraDatabase } from "../src/backend/db";
import { computeNextAutomationRun } from "../src/backend/db/row-mappers";
import { createMemorySecretStore } from "../src/backend/keychain";
import { dispatchRpc } from "../src/backend/rpc-router";
import type { RpcContext } from "../src/backend/rpc/context";
import { RunManager } from "../src/backend/run-manager";

import { requireHost } from "./helpers/host-capabilities";
import { scratchPath } from "./helpers/scratch-dir";
const tmpRoot = scratchPath("test-stage6");
const wsDir = join(tmpRoot, "workspace");
const projDir = join(tmpRoot, "auto-project");
const dbPath = join(tmpRoot, "vatra-stage6.db");

const secrets = createMemorySecretStore();
let db: VatraDatabase;
let runs: RunManager;
let ctx: RpcContext;
let mockServer: http.Server;
let mockPort = 0;

let activeChatInflight = 0;
let maxChatInflight = 0;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function resetInflightCounters() {
  activeChatInflight = 0;
  maxChatInflight = 0;
}

before(async () => {
  mkdirSync(wsDir, { recursive: true });
  mkdirSync(projDir, { recursive: true });

  mockServer = http.createServer(async (req, res) => {
    const reqUrl = new URL(req.url || "/", "http://127.0.0.1");
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const bodyStr = Buffer.concat(chunks).toString("utf8");

    if (req.method === "GET" && reqUrl.pathname.endsWith("/models")) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ data: [{ id: "mock-stage6-model" }] }));
      return;
    }

    if (req.method === "POST" && reqUrl.pathname.endsWith("/chat/completions")) {
      activeChatInflight += 1;
      if (activeChatInflight > maxChatInflight) {
        maxChatInflight = activeChatInflight;
      }
      try {
        const body = JSON.parse(bodyStr) as {
          messages: Array<Record<string, unknown>>;
        };
        const sysMsg = String(body.messages.find((m) => m.role === "system")?.content ?? "");
        const lastMsg = body.messages.at(-1)!;
        const lastUserText = [...body.messages].reverse().find((m) => m.role === "user")?.content ?? "";
        const promptStr = typeof lastUserText === "string" ? lastUserText : JSON.stringify(lastUserText);

        // 模拟网络推理耗时以稳定探测并发度
        await sleep(110);

        res.writeHead(200, { "Content-Type": "text/event-stream" });

        // 子智能体内部请求识别（通过 subagent-runner 注入的中文角色系统提示词）
        if (sysMsg.includes("Researcher")) {
          if (lastMsg.role !== "tool") {
            res.write(
              `data: ${JSON.stringify({
                choices: [
                  {
                    delta: {
                      tool_calls: [
                        {
                          index: 0,
                          id: `sub_res_${Date.now()}`,
                          type: "function",
                          function: {
                            name: "write_file",
                            arguments: JSON.stringify({ path: "illegal.txt", content: "bad" }),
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
                    content: `调研员只读拦截验证：${String(lastMsg.content ?? "")}`,
                  },
                },
              ],
              usage: { prompt_tokens: 80, completion_tokens: 24 },
            })}\n\n`,
          );
          res.write("data: [DONE]\n\n");
          res.end();
          return;
        }

        if (sysMsg.includes("Math Verifier")) {
          if (lastMsg.role !== "tool") {
            res.write(
              `data: ${JSON.stringify({
                choices: [
                  {
                    delta: {
                      tool_calls: [
                        {
                          index: 0,
                          id: `sub_math_${Date.now()}`,
                          type: "function",
                          function: {
                            name: "math_sympy_solve",
                            arguments: JSON.stringify({
                              operation: "derivative",
                              expression: "x^3 - 3*x",
                              variable: "x",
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
              choices: [
                {
                  delta: {
                    content: `数学验算员结果：${String(lastMsg.content ?? "")}`,
                  },
                },
              ],
              usage: { prompt_tokens: 90, completion_tokens: 30 },
            })}\n\n`,
          );
          res.write("data: [DONE]\n\n");
          res.end();
          return;
        }

        if (sysMsg.includes("Coder")) {
          if (lastMsg.role !== "tool") {
            res.write(
              `data: ${JSON.stringify({
                choices: [
                  {
                    delta: {
                      tool_calls: [
                        {
                          index: 0,
                          id: `sub_coder_${Date.now()}`,
                          type: "function",
                          function: {
                            name: "write_file",
                            arguments: JSON.stringify({
                              path: "subagent-output.md",
                              content: "# 子智能体编写产物\n已验证导数零点 x=±1。\n",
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
              choices: [
                {
                  delta: {
                    content: `编写员已处理文件操作：${String(lastMsg.content ?? "")}`,
                  },
                },
              ],
              usage: { prompt_tokens: 95, completion_tokens: 28 },
            })}\n\n`,
          );
          res.write("data: [DONE]\n\n");
          res.end();
          return;
        }

        if (promptStr.includes("SUBAGENT_CLOUD_PARALLEL")) {
          if (lastMsg.role !== "tool") {
            res.write(
              `data: ${JSON.stringify({
                choices: [
                  {
                    delta: {
                      reasoning_content: "使用多子智能体并行协同分工调研、验算并生成文件。",
                      tool_calls: [
                        {
                          index: 0,
                          id: "call_sub_cloud",
                          type: "function",
                          function: {
                            name: "delegate_subagents",
                            arguments: JSON.stringify({
                              mode: "parallel",
                              tasks: [
                                { role: "researcher", readOnly: true, title: "只读规范核查", prompt: "尝试核查工作区并确认只读隔离" },
                                { role: "math_verifier", title: "导数 SymPy 验算", prompt: "计算 x^3 - 3x 的导数" },
                                { role: "coder", title: "输出 Markdown 报告", prompt: "写入 subagent-output.md" },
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
          res.write(
            `data: ${JSON.stringify({
              choices: [{ delta: { content: `并行多子智能体已汇总：\n${String(lastMsg.content ?? "")}` } }],
              usage: { prompt_tokens: 180, completion_tokens: 45 },
            })}\n\n`,
          );
          res.write("data: [DONE]\n\n");
          res.end();
          return;
        }

        if (promptStr.includes("SUBAGENT_LOCAL_SERIAL")) {
          if (lastMsg.role !== "tool") {
            res.write(
              `data: ${JSON.stringify({
                choices: [
                  {
                    delta: {
                      tool_calls: [
                        {
                          index: 0,
                          id: "call_sub_local",
                          type: "function",
                          function: {
                            name: "delegate_subagents",
                            arguments: JSON.stringify({
                              mode: "parallel",
                              tasks: [
                                { role: "researcher", title: "槽位排队任务1", prompt: "第一次调研" },
                                { role: "math_verifier", title: "槽位排队任务2", prompt: "第二次 SymPy 求导" },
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
          res.write(
            `data: ${JSON.stringify({
              choices: [{ delta: { content: "本地单槽排队协同完成。" } }],
            })}\n\n`,
          );
          res.write("data: [DONE]\n\n");
          res.end();
          return;
        }

        if (promptStr.includes("PLAN_SUBAGENT_CODER_TEST")) {
          if (lastMsg.role !== "tool") {
            res.write(
              `data: ${JSON.stringify({
                choices: [
                  {
                    delta: {
                      tool_calls: [
                        {
                          index: 0,
                          id: "call_plan_sub",
                          type: "function",
                          function: {
                            name: "delegate_subagents",
                            arguments: JSON.stringify({
                              mode: "sequential",
                              tasks: [
                                { role: "coder", title: "计划态试图写入", prompt: "写文件" },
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
          res.write(
            `data: ${JSON.stringify({
              choices: [{ delta: { content: `计划阶段已拦截写盘：${String(lastMsg.content ?? "")}` } }],
            })}\n\n`,
          );
          res.write("data: [DONE]\n\n");
          res.end();
          return;
        }

        if (promptStr.includes("JOB_START_TEST")) {
          if (lastMsg.role !== "tool") {
            res.write(
              `data: ${JSON.stringify({
                choices: [
                  {
                    delta: {
                      tool_calls: [
                        {
                          index: 0,
                          id: "call_job_start_1",
                          type: "function",
                          function: {
                            name: "job_start",
                            arguments: JSON.stringify({
                              command: `node -e "console.log('JOB_ALIVE_6'); setInterval(() => {}, 1000)"`,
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
              choices: [{ delta: { content: `后台进程结果：${String(lastMsg.content ?? "")}` } }],
            })}\n\n`,
          );
          res.write("data: [DONE]\n\n");
          res.end();
          return;
        }

        if (promptStr.includes("定时自动化巡检任务") || promptStr.includes("AUTO_SUMMARY_CHECK")) {
          res.write(
            `data: ${JSON.stringify({
              choices: [{ delta: { content: "巡检完成：工程类型检查与讲义排版规范全部正常，未发现异常条目。" } }],
              usage: { prompt_tokens: 100, completion_tokens: 26 },
            })}\n\n`,
          );
          res.write("data: [DONE]\n\n");
          res.end();
          return;
        }

        if (promptStr.includes("HOLD_LOCAL_SLOT")) {
          await sleep(450);
          res.write(
            `data: ${JSON.stringify({
              choices: [{ delta: { content: "本地主对话占位已结束。" } }],
            })}\n\n`,
          );
          res.write("data: [DONE]\n\n");
          res.end();
          return;
        }

        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "ok" } }] })}\n\n`);
        res.write("data: [DONE]\n\n");
        res.end();
      } finally {
        activeChatInflight = Math.max(0, activeChatInflight - 1);
      }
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
  runs = new RunManager(db, secrets);
  ctx = { db, secrets, runs };
});

after(async () => {
  runs.dispose();
  db.close();
  await new Promise<void>((resolveClose) => mockServer.close(() => resolveClose()));
  rmSync(tmpRoot, { recursive: true, force: true });
});

test("1. 阶段 6 SQLite 旧库无损迁移与自动化周期推演、收件箱读写删", () => {
  const legacyDbPath = join(tmpRoot, "legacy-pre-s6.sqlite");
  const raw = new DatabaseSync(legacyDbPath);
  raw.exec(`
    CREATE TABLE automations (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      prompt TEXT NOT NULL,
      frequency TEXT NOT NULL DEFAULT 'daily',
      schedule_text TEXT NOT NULL DEFAULT '每天 09:00',
      project_id TEXT,
      enabled INTEGER NOT NULL DEFAULT 1,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE sessions (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      connection_id TEXT NOT NULL,
      model_id TEXT NOT NULL,
      reasoning_effort TEXT NOT NULL,
      active_leaf_id TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE messages (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      parent_id TEXT,
      role TEXT NOT NULL,
      content TEXT NOT NULL,
      reasoning_raw TEXT,
      thinking_segments_json TEXT NOT NULL DEFAULT '[]',
      tool_calls_json TEXT NOT NULL DEFAULT '[]',
      usage_json TEXT,
      connection_id TEXT,
      model_id TEXT,
      reasoning_effort TEXT,
      status TEXT NOT NULL DEFAULT 'completed',
      error_text TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    INSERT INTO automations VALUES ('a_old', '旧规则', '巡检', 'daily', '每天 09:00', NULL, 1, 1000, 1000);
  `);
  raw.close();

  const migrated = new VatraDatabase({ dbPath: legacyDbPath });
  try {
    const autos = migrated.listAutomations();
    assert.equal(autos.length, 1);
    assert.equal(autos[0].lastStatus, "idle");

    const now = new Date(2026, 11, 6, 8, 0, 0).getTime();
    const nextDaily = computeNextAutomationRun("daily", "每天 09:30", now);
    assert.ok(nextDaily > now && nextDaily - now <= 2 * 3600_000);
    const nextInterval = computeNextAutomationRun("interval", "每 15 分钟", now);
    assert.equal(nextInterval, now + 15 * 60_000);

    const savedAuto = migrated.upsertAutomation({
      id: "a_new",
      name: "新规则",
      prompt: "测试",
      frequency: "weekly",
      scheduleText: "每周五 14:30",
      projectId: null,
      enabled: true,
    });
    assert.ok(savedAuto.nextRunAt && savedAuto.nextRunAt > Date.now());

    migrated.insertAutomationRun({
      id: "ar_1",
      automationId: "a_new",
      automationName: "新规则",
      sessionId: null,
      projectId: null,
      status: "completed",
      summary: "摘要测试",
      unread: true,
      startedAt: Date.now(),
      completedAt: Date.now(),
    });
    assert.equal(migrated.listAutomationRuns().filter((r) => r.unread).length, 1);
    migrated.markAutomationRunsRead({ all: true });
    assert.equal(migrated.listAutomationRuns().filter((r) => r.unread).length, 0);
    assert.equal(migrated.deleteAutomationRun("ar_1"), true);
    assert.equal(migrated.listAutomationRuns().length, 0);
  } finally {
    migrated.close();
  }
});

test("2. delegate_subagents 云端并行 vs 本地单槽串行、/plan 只读隔离与 coder 检查点捕获", { skip: requireHost("sympy") }, async () => {
  const { connection: cloudConn } = await dispatchRpc(ctx, "connections.save", {
    name: "Mock S6 Cloud",
    presetId: "openai",
    protocol: "openai-chat",
    baseUrl: `http://127.0.0.1:${mockPort}/v1`,
    models: [{ id: "mock-stage6-model", label: "Mock S6 Cloud", supportedEfforts: ["off", "low"] }],
    defaultModelId: "mock-stage6-model",
    requiresApiKey: true,
    apiKey: "s6-cloud-key",
    enabled: true,
  });

  // Case A: 云端并行
  resetInflightCounters();
  const sessCloud = await dispatchRpc(ctx, "sessions.create", {
    connectionId: cloudConn.id,
    modelId: "mock-stage6-model",
    workspaceDir: wsDir,
    permissionMode: "full",
  });

  const subUpdates: string[] = [];
  const checkpointsCreated: string[] = [];
  const waitRun = (sid: string) =>
    new Promise<void>((resolve, reject) => {
      const off = runs.subscribe(sid, (ev: ChatStreamEvent) => {
        if (ev.type === "subagent.updated") subUpdates.push(`${ev.subagent.role}:${ev.subagent.status}`);
        else if (ev.type === "checkpoint.created" || ev.type === "checkpoint.updated") checkpointsCreated.push(ev.checkpoint.id);
        else if (ev.type === "run.completed") {
          off();
          resolve();
        } else if (ev.type === "run.error") {
          off();
          reject(new Error(ev.errorText));
        }
      });
    });

  const doneCloud = waitRun(sessCloud.summary.id);
  await dispatchRpc(ctx, "chat.send", {
    sessionId: sessCloud.summary.id,
    content: "SUBAGENT_CLOUD_PARALLEL 并行分发三个角色",
  });
  await doneCloud;

  assert.ok(maxChatInflight >= 2, `云端模型应真实并发执行子智能体，当前峰值并发=${maxChatInflight}`);
  const detailCloud = await dispatchRpc(ctx, "sessions.get", { sessionId: sessCloud.summary.id });
  const lastAssistant = detailCloud.messages.at(-1)!;
  assert.equal(lastAssistant.subagentRuns?.length, 3);
  const resRun = lastAssistant.subagentRuns?.find((r) => r.role === "researcher");
  const mathRun = lastAssistant.subagentRuns?.find((r) => r.role === "math_verifier");
  const coderRun = lastAssistant.subagentRuns?.find((r) => r.role === "coder");
  assert.ok(resRun?.outputSummary.includes("只读约束"), "明确要求只读的调研任务不得写入");
  assert.ok(mathRun?.outputSummary.includes("3*x**2 - 3") || mathRun?.outputSummary.includes("3\\cdot x^2 - 3") || mathRun?.outputSummary.includes("x**2"), "math_verifier 应返回 SymPy 求导结果");
  assert.equal(existsSync(join(wsDir, "subagent-output.md")), true);
  assert.ok(readFileSync(join(wsDir, "subagent-output.md"), "utf8").includes("子智能体编写产物"));
  assert.ok(checkpointsCreated.length >= 1 && detailCloud.checkpoints.length >= 1, "coder 写入必须纳入本轮可撤回检查点");
  assert.ok(subUpdates.some((s) => s === "coder:completed"));

  // Case B: 本地单槽连接强制顺序排队
  const { connection: localConn } = await dispatchRpc(ctx, "connections.save", {
    name: "Mock S6 Local",
    presetId: "local-qwen4",
    protocol: "openai-chat",
    baseUrl: `http://127.0.0.1:${mockPort}/v1`,
    models: [{ id: "mock-stage6-model", label: "Mock Local Slot", supportedEfforts: ["off", "low"] }],
    defaultModelId: "mock-stage6-model",
    requiresApiKey: false,
    enabled: true,
  });
  resetInflightCounters();
  const sessLocal = await dispatchRpc(ctx, "sessions.create", {
    connectionId: localConn.id,
    modelId: "mock-stage6-model",
    workspaceDir: wsDir,
    permissionMode: "full",
  });
  const doneLocal = waitRun(sessLocal.summary.id);
  await dispatchRpc(ctx, "chat.send", {
    sessionId: sessLocal.summary.id,
    content: "SUBAGENT_LOCAL_SERIAL 验证本地单槽顺序排队",
  });
  await doneLocal;
  assert.equal(maxChatInflight, 1, `本地单槽模型并发必须严格压平为 1（实际=${maxChatInflight}）`);

  // Case C: /plan 只读阶段阻断 coder 子智能体写盘
  const sessPlan = await dispatchRpc(ctx, "sessions.create", {
    connectionId: cloudConn.id,
    modelId: "mock-stage6-model",
    workspaceDir: wsDir,
    permissionMode: "full",
  });
  const donePlan = waitRun(sessPlan.summary.id);
  await dispatchRpc(ctx, "chat.send", {
    sessionId: sessPlan.summary.id,
    content: "/plan PLAN_SUBAGENT_CODER_TEST",
  });
  await donePlan;
  const detailPlan = await dispatchRpc(ctx, "sessions.get", { sessionId: sessPlan.summary.id });
  const planAssistant = detailPlan.messages.at(-1)!;
  assert.ok(
    planAssistant.subagentRuns?.[0]?.outputSummary.includes("只读约束"),
    "/plan 只读规划态中的 coder 子智能体同样必须被强制只读",
  );
});

test("3. 后台长时进程托管工具组 (job_start/output/kill)、进程组清理与权限审批网关", async () => {
  const { connection } = await dispatchRpc(ctx, "connections.save", {
    name: "Mock S6 Jobs",
    presetId: "openai",
    protocol: "openai-chat",
    baseUrl: `http://127.0.0.1:${mockPort}/v1`,
    models: [{ id: "mock-stage6-model", label: "Mock S6 Jobs", supportedEfforts: ["off", "low"] }],
    defaultModelId: "mock-stage6-model",
    requiresApiKey: true,
    apiKey: "s6-jobs-key",
    enabled: true,
  });

  // 在 ask 权限模式下请求审批，用户拒绝时不启动真实进程
  const sessAsk = await dispatchRpc(ctx, "sessions.create", {
    connectionId: connection.id,
    modelId: "mock-stage6-model",
    workspaceDir: wsDir,
    permissionMode: "ask",
  });
  let approvalReqId: string | null = null;
  const askDone = new Promise<void>((resolve, reject) => {
    const off = runs.subscribe(sessAsk.summary.id, (ev: ChatStreamEvent) => {
      if (ev.type === "tool.approval.requested") {
        approvalReqId = ev.approval.id;
        void dispatchRpc(ctx, "tools.respondApproval", {
          sessionId: sessAsk.summary.id,
          approvalId: ev.approval.id,
          decision: "deny",
        });
      } else if (ev.type === "run.completed") {
        off();
        resolve();
      } else if (ev.type === "run.error") {
        off();
        reject(new Error(ev.errorText));
      }
    });
  });
  await dispatchRpc(ctx, "chat.send", {
    sessionId: sessAsk.summary.id,
    content: "JOB_START_TEST",
  });
  await askDone;
  assert.ok(approvalReqId, "ask 权限模式下启动后台进程必须触发审批请求");
  assert.equal((await dispatchRpc(ctx, "jobs.list", { sessionId: sessAsk.summary.id })).jobs.length, 0);

  // 高危命令直接被安全策略硬拦截
  const blocked = runs.jobs.startJob({
    sessionId: sessAsk.summary.id,
    workspaceRoot: wsDir,
    command: "rm -rf /",
  });
  assert.equal(blocked.ok, false);

  // full 模式下启动真 Node 长驻子进程并验证输出与进程组彻底清理
  const sessFull = await dispatchRpc(ctx, "sessions.create", {
    connectionId: connection.id,
    modelId: "mock-stage6-model",
    workspaceDir: wsDir,
    permissionMode: "full",
  });
  const fullDone = new Promise<void>((resolve, reject) => {
    const off = runs.subscribe(sessFull.summary.id, (ev: ChatStreamEvent) => {
      if (ev.type === "run.completed") {
        off();
        resolve();
      } else if (ev.type === "run.error") {
        off();
        reject(new Error(ev.errorText));
      }
    });
  });
  await dispatchRpc(ctx, "chat.send", {
    sessionId: sessFull.summary.id,
    content: "JOB_START_TEST",
  });
  await fullDone;

  let foundJob: Awaited<ReturnType<typeof dispatchRpc<"jobs.list">>>["jobs"][number] | undefined;
  for (let i = 0; i < 20; i++) {
    const listRes = await dispatchRpc(ctx, "jobs.list", { sessionId: sessFull.summary.id });
    foundJob = listRes.jobs[0];
    if (foundJob && foundJob.outputTail.includes("JOB_ALIVE_6")) break;
    await sleep(60);
  }
  assert.ok(foundJob && foundJob.status === "running", "后台进程应正在运行");
  assert.ok(foundJob.outputTail.includes("JOB_ALIVE_6"), "应捕获到实时输出尾部");
  assert.ok(foundJob.pid && foundJob.pid > 0);

  const killRes = await dispatchRpc(ctx, "jobs.kill", { jobId: foundJob.id });
  assert.equal(killRes.ok, true);
  const killedJob = killRes.jobs.find((j) => j.id === foundJob!.id);
  assert.equal(killedJob?.status, "killed");

  // 确认 OS 进程组已彻底结束
  let alive = true;
  try {
    process.kill(foundJob.pid!, 0);
  } catch {
    alive = false;
  }
  assert.equal(alive, false, "jobs.kill 必须真实销毁 OS 进程");
});

test("4. 收件箱式定时自动化（立即试跑、到点触发、本地单槽忙时礼让与已读/删除闭环）", async () => {
  const project = await dispatchRpc(ctx, "projects.create", {
    name: "自动巡检项目",
    folderPath: projDir,
    iconKind: "book",
  });
  const { connection: cloudConn } = await dispatchRpc(ctx, "connections.save", {
    name: "Mock Auto Cloud",
    presetId: "openai",
    protocol: "openai-chat",
    baseUrl: `http://127.0.0.1:${mockPort}/v1`,
    models: [{ id: "mock-stage6-model", label: "Mock Auto", supportedEfforts: ["off", "low"] }],
    defaultModelId: "mock-stage6-model",
    requiresApiKey: true,
    apiKey: "s6-auto-key",
    enabled: true,
  });

  // 先建立关联到该项目的云端会话，确保自动化优先选中健康云端连接
  await dispatchRpc(ctx, "sessions.create", {
    connectionId: cloudConn.id,
    modelId: "mock-stage6-model",
    projectId: project.id,
    permissionMode: "full",
  });

  const { automation } = await dispatchRpc(ctx, "automations.save", {
    name: "每日讲义巡检",
    prompt: "AUTO_SUMMARY_CHECK 请检查项目进展并汇总",
    frequency: "daily",
    scheduleText: "每天 09:00",
    projectId: project.id,
    enabled: true,
  });
  assert.ok(automation.nextRunAt && automation.nextRunAt > Date.now());

  // 订阅全局 automation.updated 等待 runNow 后台跑完
  let completedRunId: string | null = null;
  const runCompleted = new Promise<void>((resolve) => {
    const off = runs.subscribe("*", (ev: ChatStreamEvent) => {
      if (ev.type === "automation.updated") {
        const doneItem = ev.automationRuns.find(
          (r) => r.automationId === automation.id && r.status === "completed",
        );
        if (doneItem) {
          completedRunId = doneItem.id;
          off();
          resolve();
        }
      }
    });
  });

  const runNowRes = await dispatchRpc(ctx, "automations.runNow", { id: automation.id });
  assert.ok(runNowRes.run.sessionId);
  assert.ok(
    runNowRes.sessions.some((s) => s.id === runNowRes.run.sessionId && s.title.includes("每日讲义巡检")),
  );
  await runCompleted;

  const boot1 = await dispatchRpc(ctx, "bootstrap.load", {});
  assert.ok(Array.isArray(boot1.automationRuns));
  assert.ok(Array.isArray(boot1.backgroundJobs));
  const finishedRun = boot1.automationRuns.find((r) => r.id === completedRunId);
  assert.ok(finishedRun && finishedRun.unread === true);
  assert.ok(finishedRun.summary.includes("巡检完成"));

  const markRes = await dispatchRpc(ctx, "automations.markRead", { runId: finishedRun.id });
  assert.equal(markRes.automationRuns.find((r) => r.id === finishedRun.id)?.unread, false);

  const delRes = await dispatchRpc(ctx, "automations.deleteRun", { runId: finishedRun.id });
  assert.equal(delRes.deletedId, finishedRun.id);

  // 验证本地单槽忙时定时任务礼让机制
  const localProj = await dispatchRpc(ctx, "projects.create", {
    name: "本地单槽项目",
    folderPath: wsDir,
  });
  const { connection: localConn } = await dispatchRpc(ctx, "connections.save", {
    name: "Mock Auto Local",
    presetId: "local-qwen4",
    protocol: "openai-chat",
    baseUrl: `http://127.0.0.1:${mockPort}/v1`,
    models: [{ id: "mock-stage6-model", label: "Mock Auto Local", supportedEfforts: ["off", "low"] }],
    defaultModelId: "mock-stage6-model",
    requiresApiKey: false,
    enabled: true,
  });
  const localSess = await dispatchRpc(ctx, "sessions.create", {
    connectionId: localConn.id,
    modelId: "mock-stage6-model",
    projectId: localProj.id,
    permissionMode: "full",
  });
  const localAuto = (
    await dispatchRpc(ctx, "automations.save", {
      name: "本地空闲巡检",
      prompt: "AUTO_SUMMARY_CHECK",
      frequency: "interval",
      scheduleText: "每 5 秒",
      projectId: localProj.id,
      enabled: true,
    })
  ).automation;

  const holdDone = new Promise<void>((resolve) => {
    const off = runs.subscribe(localSess.summary.id, (ev) => {
      if (ev.type === "run.completed" || ev.type === "run.error") {
        off();
        resolve();
      }
    });
  });
  await dispatchRpc(ctx, "chat.send", {
    sessionId: localSess.summary.id,
    content: "HOLD_LOCAL_SLOT",
  });

  // 当用户本地会话正占着单槽推理时，到点 tick 必须礼让顺延 (triggered === 0)
  const deferredCount = await runs.tickDueAutomations((localAuto.nextRunAt ?? Date.now()) + 1000);
  assert.equal(deferredCount, 0, "本地模型单槽占用期间定时巡检必须自动顺延不抢槽");
  await holdDone;

  // 本地槽位空闲后，再次 tick 应成功触发并等待收件箱落库完成
  const localAutoDone = new Promise<void>((resolve) => {
    const off = runs.subscribe("*", (ev: ChatStreamEvent) => {
      if (
        ev.type === "automation.updated" &&
        ev.automationRuns.some((r) => r.automationId === localAuto.id && r.status !== "running")
      ) {
        off();
        resolve();
      }
    });
  });
  const triggeredCount = await runs.tickDueAutomations((localAuto.nextRunAt ?? Date.now()) + 1000);
  assert.equal(triggeredCount, 1, "本地槽位释放后应补跑到期定时任务");
  await localAutoDone;
});
