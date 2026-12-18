import assert from "node:assert/strict";
import test from "node:test";
import type { ToolCallRecord } from "../src/shared/protocol";
import { isExplorationCall, isFileEditAction, isFileEditCall, toolAction, WEB_ACTIVITY_TOOLS } from "../src/shared/tool-taxonomy";
import { fileEditVerb, summarizeClaudeActionBatch, summarizeTurnActions } from "../src/shared/turn-stream-split";

const call = (name: string, args: Record<string, unknown>, extra: Partial<ToolCallRecord> = {}): ToolCallRecord => ({
  id: `${name}-${JSON.stringify(args)}`,
  name: name as ToolCallRecord["name"],
  argsJson: JSON.stringify(args),
  title: name,
  target: "",
  riskLevel: "read",
  status: "completed",
  startedAt: 0,
  ...extra,
});

test("工具活动分类：code_intelligence 按动作语义判定改写，不看风险级别", () => {
  assert.equal(isFileEditCall(call("write_file", { path: "a" })), true);
  assert.equal(isFileEditCall(call("code_intelligence", { action: "multi_edit" }, { riskLevel: "write" })), true);
  assert.equal(
    isFileEditCall(call("code_intelligence", { action: "multi_edit" }, { riskLevel: "sensitive" })),
    true,
    "敏感目标提升为 sensitive 的写入仍是改写",
  );
  assert.equal(isFileEditCall(call("code_intelligence", { action: "outline" }, { diffStat: { added: 1, removed: 0 } })), true);
  assert.equal(isFileEditCall(call("code_intelligence", { action: "batch_read" }, { riskLevel: "sensitive" })), false);
  assert.equal(isExplorationCall(call("code_intelligence", { action: "batch_read" }, { riskLevel: "sensitive" })), true);
  assert.equal(isExplorationCall(call("code_intelligence", { action: "multi_edit" })), false);
  assert.equal(isExplorationCall(call("list_files", {})), true);
  assert.equal(WEB_ACTIVITY_TOOLS.has("browser_automate"), true);
  assert.equal(isFileEditAction("edit_file", {}), true);
  assert.equal(isFileEditAction("code_intelligence", {}), false, "缺省动作为 outline");
  assert.equal(isFileEditAction("code_intelligence", { action: "multi_edit" }), true);
});

test("回合摘要与分类同源：敏感级 multi_edit 计入改写", () => {
  const summary = summarizeTurnActions([
    call("code_intelligence", { action: "multi_edit" }, { riskLevel: "sensitive", filePath: "a.ts" }),
  ]);
  assert.doesNotMatch(summary, /读/u, summary);
});

test("改写动词唯一来源：单行与单项归组一致", () => {
  const edit = call("edit_file", { path: "a.ts" }, { filePath: "a.ts", riskLevel: "write" });
  assert.equal(fileEditVerb(edit), "已编辑");
  assert.equal(fileEditVerb({ ...edit, status: "running" }), "正在编辑");
  assert.equal(fileEditVerb({ name: "write_file", status: "running" }), "正在写入");
  assert.equal(fileEditVerb({ name: "write_file", status: "completed", fileActionKind: "created" }), "已新建");
  assert.match(summarizeClaudeActionBatch([edit]).text, /^已编辑 /u);
});

test("action 解析与执行器一致：数组、首尾空白、缺省动作都不能让判定与执行分叉", async () => {
  const { isMutatingToolCall, isReadOnlyToolCallSafe } = await import("../src/backend/tools/tool-policy");
  const { toolFileTargets } = await import("../src/backend/tools/tool-metadata");
  for (const action of [["multi_edit"], " multi_edit", "multi_edit\n"]) {
    const args = { action, edits: [{ path: "~/.zshrc" }] };
    assert.equal(toolAction("code_intelligence", args), "multi_edit");
    assert.equal(isFileEditAction("code_intelligence", args), true);
    assert.equal(isMutatingToolCall("code_intelligence", args), true);
    assert.equal(isReadOnlyToolCallSafe("code_intelligence", JSON.stringify(args)), false);
    assert.deepEqual(toolFileTargets("code_intelligence", args, "write").writes, ["~/.zshrc"]);
  }
  assert.equal(isMutatingToolCall("memory_manage", { action: " save" }), true);
  assert.equal(isMutatingToolCall("browser_automate", { action: " click" }), true);
  assert.equal(isMutatingToolCall("browser_automate", {}), false, "缺省 snapshot");
  assert.equal(isMutatingToolCall("math_doc_manage", {}), false, "缺省 lint_typography");
  assert.deepEqual(
    toolFileTargets("browser_automate", { action: " screenshot", outputPath: "/tmp/s.png" }, "write").writes,
    ["/tmp/s.png"],
  );
});

test("路径参数解析与执行器一致：数组 / 嵌套数组 / 首尾空白写法同样计入读写目标", async () => {
  const { toolFileTargets } = await import("../src/backend/tools/tool-metadata");
  const { toolPathArg } = await import("../src/shared/tool-taxonomy");
  assert.equal(toolPathArg(["~/.ssh/id_rsa"]), "~/.ssh/id_rsa");
  assert.equal(toolPathArg(undefined), "");
  assert.deepEqual(
    toolFileTargets("code_intelligence", { action: "batch_read", slices: [{ path: ["~/.ssh/id_rsa"] }] }, "read").reads,
    ["~/.ssh/id_rsa"],
  );
  assert.deepEqual(toolFileTargets("code_intelligence", { action: "outline", paths: [["~/.ssh/id_rsa"]] }, "read").reads, [
    "~/.ssh/id_rsa",
  ]);
  assert.deepEqual(
    toolFileTargets("code_intelligence", { action: "multi_edit", edits: [{ path: [" ~/.zshrc "] }] }, "write").writes,
    ["~/.zshrc"],
  );
  assert.deepEqual(toolFileTargets("office_document_tool", { action: "inspect", filePath: ["~/.aws/credentials"] }, "read").reads, [
    "~/.aws/credentials",
  ]);
  assert.deepEqual(
    toolFileTargets("office_document_tool", { action: "create_pdf", outputPath: ["~/x.pdf"] }, "write").writes,
    ["~/x.pdf"],
  );
});
