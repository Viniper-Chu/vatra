import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { PY_SAFE_MATH_GUARD } from "../src/backend/sympy-safety";

const hasPython = spawnSync("python3", ["-c", "import re"]).status === 0;

function verdicts(cases: string[]): boolean[] {
  const script = `import re, json, sys\n${PY_SAFE_MATH_GUARD}\nout = []\nfor c in json.load(sys.stdin):\n    try:\n        assert_safe_math(c)\n        out.append(True)\n    except ValueError:\n        out.append(False)\nprint(json.dumps(out))\n`;
  const res = spawnSync("python3", ["-c", script], { input: JSON.stringify(cases), encoding: "utf8" });
  assert.equal(res.status, 0, res.stderr);
  return JSON.parse(res.stdout) as boolean[];
}

test("SymPy 安全闸：拒绝归一化后拼出的代码执行载荷，放行常规数学表达式", { skip: hasPython ? false : "宿主缺少 python3" }, () => {
  const attacks = [
    // 审计复现载荷：原文用 \left 隔开下划线绕过预检，归一化去掉 \left 后即为下式
    "simplify.__globals__['__builtins__']['__import__']('o'+'s').system('touch PWNED')",
    "x.subs",
    "sympify(chr(111))",
    "getattr(x, y)",
    "Lambda(x, x)",
    "(lambda: 1)",
    "a[0]",
    "exec(y)",
    // 全角绕过：Python 按 NFKC 把全角 ＿＿ / ｘ 解析为 __ / x
    "ｘ.＿＿class＿＿",
    "ｘ.ｄｉｆｆ.＿＿globals＿＿",
    "ｓｙｍｐｉｆｙ(ｙ)",
    "x + \u00e9",
    // 数字后加空格再取属性：1 .conjugate 曾可取到绑定方法
    "1 .conjugate",
    "1.0.real",
  ];
  const benign = [
    "x**2+3*x-4",
    "sqrt(2)*sin(pi/4)",
    "Eq(x**2, 4)",
    "3.14*x + .5",
    "log(x, 10)",
    "Abs(x-1) <= 2",
    "integrate(x**2, (x, 0, 1))",
    "Piecewise((x, x > 0), (0, True))",
    "π × x ≤ √(2)",
  ];
  assert.deepEqual(verdicts(attacks), attacks.map(() => false));
  assert.deepEqual(verdicts(benign), benign.map(() => true));
});
