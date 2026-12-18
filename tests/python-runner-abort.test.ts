import assert from "node:assert/strict";
import test from "node:test";
import { runPythonJson, runXelatex } from "../src/backend/python-runner";

// 回归：已中断的 signal 曾在定时器声明前结算（TDZ → ReferenceError），且提前返回后子进程 error 事件无人监听。
test("已中断的 signal 立即返回中断结果而不抛错", async () => {
  const controller = new AbortController();
  controller.abort();
  const py = await runPythonJson("print(1)", {}, 5000, controller.signal);
  assert.deepEqual(py, { ok: false, error: "Python 计算任务已被中断。" });
  const tex = await runXelatex("missing.tex", process.cwd(), 5000, controller.signal);
  assert.deepEqual(tex, { ok: false, stdout: "", stderr: "", error: "XeLaTeX 编译已中断。" });
});
