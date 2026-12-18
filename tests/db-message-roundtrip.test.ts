import assert from "node:assert/strict";
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { VatraDatabase } from "../src/backend/db";
import { createChatMessage } from "../src/shared/chat-message";
import type { ChatMessage } from "../src/shared/protocol";
import { scratchPath } from "./helpers/scratch-dir";

const tmpRoot = scratchPath("test-db-roundtrip");

// 消息列由 db.ts 的单一行构造器生成；此测试保证 INSERT / UPDATE 后所有持久化字段原样读回。
test("消息 insert → update 往返：持久化字段完整读回，更新只改可变列", () => {
  mkdirSync(tmpRoot, { recursive: true });
  const db = new VatraDatabase({ dbPath: join(tmpRoot, "vatra.db") });
  try {
    const session = db.createSession({ id: "s1", title: "t", connectionId: "c1", modelId: "m1", reasoningEffort: "low" });
    const msg: ChatMessage = createChatMessage({
      id: "a1",
      sessionId: session.id,
      parentId: null,
      role: "assistant",
      content: "初稿",
      status: "streaming",
      quotedText: "引用",
      reasoningRaw: "想法",
      connectionId: "c1",
      modelId: "m1",
      reasoningEffort: "low",
      workflowMode: "default",
      artifactIds: ["art1"],
      feedback: "up",
      errorText: undefined,
    });
    db.insertMessage(msg);
    assert.equal(db.getMessage("a1")?.content, "初稿");
    assert.equal(db.getMessage("a1")?.quotedText, "引用");

    const updated: ChatMessage = {
      ...msg,
      content: "终稿",
      status: "error",
      errorText: "boom",
      steered: true,
      taskSteps: [{ id: "t1", title: "步骤", status: "done" }],
      updatedAt: msg.updatedAt + 1,
    };
    db.updateMessage(updated);
    const back = db.getMessage("a1")!;
    assert.equal(back.content, "终稿");
    assert.equal(back.status, "error");
    assert.equal(back.errorText, "boom");
    assert.equal(back.steered, true);
    assert.equal(back.reasoningRaw, "想法");
    assert.equal(back.quotedText, "引用");
    assert.deepEqual(back.artifactIds, ["art1"]);
    assert.equal(back.taskSteps?.[0]?.title, "步骤");
    assert.equal(back.modelId, "m1");
    assert.equal(back.createdAt, msg.createdAt);
    assert.equal(back.updatedAt, msg.updatedAt + 1);
  } finally {
    db.close();
    rmSync(tmpRoot, { recursive: true, force: true });
  }
});
