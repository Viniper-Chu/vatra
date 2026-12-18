import assert from "node:assert/strict";
import test from "node:test";
import { escapeTexSpecialChars } from "../src/backend/tex-escape";

test("escapeTexSpecialChars：单遍转义，反斜杠不连锁转义自身的花括号", () => {
  assert.equal(escapeTexSpecialChars("a_b 50% {x} #1 & $"), "a\\_b 50\\% \\{x\\} \\#1 \\& \\$");
  assert.equal(escapeTexSpecialChars("C:\\path"), "C:\\textbackslash{}path");
  assert.equal(escapeTexSpecialChars("~^"), "\\textasciitilde{}\\textasciicircum{}");
  assert.equal(escapeTexSpecialChars("纯中文"), "纯中文");
});
