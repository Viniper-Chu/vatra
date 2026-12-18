import assert from "node:assert/strict";
import test from "node:test";
import { updateSessionAccessChecked } from "../src/backend/session-access";
import type { VatraDatabase } from "../src/backend/db";
import type { SessionSummary } from "../src/shared/protocol";

function fixture(current: Partial<SessionSummary>) {
  const base = { id: "s1", permissionMode: "ask", effectiveWorkspaceDir: "/w", sandboxPath: null, ...current } as SessionSummary;
  const resets: string[] = [];
  let applied: unknown = null;
  const db = {
    updateSessionAccess: (_id: string, patch: { permissionMode?: string; workspaceDir?: string | null }) => {
      applied = patch;
      return { ...base, ...(patch.permissionMode ? { permissionMode: patch.permissionMode } : {}) } as SessionSummary;
    },
  } as unknown as VatraDatabase;
  return { base, resets, db, deps: { db, resetToolApprovals: (id: string) => resets.push(id) }, applied: () => applied };
}

test("会话访问修改唯一入口：沙盒中禁止换目录、目录须存在，均在落库前拒绝", () => {
  const sandboxed = fixture({ sandboxPath: "/tmp/sbx" });
  assert.throws(() => updateSessionAccessChecked(sandboxed.deps, sandboxed.base, { workspaceDir: "/x" }, new Set()), /安全副本沙盒/u);
  assert.equal(sandboxed.applied(), null);

  const missing = fixture({});
  assert.throws(
    () => updateSessionAccessChecked(missing.deps, missing.base, { workspaceDir: "/definitely/not/here-vatra" }, new Set()),
    /目录不存在/u,
  );
  assert.equal(missing.applied(), null);
});

test("会话访问修改唯一入口：权限变化才清空工具批准", () => {
  const f = fixture({});
  updateSessionAccessChecked(f.deps, f.base, { permissionMode: "ask" }, new Set());
  assert.deepEqual(f.resets, []);
  updateSessionAccessChecked(f.deps, f.base, { permissionMode: "auto" }, new Set());
  assert.deepEqual(f.resets, ["s1"]);
});
