import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { VATRA_APP_VERSION, type AgentStepRecord, type ChatStreamEvent } from "../src/shared/protocol";
import { VatraDatabase } from "../src/backend/db";
import { createMemorySecretStore } from "../src/backend/keychain";
import { dispatchRpc } from "../src/backend/rpc-router";
import { RunManager } from "../src/backend/run-manager";
import { compactContinuationSegmentsBatch } from "../src/backend/runtime/context-compactor";
import {
  looksLikeMidActionTransition,
  shouldNudgeEmptyAfterReasoning,
  shouldNudgeIncompleteSteps,
  type LinearContinuationSegment,
} from "../src/backend/runtime/step-checklist";
import { scratchPath } from "./helpers/scratch-dir";

const tmpRoot = scratchPath("test-stage16");
const dbPath = join(tmpRoot, "stage16.sqlite");
const wsDir = join(tmpRoot, "workspace");
const secrets = createMemorySecretStore();

let mockServer: http.Server;
let mockPort = 0;
let db: VatraDatabase;
let runs: RunManager;
let ctx: { db: VatraDatabase; secrets: ReturnType<typeof createMemorySecretStore>; runs: RunManager };

function waitRunTerminal(sid: string): Promise<ChatStreamEvent> {
  return new Promise((resolveDone, rejectDone) => {
    const off = runs.subscribe(sid, (ev: ChatStreamEvent) => {
      if (ev.type === "run.completed" || ev.type === "run.error" || ev.type === "run.stopped") {
        off();
        resolveDone(ev);
      }
    });
    setTimeout(() => {
      off();
      rejectDone(new Error("stage16 waitRunTerminal timeout"));
    }, 30_000).unref();
  });
}

before(async () => {
  mkdirSync(wsDir, { recursive: true });
  writeFileSync(join(wsDir, "sample.txt"), "Line 1\nLine 2 key fact\nLine 3 more info\nLine 4\n", "utf8");

  let recoveryStage = 0;
  mockServer = http.createServer(async (req, res) => {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const bodyStr = Buffer.concat(chunks).toString("utf8");

    if (req.method === "GET" && url.pathname.endsWith("/models")) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ data: [{ id: "mock-s16" }] }));
      return;
    }

    if (req.method === "POST" && url.pathname.endsWith("/v1/chat/completions")) {
      const body = JSON.parse(bodyStr) as {
        messages: Array<{ role: string; content?: unknown }>;
      };
      const allUserText = body.messages
        .filter((m) => m.role === "user")
        .map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content ?? "")))
        .join("\n");
      const lastMsg = body.messages[body.messages.length - 1];
      const lastUserText = typeof lastMsg?.content === "string" ? lastMsg.content : "";

      res.writeHead(200, { "Content-Type": "text/event-stream" });

      if (allUserText.includes("QWEN_XML_AND_RECOVERY_TEST")) {
        if (recoveryStage === 0) {
          recoveryStage = 1;
          res.write(
            `data: ${JSON.stringify({
              choices: [
                {
                  delta: {
                    content:
                      "先按 Qwen4 原生 XML 格式读取指定行：\n<tool_call>\n<function=read_file>\n<parameter=path>\nsample.txt\n</parameter>\n<parameter=startLine>\n2\n</parameter>\n<parameter=endLine>\n3\n</parameter>\n</function>\n</tool_call>",
                  },
                },
              ],
              usage: { prompt_tokens: 400, completion_tokens: 30 },
            })}\n\n`,
          );
          res.write("data: [DONE]\n\n");
          res.end();
          return;
        }

        if (recoveryStage === 1) {
          assert.equal(lastMsg?.role, "tool");
          assert.ok(String(lastMsg?.content ?? "").includes("Line 2 key fact"), "XML 解析的参数应准确传给 read_file");
          recoveryStage = 2;
          // 模拟只输出思考而未产出正文与工具 calls 的异常停顿
          res.write(
            `data: ${JSON.stringify({
              choices: [
                {
                  delta: {
                    reasoning_content: "已确认 sample.txt 第 2-3 行，接下来将写出整理后的结果文件 out.txt。",
                  },
                },
              ],
              usage: { prompt_tokens: 520, completion_tokens: 40 },
            })}\n\n`,
          );
          res.write("data: [DONE]\n\n");
          res.end();
          return;
        }

        if (recoveryStage === 2) {
          assert.ok(lastUserText.includes("仅输出了思考过程"), "应自动注入单思考空输出续推提示");
          recoveryStage = 3;
          // 模拟长写入被截断的未闭合 <tool_call>
          res.write(
            `data: ${JSON.stringify({
              choices: [
                {
                  delta: {
                    content:
                      "准备写入文件：\n<tool_call>\n<function=write_file>\n<parameter=path>\nout.txt\n</parameter>\n<parameter=content>\n未闭合被截断的正文...",
                  },
                },
              ],
              usage: { prompt_tokens: 580, completion_tokens: 45 },
            })}\n\n`,
          );
          res.write("data: [DONE]\n\n");
          res.end();
          return;
        }

        if (recoveryStage === 3) {
          assert.ok(lastUserText.includes("工具调用因单步输出过长被截断"), "应自动注入截断续推提示");
          recoveryStage = 4;
          res.write(
            `data: ${JSON.stringify({
              choices: [
                {
                  delta: {
                    tool_calls: [
                      {
                        index: 0,
                        id: "tc_s16_write",
                        type: "function",
                        function: {
                          name: "write_file",
                          arguments: JSON.stringify({ path: "out.txt", content: "v0.0.4 verified" }),
                        },
                      },
                    ],
                  },
                },
              ],
              usage: { prompt_tokens: 640, completion_tokens: 24 },
            })}\n\n`,
          );
          res.write("data: [DONE]\n\n");
          res.end();
          return;
        }

        res.write(
          `data: ${JSON.stringify({
            choices: [{ delta: { content: "全部 Qwen4 XML 兜底、单思考续推与截断恢复已完成。" } }],
            usage: { prompt_tokens: 720, completion_tokens: 18 },
          })}\n\n`,
        );
        res.write("data: [DONE]\n\n");
        res.end();
        return;
      }

      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "ok" } }] })}\n\n`);
      res.write("data: [DONE]\n\n");
      res.end();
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

after(async () => {
  runs.dispose();
  db.close();
  await new Promise<void>((r) => mockServer.close(() => r()));
  rmSync(tmpRoot, { recursive: true, force: true });
});

test("1. compactContinuationSegmentsBatch 保持低水位前缀恒定并在越线时浅克隆批压缩（零篡改原步骤）", () => {
  const mkStep = (idx: number, outLen: number, reasonLen: number): AgentStepRecord => ({
    stepIndex: idx,
    reasoning: "R".repeat(reasonLen),
    content: `Step ${idx}`,
    toolCalls: [
      {
        id: `tc_${idx}`,
        name: "run_command",
        argsJson: `{"command":"echo ${idx}"}`,
        output: `HEAD_${idx}_` + "X".repeat(outLen) + `_TAIL_${idx}`,
      },
    ],
  });

  const stepsSoFar: AgentStepRecord[] = [];
  const segments: LinearContinuationSegment[] = [];
  for (let i = 0; i < 10; i++) {
    const st = mkStep(i, 2400, 900);
    stepsSoFar.push(st);
    segments.push({ kind: "agent_step", step: st });
  }

  // 10 步累计 ~34_000 chars < 48_000 水位，完全不修改前缀引用
  const underRes = compactContinuationSegmentsBatch(segments);
  assert.equal(underRes.compacted, false);
  assert.equal((segments[0] as { kind: "agent_step"; step: AgentStepRecord }).step, stepsSoFar[0]);

  // 再追加 5 步重负载跨过 48_000 水位（15 步，保留最近 6 步）
  for (let i = 10; i < 15; i++) {
    const st = mkStep(i, 3200, 1200);
    stepsSoFar.push(st);
    segments.push({ kind: "agent_step", step: st });
  }
  const origStep0OutLen = stepsSoFar[0]!.toolCalls[0]!.output.length;
  const origStep0ReasonLen = stepsSoFar[0]!.reasoning!.length;

  const overRes = compactContinuationSegmentsBatch(segments);
  assert.equal(overRes.compacted, true);
  assert.equal(overRes.compactedReasoning, 9);
  assert.equal(overRes.compactedTools, 9);

  // 确认仅替换了 cloned segment，原始 stepsSoFar[0] 完整无损
  const seg0 = segments[0] as { kind: "agent_step"; step: AgentStepRecord };
  assert.notEqual(seg0.step, stepsSoFar[0]);
  assert.equal(seg0.step.reasoning, "");
  assert.ok(seg0.step.toolCalls[0]!.output.includes("早先步骤输出已批压缩"));
  assert.equal(stepsSoFar[0]!.toolCalls[0]!.output.length, origStep0OutLen);
  assert.equal(stepsSoFar[0]!.reasoning!.length, origStep0ReasonLen);

  // 最近 6 步保持原引用不变
  assert.equal((segments[14] as { kind: "agent_step"; step: AgentStepRecord }).step, stepsSoFar[14]);

  // 批压缩回落低水位后，下一小步不触发重复重写，守护 KV 缓存前缀稳定
  const st15 = mkStep(15, 200, 100);
  stepsSoFar.push(st15);
  segments.push({ kind: "agent_step", step: st15 });
  const afterRes = compactContinuationSegmentsBatch(segments);
  assert.equal(afterRes.compacted, false);
});

test("2. 含列表长段落过渡语、单思考空正文与 in_progress 末步防中断判定精准无误", () => {
  assert.equal(
    looksLikeMidActionTransition(
      "发现以下问题：\n- ①替代题选项未拆分\n- ②题干残留标签\n\n需把剥宏移到标签去除之前：",
    ),
    true,
    "前文有列表项且末段以冒号宣告下一步时，必须识别为过渡而非已完成",
  );
  assert.equal(
    looksLikeMidActionTransition("替代题选项已是独立干净字段。现需修复：先确认 IDX 3 的来源标签格式："),
    true,
  );
  assert.equal(
    looksLikeMidActionTransition("- 项目 A 已完成\n- 项目 B 已完成\n\n已完成全部整理，请看 [成卷.pdf](out.pdf)。"),
    false,
    "含明确交付链接与完成总结时不得误判为过渡语",
  );

  assert.equal(
    shouldNudgeEmptyAfterReasoning({
      isForcedSummary: false,
      nudgesUsed: 0,
      stepText: "",
      stepReasoning: "思考后需要调工具写入脚本...",
      hasPendingInteraction: false,
    }),
    true,
  );
  assert.equal(
    shouldNudgeEmptyAfterReasoning({
      isForcedSummary: false,
      nudgesUsed: 0,
      stepText: "最终回答如下",
      stepReasoning: "思考完了",
      hasPendingInteraction: false,
    }),
    false,
  );

  const mockStepsSoFar: AgentStepRecord[] = [
    { stepIndex: 0, content: "", toolCalls: [{ id: "u1", name: "update_steps", argsJson: "{}", output: "ok" }] },
  ];
  const inProgTasks = [
    { id: "s1", title: "Step 1", status: "done" as const },
    { id: "s2", title: "Step 2", status: "in_progress" as const },
  ];
  assert.equal(
    shouldNudgeIncompleteSteps({
      isForcedSummary: false,
      stepsSoFar: mockStepsSoFar,
      nudgesUsed: 0,
      taskSteps: inProgTasks,
      hasPendingInteraction: false,
      stepText: "",
    }),
    true,
    "最后一步仍为 in_progress 且正文为空时应继续督促",
  );
  assert.equal(
    shouldNudgeIncompleteSteps({
      isForcedSummary: false,
      stepsSoFar: mockStepsSoFar,
      nudgesUsed: 0,
      taskSteps: inProgTasks,
      hasPendingInteraction: false,
      stepText: "已完成分步求解！请看配图 ![导数示意图](plot-demo.png)。",
    }),
    false,
    "含明确交付结论与配图时不误打断",
  );
});

test("3. Qwen4 原生 <function=><parameter=> 兜底解析 + 单思考空正文与截断 <tool_call> 自动恢复", async () => {
  const conn = await dispatchRpc(ctx, "connections.save", {
    name: "Stage16 Qwen XML Mock",
    presetId: "openai",
    protocol: "openai-chat",
    baseUrl: `http://127.0.0.1:${mockPort}/v1`,
    models: [{ id: "mock-s16", label: "Mock S16", contextTokens: 65536, supportedEfforts: ["off", "low"] }],
    defaultModelId: "mock-s16",
    requiresApiKey: true,
    apiKey: "s16-key",
    enabled: true,
  });

  const sess = await dispatchRpc(ctx, "sessions.create", {
    connectionId: conn.connection.id,
    modelId: "mock-s16",
    workspaceDir: wsDir,
    permissionMode: "full",
  });

  const donePromise = waitRunTerminal(sess.summary.id);
  await dispatchRpc(ctx, "chat.send", {
    sessionId: sess.summary.id,
    content: "QWEN_XML_AND_RECOVERY_TEST 请读取 sample.txt 并写出 out.txt",
  });
  const ev = await donePromise;
  assert.equal(ev.type, "run.completed");

  assert.ok(existsSync(join(wsDir, "out.txt")), "截断恢复后 write_file 应成功落地 out.txt");
  assert.equal(readFileSync(join(wsDir, "out.txt"), "utf8"), "v0.0.4 verified");

  const detail = await dispatchRpc(ctx, "sessions.get", { sessionId: sess.summary.id });
  const assistant = detail.messages.find((m) => m.role === "assistant")!;
  assert.ok(assistant, "应持久化助手回复");
  assert.equal(assistant.content.includes("<tool_call>"), false, "最终正文不得残留未闭合或已提取的 <tool_call>");
  assert.ok(assistant.content.includes("截断恢复已完成"));
});

test("4. 版本一致性、DSH 限高滚窗、可收缩规划卡与容器防重叠 CSS 契约", () => {
  const pkg = JSON.parse(readFileSync(join(process.cwd(), "package.json"), "utf8")) as { version: string };
  assert.equal(pkg.version, "0.0.11");
  assert.equal(VATRA_APP_VERSION, "0.0.11");

  const prepareScript = readFileSync(join(process.cwd(), "scripts", "prepare-release.mjs"), "utf8");
  assert.ok(prepareScript.includes('expectedVersion = "0.0.11"'));

  const tokensCss = readFileSync(join(process.cwd(), "src", "renderer", "styles", "01-tokens-layout-chat.css"), "utf8");
  const composerCss = readFileSync(join(process.cwd(), "src", "renderer", "styles", "02-composer-trace-diff.css"), "utf8");
  const planCss = readFileSync(join(process.cwd(), "src", "renderer", "styles", "04-workbench-plan-ocr.css"), "utf8");
  const streamCss = readFileSync(join(process.cwd(), "src", "renderer", "styles", "06-turn-review-telemetry.css"), "utf8");
  const streamTsx = readFileSync(
    join(process.cwd(), "src", "renderer", "components", "chat", "InterleavedTurnStream.tsx"),
    "utf8",
  );
  const timelineTsx = readFileSync(
    join(process.cwd(), "src", "renderer", "components", "chat", "ToolCallsTimeline.tsx"),
    "utf8",
  );

  assert.ok(tokensCss.includes("--link-blue:") && tokensCss.includes("--diff-add-fg:"));
  assert.equal(tokensCss.includes("--live-red:"), false, "运行态不再使用刺眼红 Token");
  assert.equal(streamCss.includes("v-live-red-dot"), false, "运行态不再渲染红点");
  assert.ok(composerCss.includes("container-name: chat-stage;") && composerCss.includes("@container chat-stage (max-width: 860px)"));
  assert.ok(planCss.includes(".v-steps-collapse-head") && planCss.includes(".v-steps-panel"));
  // v0.0.8：思考不再集中在顶部方框里，而是按时间穿插进 Claude 式过程时间线（「思考了 N 秒」可折叠行）
  assert.ok(
    streamCss.includes(".v-thought-body") &&
      streamCss.includes(".v-tl-item") &&
      streamCss.includes(".v-live-run-header") &&
      streamCss.includes(".v-diff-add") &&
      streamCss.includes(".v-diff-del"),
  );
  assert.equal(streamCss.includes(".v-dsh-thought-viewport"), false, "旧的顶部思考方框样式应已移除");
  assert.ok(streamTsx.includes("ThoughtRow") && streamTsx.includes("LiveClockTicker") && streamTsx.includes("formatThoughtDuration"));
  assert.ok(streamTsx.indexOf("<TaskStepsBlock") > streamTsx.indexOf("processBlocks.map"), "规划卡应在实际调用处显示");
  assert.equal(timelineTsx.includes('className="v-steps-claude-row"'), true);
  assert.equal(timelineTsx.includes("data-tip={step.note"), false, "步骤行不应绑定会遮挡上方文本的悬浮黑框");
});
