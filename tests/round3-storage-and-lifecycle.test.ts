import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createChatMessage } from "../src/shared/chat-message";
import { safeJsonParseArray } from "../src/shared/path-utils";
import { VatraDatabase } from "../src/backend/db";
import { rowToMessage } from "../src/backend/db/row-mappers";
import { buildMemoryContextPrompt, listMemoryEntriesForScope } from "../src/backend/memory-store";
import { saveWorkspaceRuleOrSkill } from "../src/backend/extensions-store";
import { createMemorySecretStore } from "../src/backend/keychain";
import { dispatchRpc } from "../src/backend/rpc-router";
import { RunManager } from "../src/backend/run-manager";

test("R3-5: safeJsonParseArray 兜底脏数据，记忆只读不写磁盘，规则原位写回 .vatra/rules.md", () => {
  assert.deepEqual(safeJsonParseArray("null"), []);
  assert.deepEqual(safeJsonParseArray("{}"), []);
  assert.deepEqual(safeJsonParseArray("not-json"), []);
  assert.deepEqual(safeJsonParseArray('[1,2]'), [1, 2]);

  const msg = rowToMessage({
    id: "m_dirty",
    session_id: "s1",
    parent_id: null,
    role: "assistant",
    content: "ok",
    referenced_files_json: "{}",
    attachments_json: "null",
    thinking_segments_json: "{}",
    tool_calls_json: "null",
    question_records_json: "{}",
    artifact_ids_json: "null",
    blind_verifications_json: "{}",
    subagent_runs_json: "null",
    agent_steps_json: "{}",
    status: "completed",
    steered: 0,
    created_at: 1,
    updated_at: 1,
  });
  assert.deepEqual(msg.referencedFiles, []);
  assert.deepEqual(msg.thinkingSegments, []);
  assert.deepEqual(msg.toolCalls, []);
  assert.equal(msg.agentSteps, undefined);

  const dir = mkdtempSync(join(tmpdir(), "vatra-r3-5-"));
  try {
    // 记忆只读列举与 buildMemoryContextPrompt 不得创建 MEMORY.md
    const globalMemDir = join(dir, "memory", "global");
    mkdirSync(globalMemDir, { recursive: true });
    writeFileSync(
      join(globalMemDir, "pref.md"),
      "---\nname: 偏好\ndescription: 测试只读\ntype: feedback\nupdatedAt: 1000\n---\n\n正文",
      "utf8",
    );
    const indexPath = join(globalMemDir, "MEMORY.md");
    assert.equal(existsSync(indexPath), false);
    const entries = listMemoryEntriesForScope({ dataDir: dir, scope: "global" });
    assert.equal(entries.length, 1);
    assert.equal(existsSync(indexPath), false, "listMemoryEntriesForScope 应保持纯只读");
    const built = buildMemoryContextPrompt({ dataDir: dir, workspaceRoot: null });
    assert.ok(built.prompt.includes("偏好"));
    assert.equal(existsSync(indexPath), false, "buildMemoryContextPrompt 应保持纯只读");

    // 规则原位保存 .vatra/rules.md
    const ws = join(dir, "ws");
    const db = new VatraDatabase({ dbPath: join(dir, "vatra.sqlite") });
    try {
      mkdirSync(join(ws, ".vatra"), { recursive: true });
      const rulesFile = join(ws, ".vatra", "rules.md");
      writeFileSync(rulesFile, "old rule", "utf8");
      const saved = saveWorkspaceRuleOrSkill({
        db,
        targetKind: "rule",
        workspaceDir: ws,
        content: "updated rule",
      });
      assert.equal(saved.filePath, rulesFile);
      assert.equal(readFileSync(rulesFile, "utf8"), "updated rule");
      assert.equal(existsSync(join(ws, "AGENT.md")), false);
    } finally {
      db.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("R3-5: sessions.delete 原子清理 unattended_sessions、后台任务与孤立托管附件", async () => {
  const dir = mkdtempSync(join(tmpdir(), "vatra-r3-5-del-"));
  const db = new VatraDatabase({ dbPath: join(dir, "vatra.sqlite") });
  const secrets = createMemorySecretStore();
  const runs = new RunManager(db, secrets);
  try {
    const conn = db.listConnections()[0]!;
    const s1 = db.createSession({
      id: "sess_del_1",
      title: "待删会话",
      connectionId: conn.id,
      modelId: conn.defaultModelId,
      reasoningEffort: "low",
    });
    const s2 = db.createSession({
      id: "sess_keep_2",
      title: "保留会话",
      connectionId: conn.id,
      modelId: conn.defaultModelId,
      reasoningEffort: "low",
    });
    db.markUnattendedSession(s1.id);
    assert.equal(db.isAutomationSession(s1.id), true);

    const attachDir = join(dir, "attachments");
    mkdirSync(attachDir, { recursive: true });
    const orphanAtt = join(attachDir, "orphan.png");
    const sharedAtt = join(attachDir, "shared.png");
    writeFileSync(orphanAtt, "o");
    writeFileSync(sharedAtt, "s");

    db.insertMessage(
      createChatMessage({
        id: "m_del",
        sessionId: s1.id,
        parentId: null,
        role: "user",
        content: "带附件",
        attachments: [
          { id: "a1", name: "orphan.png", mimeType: "image/png", kind: "image", sizeBytes: 1, storagePath: orphanAtt },
          { id: "a2", name: "shared.png", mimeType: "image/png", kind: "image", sizeBytes: 1, storagePath: sharedAtt },
        ],
        status: "completed",
      }),
    );
    db.insertMessage(
      createChatMessage({
        id: "m_keep",
        sessionId: s2.id,
        parentId: null,
        role: "user",
        content: "共享附件",
        attachments: [
          { id: "a3", name: "shared.png", mimeType: "image/png", kind: "image", sizeBytes: 1, storagePath: sharedAtt },
        ],
        status: "completed",
      }),
    );

    const started = runs.jobs.startJob({
      sessionId: s1.id,
      workspaceRoot: dir,
      command: "sleep 30",
    });
    assert.equal(started.ok, true);
    assert.equal(runs.jobs.listJobs(s1.id).length, 1);

    await dispatchRpc({ db, secrets, runs }, "sessions.delete", { sessionId: s1.id });

    assert.equal(db.isAutomationSession(s1.id), false);
    assert.equal(runs.jobs.listJobs(s1.id).length, 0);
    assert.equal(existsSync(orphanAtt), false, "孤立托管附件应随会话删除回收");
    assert.equal(existsSync(sharedAtt), true, "被其它会话共享引用的附件应保留");

    // 验证 deleteProject 同步置空 automations.project_id
    const proj = db.createProject({ id: "proj_r35", name: "P" });
    db.upsertAutomation({
      id: "auto_r35",
      name: "A",
      prompt: "hi",
      frequency: "daily",
      scheduleText: "每天 09:00",
      projectId: proj.id,
      enabled: false,
    });
    db.deleteProject(proj.id);
    assert.equal(db.getAutomation("auto_r35")?.projectId, null);
  } finally {
    runs.dispose();
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("R3-10: updateSettings 开启默认组合时展开模型列到 sessions，关闭时清空 combo_id", () => {
  const dir = mkdtempSync(join(tmpdir(), "vatra-r3-10-combo-"));
  const db = new VatraDatabase({ dbPath: join(dir, "vatra.sqlite") });
  try {
    const conn = db.listConnections()[0]!;
    db.upsertModelCombo({
      id: "combo_r3_10",
      name: "测试组合",
      plannerConnectionId: conn.id,
      plannerModelId: "planner-model-x",
      plannerEffort: "high",
      executorConnectionId: conn.id,
      executorModelId: "executor-model-y",
      executorEffort: "medium",
    });
    const sess = db.createSession({
      id: "sess_combo",
      title: "combo",
      connectionId: conn.id,
      modelId: conn.defaultModelId,
      reasoningEffort: "low",
      dualModelEnabled: false,
      comboId: null,
      plannerConnectionId: conn.id,
      plannerModelId: "old-planner",
      plannerReasoningEffort: "low",
      executorConnectionId: conn.id,
      executorModelId: "old-executor",
      executorReasoningEffort: "low",
    });
    assert.equal(sess.plannerModelId, "old-planner");

    db.updateSettings({ defaultDualModelEnabled: true, defaultComboId: "combo_r3_10" });
    const afterOn = db.getSessionSummary("sess_combo", new Set())!;
    assert.equal(afterOn.dualModelEnabled, true);
    assert.equal(afterOn.comboId, "combo_r3_10");
    assert.equal(afterOn.plannerModelId, "planner-model-x");
    assert.equal(afterOn.plannerReasoningEffort, "high");
    assert.equal(afterOn.executorModelId, "executor-model-y");
    assert.equal(afterOn.executorReasoningEffort, "medium");

    db.updateSettings({ defaultDualModelEnabled: false });
    const afterOff = db.getSessionSummary("sess_combo", new Set())!;
    assert.equal(afterOff.dualModelEnabled, false);
    assert.equal(afterOff.comboId, null);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("P-19: deleteConnection 在事务内原子重绑引用该连接的会话、组合与默认设置", () => {
  const dir = mkdtempSync(join(tmpdir(), "vatra-p19-"));
  const db = new VatraDatabase({ dbPath: join(dir, "vatra.sqlite") });
  try {
    const connA = db.upsertConnection(
      {
        name: "待删连接",
        presetId: "openai",
        protocol: "openai-chat",
        baseUrl: "https://example.com/v1",
        models: [{ id: "model-a", label: "Model A", contextTokens: 64000, supportsVision: false, supportedEfforts: ["off", "low", "xhigh"] }],
        defaultModelId: "model-a",
        requiresApiKey: true,
        enabled: true,
      },
      "conn_p19_a",
      false,
      true,
    );
    const connB = db.upsertConnection(
      {
        name: "备用连接",
        presetId: "openai",
        protocol: "openai-chat",
        baseUrl: "https://backup.example.com/v1",
        models: [{ id: "model-b", label: "Model B", contextTokens: 64000, supportsVision: false, supportedEfforts: ["low", "high"] }],
        defaultModelId: "model-b",
        requiresApiKey: true,
        enabled: true,
      },
      "conn_p19_b",
      false,
      true,
    );
    // 禁用其余内置连接，确保回退目标唯一且可预测
    for (const c of db.listConnections()) {
      if (c.id !== connA.id && c.id !== connB.id) {
        db.upsertConnection({ ...c, enabled: false }, c.id, c.isLocal, c.hasApiKey);
      }
    }

    db.createSession({
      id: "sess_p19",
      title: "引用A",
      connectionId: connA.id,
      modelId: "model-a",
      reasoningEffort: "xhigh",
      dualModelEnabled: true,
      comboId: "combo_p19",
      plannerConnectionId: connA.id,
      plannerModelId: "model-a",
      plannerReasoningEffort: "xhigh",
      executorConnectionId: connA.id,
      executorModelId: "model-a",
      executorReasoningEffort: "off",
    });
    db.upsertModelCombo({
      id: "combo_p19",
      name: "组合P19",
      plannerConnectionId: connA.id,
      plannerModelId: "model-a",
      plannerEffort: "xhigh",
      executorConnectionId: connA.id,
      executorModelId: "model-a",
      executorEffort: "off",
      setAsDefault: true,
    });

    db.deleteConnection(connA.id);
    assert.equal(db.getConnection(connA.id), undefined);

    const sess = db.getSessionSummary("sess_p19", new Set())!;
    assert.equal(sess.connectionId, connB.id);
    assert.equal(sess.modelId, "model-b");
    assert.equal(sess.reasoningEffort, "high");
    assert.equal(sess.plannerConnectionId, connB.id);
    assert.equal(sess.executorConnectionId, connB.id);
    assert.equal(sess.executorReasoningEffort, "low");

    const combo = db.getModelCombo("combo_p19")!;
    assert.equal(combo.plannerConnectionId, connB.id);
    assert.equal(combo.plannerModelId, "model-b");
    assert.equal(combo.plannerEffort, "high");
    assert.equal(combo.executorEffort, "low");

    const st = db.getSettings();
    assert.equal(st.defaultPlannerConnectionId, connB.id);
    assert.equal(st.defaultExecutorConnectionId, connB.id);
    assert.equal(st.defaultPlannerModelId, "model-b");
    assert.equal(st.defaultExecutorEffort, "low");
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
