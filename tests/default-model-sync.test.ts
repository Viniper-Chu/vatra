import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { VatraDatabase } from "../src/backend/db";
import { defaultModelSessionPatch } from "../src/shared/model-combo";
import { DEFAULT_APP_SETTINGS, type ModelCombo } from "../src/shared/protocol";
import { scratchPath } from "./helpers/scratch-dir";

const scratch = scratchPath("default-model-sync");
const db = new VatraDatabase({ dbPath: join(scratch, "vatra.db") });
after(() => {
  db.close();
  rmSync(scratch, { recursive: true, force: true });
});

const COMBO = {
  name: "组合",
  plannerConnectionId: "conn-p",
  plannerModelId: "plan-new",
  plannerEffort: "xhigh",
  executorConnectionId: "conn-e",
  executorModelId: "exec-new",
  executorEffort: "low",
} as const;

function newSession(id: string) {
  return db.createSession({
    id,
    title: id,
    connectionId: "conn-old",
    modelId: "old",
    reasoningEffort: "high",
    dualModelEnabled: true,
    comboId: null,
  });
}

test("切换默认组合后，会话实际执行用的规划与执行模型随组合一起更新", () => {
  newSession("s1");
  const combo = db.upsertModelCombo({ id: "c1", ...COMBO });
  db.updateSettings({ defaultDualModelEnabled: true, defaultComboId: combo.id });
  const s = db.getSessionSummary("s1", new Set())!;
  assert.equal(s.comboId, "c1");
  assert.equal(s.dualModelEnabled, true);
  assert.equal(s.plannerModelId, "plan-new");
  assert.equal(s.plannerReasoningEffort, "xhigh");
  assert.equal(s.executorConnectionId, "conn-e");
  assert.equal(s.executorModelId, "exec-new");
  assert.equal(s.modelId, "old", "单模型主字段不受默认组合影响");
});

test("关闭默认双模后，会话不再挂着组合", () => {
  db.updateSettings({ defaultDualModelEnabled: false, defaultComboId: "c1" });
  const s = db.getSessionSummary("s1", new Set())!;
  assert.equal(s.dualModelEnabled, false);
  assert.equal(s.comboId, null);
});

test("默认模型设置 → 会话补丁：与模型无关的设置不产生改动，显式指定的模型优先于组合", () => {
  const combos: ModelCombo[] = [{ id: "c1", createdAt: 0, updatedAt: 0, ...COMBO }];
  const next = { ...DEFAULT_APP_SETTINGS, defaultDualModelEnabled: true, defaultComboId: "c1", defaultExecutorModelId: "manual" };
  assert.deepEqual(defaultModelSessionPatch({ themeMode: "dark" }, next, combos), {});
  const patch = defaultModelSessionPatch({ defaultComboId: "c1", defaultExecutorModelId: "manual" }, next, combos);
  assert.equal(patch.plannerModelId, "plan-new");
  assert.equal(patch.executorModelId, "manual");
  assert.equal("dualModelEnabled" in patch, false, "未改动开关时不得改写各会话的单双模状态");
});
