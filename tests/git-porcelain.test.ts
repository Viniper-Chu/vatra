import assert from "node:assert/strict";
import test from "node:test";
import { parsePorcelainV1 } from "../src/backend/git-ops";

test("parsePorcelainV1：重命名取新路径、去引号、保留两位状态码", () => {
  const out = parsePorcelainV1(
    [" M src/a.ts", "R  old/name.ts -> new/name.ts", '?? "dir/含 空格 \\"q\\".md"', "A  added.txt", "", "x"].join("\n"),
  );
  assert.deepEqual(out, [
    { xy: " M", path: "src/a.ts" },
    { xy: "R ", path: "new/name.ts" },
    { xy: "??", path: 'dir/含 空格 \\"q\\".md' },
    { xy: "A ", path: "added.txt" },
  ]);
});
