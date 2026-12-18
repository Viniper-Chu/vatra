import assert from "node:assert/strict";
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { isInsideRealRoot } from "../src/backend/real-path";
import { isSensitiveWritePath } from "../src/backend/workspace-tools";
import { scratchPath } from "./helpers/scratch-dir";

test("真实路径归属：符号链接目录与悬空链接指向工作区外时判为越界", (t) => {
  const base = scratchPath("real-path");
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const ws = join(base, "ws");
  const outside = join(base, "outside");
  mkdirSync(join(ws, "node_modules"), { recursive: true });
  mkdirSync(outside, { recursive: true });
  writeFileSync(join(ws, "a.txt"), "x");
  symlinkSync(outside, join(ws, "node_modules", "mylib"));
  symlinkSync(join(outside, "not-yet.txt"), join(ws, "dangling.txt"));

  assert.equal(isInsideRealRoot(ws, "a.txt"), true);
  assert.equal(isInsideRealRoot(ws, "new/dir/b.txt"), true);
  assert.equal(isInsideRealRoot(ws, "node_modules/mylib/index.js"), false, "经 npm link 式目录链接写到工作区外");
  assert.equal(isInsideRealRoot(ws, "dangling.txt"), false, "悬空链接按指向判定");
  assert.equal(isInsideRealRoot(ws, "../outside/x"), false);
  assert.equal(isSensitiveWritePath(ws, "dangling.txt"), true, "write_file 同一规则");
});
