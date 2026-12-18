import assert from "node:assert/strict";
import test from "node:test";
import {
  reduceActiveSessionOnEvent,
  reduceSessionListOnEvent,
  replaceSessionSummary,
  withSessionSummary,
} from "../src/renderer/state/session-stream-reducer";
import { createChatMessage } from "../src/shared/chat-message";
import { DEFAULT_APP_SETTINGS, type SessionDetail, type SessionSummary } from "../src/shared/protocol";

function summary(id: string, over: Partial<SessionSummary> = {}): SessionSummary {
  return {
    id,
    title: id,
    connectionId: DEFAULT_APP_SETTINGS.defaultPlannerConnectionId,
    modelId: DEFAULT_APP_SETTINGS.defaultPlannerModelId,
    reasoningEffort: "high",
    dualModelEnabled: false,
    comboId: null,
    plannerConnectionId: "c",
    plannerModelId: "m",
    plannerReasoningEffort: "high",
    executorConnectionId: "c",
    executorModelId: "m",
    executorReasoningEffort: "low",
    projectId: null,
    permissionMode: "ask",
    workflowMode: "default",
    goalState: null,
    artifactCount: 0,
    workspaceDir: null,
    effectiveWorkspaceDir: null,
    sandboxPath: null,
    sandboxBranch: null,
    sandboxBaseDir: null,
    pinned: false,
    sortOrder: 0,
    draftText: "草稿",
    activeLeafId: null,
    queuedCount: 0,
    hasInterrupted: false,
    isRunning: false,
    createdAt: 1,
    updatedAt: 1,
    ...over,
  };
}

function detail(id: string): SessionDetail {
  return {
    summary: summary(id),
    messages: [],
    allMessages: [],
    queuedMessages: [],
    checkpoints: [],
    artifacts: [],
    pendingApproval: null,
    pendingQuestion: null,
  };
}

test("会话列表归约：只改命中会话，无关事件保持同一引用", () => {
  const list = [summary("a"), summary("b")];
  const renamed = reduceSessionListOnEvent(list, { type: "session.renamed", sessionId: "b", title: "新标题" });
  assert.equal(renamed[0], list[0]);
  assert.equal(renamed[1]!.title, "新标题");

  const user = createChatMessage({ id: "u1", sessionId: "a", parentId: null, role: "user", content: "hi", status: "completed" });
  const asst = createChatMessage({ id: "m1", sessionId: "a", parentId: "u1", role: "assistant", content: "", status: "streaming" });
  const started = reduceSessionListOnEvent(list, {
    type: "run.started",
    sessionId: "a",
    runId: "r",
    userMessage: user,
    assistantMessage: asst,
    activeLeafId: "m1",
  });
  assert.deepEqual(
    { isRunning: started[0]!.isRunning, leaf: started[0]!.activeLeafId, draft: started[0]!.draftText },
    { isRunning: true, leaf: "m1", draft: "" },
  );

  const finished = { ...asst, status: "interrupted" as const, updatedAt: 99 };
  const stopped = reduceSessionListOnEvent(started, { type: "run.stopped", sessionId: "a", messageId: "m1", message: finished });
  assert.equal(stopped[0]!.isRunning, false);
  assert.equal(stopped[0]!.lastCompletedAt, 99);
  assert.equal(stopped[0]!.hasInterrupted, true);
  const errored = reduceSessionListOnEvent(started, { type: "run.error", sessionId: "a", messageId: "m1", message: finished } as never);
  assert.equal(errored[0]!.lastCompletedAt, undefined, "出错不记为完成");
});

test("会话详情归约：非本会话事件原样返回，运行开始与结束同步消息、运行态与待决交互", () => {
  const d = { ...detail("a"), pendingApproval: { id: "ap" } as SessionDetail["pendingApproval"] };
  assert.equal(reduceActiveSessionOnEvent(d, { type: "session.renamed", sessionId: "x", title: "t" }), d);
  assert.equal(reduceActiveSessionOnEvent(null, { type: "session.renamed", sessionId: "a", title: "t" }), null);

  const user = createChatMessage({ id: "u1", sessionId: "a", parentId: null, role: "user", content: "hi", status: "completed" });
  const asst = createChatMessage({ id: "m1", sessionId: "a", parentId: "u1", role: "assistant", content: "", status: "streaming" });
  const running = reduceActiveSessionOnEvent(d, {
    type: "run.started",
    sessionId: "a",
    runId: "r",
    userMessage: user,
    assistantMessage: asst,
    activeLeafId: "m1",
  })!;
  assert.equal(running.summary.isRunning, true);
  assert.equal(running.summary.activeLeafId, "m1");
  assert.deepEqual(running.messages.map((m) => m.id), ["u1", "m1"]);
  assert.equal(running.pendingApproval?.id, "ap");

  const done = reduceActiveSessionOnEvent(running, {
    type: "run.completed",
    sessionId: "a",
    messageId: "m1",
    message: { ...asst, content: "答", status: "completed", updatedAt: 7 },
  })!;
  assert.equal(done.summary.isRunning, false);
  assert.equal(done.summary.lastCompletedAt, 7);
  assert.equal(done.pendingApproval, null);
  assert.equal(done.messages.at(-1)!.content, "答");

  const resolvedOther = reduceActiveSessionOnEvent(running, { type: "tool.approval.resolved", sessionId: "a", approvalId: "zz" } as never);
  assert.equal(resolvedOther, running, "审批 id 不匹配时不改动");
});

test("RPC 返回摘要写回：仅替换同 id 会话，请求途中切换会话不串改", () => {
  const a = detail("a");
  const fresh = summary("a", { title: "新标题" });
  assert.equal(withSessionSummary(a, fresh)!.summary.title, "新标题");
  assert.equal(withSessionSummary(a, summary("b")), a, "已切到别的会话时保持不变");
  assert.equal(withSessionSummary(null, fresh), null);
  const list = [summary("a"), summary("b")];
  const next = replaceSessionSummary(list, fresh);
  assert.equal(next[0]!.title, "新标题");
  assert.equal(next[1], list[1]);
});
