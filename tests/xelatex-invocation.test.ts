import assert from "node:assert/strict";
import test from "node:test";
import { xelatexInvocation } from "../src/backend/python-runner";

test("XeLaTeX 安全启动：禁用 shell escape，kpathsea paranoid 读写（拒绝绝对路径 / 上级目录 / 点文件）", () => {
  const inv = xelatexInvocation("doc.tex", { PATH: "/bin", openin_any: "a" });
  assert.equal(inv.args[0], "-no-shell-escape");
  assert.equal(inv.args.at(-1), "doc.tex");
  assert.equal(inv.env.openin_any, "p", "调用方环境中的宽松设置必须被覆盖");
  assert.equal(inv.env.openout_any, "p");
  assert.equal(inv.env.PATH, "/bin");
});
