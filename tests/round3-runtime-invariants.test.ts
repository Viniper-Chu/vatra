import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createChatMessage } from "../src/shared/chat-message";
import { MAX_RPC_BODY_BYTES } from "../src/shared/payload-limits";
import { startVatraBackend } from "../src/backend/server";
import { createMemorySecretStore } from "../src/backend/keychain";
import { toAnthropicMessages } from "../src/backend/providers/anthropic";
import { resolveHistoricalStepTrailingText } from "../src/backend/providers/types";
import { microcompactStaleToolOutputs } from "../src/backend/runtime/context-compactor";
import { UsageTally } from "../src/backend/runtime/model-step";
import { executeDualModelTurn } from "../src/backend/runtime/dual-model-turn";
import type { AgentStepRecord, ChatStreamEvent, ConnectionConfig } from "../src/shared/protocol";
import type { TurnModeRuntimeContext } from "../src/backend/runtime/runtime-helpers";

test("R3-4: 并发 startRun 被 claimingSessions 同步拦截，超限请求体返回标准 400 JSON", async () => {
  const dir = mkdtempSync(join(tmpdir(), "vatra-r3-4-"));
  const secrets = createMemorySecretStore();
  const backend = await startVatraBackend({ dataDir: dir, secrets });
  try {
    const conn = backend.db.listConnections()[0]!;
    await secrets.set(conn.id, "sk-test-concurrent");
    const session = backend.db.createSession({
      id: "sess_r34_concurrent",
      title: "并发互斥测试",
      connectionId: conn.id,
      modelId: conn.defaultModelId,
      reasoningEffort: "low",
    });

    // 模拟已进入第一个 await 前的占位阶段
    backend.runs.claimingSessions.add(session.id);
    assert.equal(backend.runs.isRunning(session.id), true);
    assert.ok(backend.runs.runningSessionIds().has(session.id));
    await assert.rejects(
      () => backend.runs.startRun(session.id, "第二次并发发送"),
      /正在生成中/u,
    );
    backend.runs.claimingSessions.delete(session.id);
    assert.equal(backend.runs.isRunning(session.id), false);

    // 超限 HTTP 请求体应收到 400 JSON 而不是连接被 reset
    const res = await new Promise<{ status: number; body: string }>((resolve, reject) => {
      const req = http.request(
        {
          hostname: "127.0.0.1",
          port: backend.port,
          path: "/rpc",
          method: "POST",
          headers: {
            Authorization: `Bearer ${backend.token}`,
            "Content-Type": "application/json",
          },
        },
        (resp) => {
          const chunks: Buffer[] = [];
          resp.on("data", (c: Buffer) => chunks.push(c));
          resp.on("end", () =>
            resolve({
              status: resp.statusCode ?? 0,
              body: Buffer.concat(chunks).toString("utf8"),
            }),
          );
        },
      );
      req.on("error", reject);
      req.write("x".repeat(MAX_RPC_BODY_BYTES + 1024));
      req.end();
    });
    assert.equal(res.status, 400);
    const parsed = JSON.parse(res.body) as { ok: boolean; error?: string };
    assert.equal(parsed.ok, false);
    assert.match(parsed.error ?? "", /RPC 请求体过大/u);
  } finally {
    await backend.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("R3-4: 历史工具结尾 assistant 消息自动闭合，microcompact 识别纯思考清理，UsageTally 包含思考估算", () => {
  const user1 = createChatMessage({ id: "u1", sessionId: "s", parentId: null, role: "user", content: "问 1", status: "completed" });
  const assistantToolEnd = createChatMessage({
    id: "a1",
    sessionId: "s",
    parentId: "u1",
    role: "assistant",
    content: "最终结论：已核验完毕。",
    agentSteps: [
      {
        stepIndex: 0,
        content: "先调用工具",
        toolCalls: [{ id: "tc1", name: "list_files", argsJson: "{}", output: "a.ts" }],
      },
    ],
    status: "completed",
  });
  const user2 = createChatMessage({ id: "u2", sessionId: "s", parentId: "a1", role: "user", content: "问 2", status: "completed" });

  assert.equal(resolveHistoricalStepTrailingText(assistantToolEnd), "最终结论：已核验完毕。");
  const anth = toAnthropicMessages([user1, assistantToolEnd, user2], true, false);
  // 期望 user1 -> assistant(tool_use) -> user(tool_result) -> assistant(闭合正文) -> user2
  assert.equal(anth.length, 5);
  assert.equal(anth[3]!.role, "assistant");
  assert.equal(anth[4]!.role, "user");

  // 仅有超长 reasoning（无超长 tool output）也应触发 microcompact
  const assistantReasonOnly = createChatMessage({
    id: "a_r",
    sessionId: "s",
    parentId: "u1",
    role: "assistant",
    content: "短答",
    reasoningRaw: "思".repeat(400),
    agentSteps: [
      {
        stepIndex: 0,
        reasoning: "长思考".repeat(100),
        content: "步",
        toolCalls: [{ id: "tc2", name: "list_files", argsJson: "{}", output: "short" }],
      },
    ],
    status: "completed",
  });
  const micro = microcompactStaleToolOutputs([user1, assistantReasonOnly, user2], 0);
  assert.equal(micro.compactedTools, 0);
  assert.ok(micro.compactedReasoning >= 2);
  assert.notEqual(micro.messages[1], assistantReasonOnly);
  assert.equal(micro.messages[1]!.reasoningRaw, undefined);
  assert.equal(micro.messages[1]!.agentSteps![0]!.reasoning, undefined);

  // UsageTally 缺失 outputTokens 时应计入估算 reasoningTokens
  const tally = new UsageTally();
  tally.addStep({ text: "abcd", reasoning: "x".repeat(40) });
  assert.ok(tally.reasoningTokens > 0);
  assert.ok(tally.outputTokens > tally.reasoningTokens);
});

test("R3-4: 双模型规划与执行阶段统一累加 agentSteps 不覆盖", async () => {
  const conn: ConnectionConfig = {
    id: "c1",
    name: "mock",
    presetId: "deepseek",
    protocol: "openai-chat",
    baseUrl: "https://example.com",
    models: [{ id: "m1", label: "M1", supportedEfforts: ["low", "high"] }],
    defaultModelId: "m1",
    requiresApiKey: false,
    hasApiKey: false,
    isLocal: false,
    enabled: true,
    createdAt: 0,
    updatedAt: 0,
  };
  const assistantMessage = createChatMessage({
    id: "a_dual",
    sessionId: "s_dual",
    parentId: "u_dual",
    role: "assistant",
    content: "",
    agentSteps: [],
    status: "streaming",
  });
  const events: ChatStreamEvent[] = [];
  let callCount = 0;
  const ctx = {
    db: {} as TurnModeRuntimeContext["db"],
    toolHost: {
      db: { listMcpServers: () => [] },
      emit: (ev: ChatStreamEvent) => events.push(ev),
    } as unknown as TurnModeRuntimeContext["toolHost"],
    runningSessionIds: () => new Set<string>(),
    pendingApprovals: new Map(),
    pendingQuestions: new Map(),
    emit: (ev: ChatStreamEvent) => events.push(ev),
    sessionId: "s_dual",
    session: {
      id: "s_dual",
      projectId: null,
      plannerModelId: "m1",
      plannerReasoningEffort: "high",
      executorModelId: "m1",
      executorReasoningEffort: "low",
    } as TurnModeRuntimeContext["session"],
    assistantMessage,
    agentCwd: tmpdir(),
    hasBoundWorkspace: false,
    boundWorkspaceRoot: null,
    workflowMode: "default",
    extraReadOnlyTools: [],
    extraAllTools: [],
    frozenHistory: [],
    lastUserContent: "测试双模型步骤累加",
    controller: new AbortController(),
    maybeFlush: () => undefined,
    resetSessionWorkflowToDefault: () => undefined,
    connection: conn,
    modelId: "m1",
    reasoningEffort: "low",
    plannerConnection: conn,
    executorConnection: conn,
    streamOneStep: async () => {
      callCount += 1;
      if (callCount === 1) {
        return {
          stepReasoning: "",
          stepText: "规划查看步骤",
          incomingToolCalls: [
            { id: "p_step", name: "update_steps" as const, argsJson: JSON.stringify({ steps: [{ title: "s1", status: "in_progress" }] }) },
            { id: "p_exit", name: "exit_plan_mode" as const, argsJson: JSON.stringify({ plan: "1. 执行" }) },
          ],
          finishReason: "tool_calls",
          stepRecordMeta: {},
        };
      }
      if (callCount === 2) {
        return {
          stepReasoning: "",
          stepText: "执行更新步骤",
          incomingToolCalls: [
            { id: "e_step", name: "update_steps" as const, argsJson: JSON.stringify({ steps: [{ title: "s1", status: "done" }] }) },
          ],
          finishReason: "tool_calls",
          stepRecordMeta: {},
        };
      }
      return {
        stepReasoning: "",
        stepText: "执行完成。",
        incomingToolCalls: [],
        finishReason: "stop",
        stepRecordMeta: {},
      };
    },
  } as unknown as TurnModeRuntimeContext;

  await executeDualModelTurn(ctx);
  const steps: AgentStepRecord[] = assistantMessage.agentSteps ?? [];
  assert.equal(steps.length, 3, `应累计规划 1 + 执行 1 + 终结 1 = 3 步，实际 ${steps.length}`);
  assert.deepEqual(steps.map((s) => s.stepIndex), [0, 1, 2]);
  assert.ok(steps[0]!.toolCalls.some((t) => t.name === "exit_plan_mode"));
  assert.ok(steps[1]!.toolCalls.some((t) => t.name === "update_steps"));
  assert.ok(events.some((e) => e.type === "trace.updated"));
});
