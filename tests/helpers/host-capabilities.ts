import { spawnSync } from "node:child_process";
import { resolveChromeBinary } from "../../src/backend/browser-automation";
import { resolvePythonBinary, resolveXelatexBinary } from "../../src/backend/python-runner";

/**
 * 依赖宿主外部工具链的测试统一经此判定：缺失时以明确原因 skip，而不是失败。
 * 探测复用产品自身的解析器（同一 Python / XeLaTeX / Chrome），保证「能跑就一定跑」。
 */
export type HostCapability = "pymupdf" | "sympy" | "xelatex" | "chrome";

const cache = new Map<HostCapability, boolean>();

function pythonHasModule(mod: string): boolean {
  const res = spawnSync(resolvePythonBinary(), ["-c", `import ${mod}`], { stdio: "ignore", timeout: 20000 });
  return res.status === 0;
}

function probe(cap: HostCapability): boolean {
  switch (cap) {
    case "pymupdf":
      return pythonHasModule("pymupdf");
    case "sympy":
      return pythonHasModule("sympy");
    case "xelatex":
      return resolveXelatexBinary() !== null || spawnSync("xelatex", ["--version"], { stdio: "ignore" }).status === 0;
    case "chrome":
      return resolveChromeBinary() !== null;
  }
}

export function hasHostCapability(cap: HostCapability): boolean {
  let ok = cache.get(cap);
  if (ok === undefined) {
    ok = probe(cap);
    cache.set(cap, ok);
  }
  return ok;
}

/** 用作 `test(name, { skip: requireHost(...) }, fn)`：全部具备时返回 false，否则返回 skip 原因。 */
export function requireHost(...caps: HostCapability[]): false | string {
  const missing = caps.filter((c) => !hasHostCapability(c));
  return missing.length === 0 ? false : `宿主缺少外部依赖：${missing.join(", ")}`;
}
