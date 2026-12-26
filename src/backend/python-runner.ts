import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { errorMessage } from "../shared/errors";
import { userPythonBinDirs, userTexliveBinDirs } from "./macos-env";

let cachedPythonBin: string | null = null;
let cachedXelatexBin: string | null | undefined;

export function resolvePythonBinary(): string {
  if (cachedPythonBin) return cachedPythonBin;
  // 个人 Python 环境经 VATRA_PYTHON 显式指定（P-1 决定：源码不含个人目录）。
  const candidates = [
    process.env.VATRA_PYTHON?.trim() ?? "",
    ...userPythonBinDirs().map((dir) => join(dir, "python3")),
    "/opt/homebrew/bin/python3",
    "/usr/local/bin/python3",
    "/usr/bin/python3",
  ];

  for (const cand of candidates) {
    if (cand && existsSync(cand)) {
      cachedPythonBin = cand;
      return cand;
    }
  }
  cachedPythonBin = "python3";
  return cachedPythonBin;
}

export function resolveXelatexBinary(): string | null {
  if (cachedXelatexBin !== undefined) return cachedXelatexBin;
  const candidates = userTexliveBinDirs().map((dir) => join(dir, "xelatex"));
  candidates.push(
    "/Library/TeX/texbin/xelatex",
    "/opt/homebrew/bin/xelatex",
    "/usr/local/bin/xelatex",
  );
  for (const cand of candidates) {
    if (existsSync(cand)) {
      cachedXelatexBin = cand;
      return cand;
    }
  }
  cachedXelatexBin = null;
  return null;
}

type CollectedProcess =
  | { kind: "exit"; code: number | null; stdout: string; stderr: string }
  | { kind: "timeout"; stdout: string; stderr: string }
  | { kind: "aborted" }
  | { kind: "spawn-error"; error: Error }
  | { kind: "stdin-error"; error: unknown };

/** 启动子进程并收集输出；超时与中断均发 SIGTERM，结果只结算一次。 */
function runCollected(
  bin: string,
  args: string[],
  opts: { cwd?: string; env: NodeJS.ProcessEnv; stdin?: string; timeoutMs: number; signal?: AbortSignal },
): Promise<CollectedProcess> {
  // 已中断则不启动子进程（否则立即返回后无人监听其 error 事件）。
  if (opts.signal?.aborted) return Promise.resolve({ kind: "aborted" });
  return new Promise((resolve) => {
    const child = spawn(bin, args, {
      cwd: opts.cwd,
      stdio: [opts.stdin === undefined ? "ignore" : "pipe", "pipe", "pipe"],
      env: opts.env,
    });
    const outChunks: Buffer[] = [];
    const errChunks: Buffer[] = [];
    const collected = () => ({
      stdout: Buffer.concat(outChunks).toString("utf8"),
      stderr: Buffer.concat(errChunks).toString("utf8"),
    });
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    const terminateChild = () => {
      try {
        child.kill("SIGTERM");
      } catch {
        // ignore
      }
      if (!killTimer) {
        killTimer = setTimeout(() => {
          try {
            child.kill("SIGKILL");
          } catch {
            // ignore
          }
        }, 1200);
        killTimer.unref?.();
      }
    };
    const finish = (res: CollectedProcess) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      opts.signal?.removeEventListener("abort", onAbort);
      resolve(res);
    };
    const onAbort = () => {
      terminateChild();
      finish({ kind: "aborted" });
    };
    opts.signal?.addEventListener("abort", onAbort, { once: true });
    timer = setTimeout(() => {
      terminateChild();
      finish({ kind: "timeout", ...collected() });
    }, opts.timeoutMs);

    child.stdin?.on("error", () => undefined);
    child.stdout?.on("data", (buf: Buffer) => outChunks.push(buf));
    child.stderr?.on("data", (buf: Buffer) => errChunks.push(buf));
    child.on("error", (error) => finish({ kind: "spawn-error", error }));
    child.on("close", (code) => finish({ kind: "exit", code, ...collected() }));

    if (opts.stdin !== undefined) {
      try {
        child.stdin?.write(opts.stdin);
        child.stdin?.end();
      } catch (error) {
        finish({ kind: "stdin-error", error });
      }
    }
  });
}

/**
 * XeLaTeX 的启动参数（所有编译唯一入口）。文档内容来自模型，因此禁用 shell escape，并让 kpathsea 以 paranoid 模式
 * 打开读写文件（TeX Live 2025 及更早版本据此拒绝绝对路径、上级目录与点文件的 `\input` / `\openin`；
 * TeX Live 2026 起读取不再受 openin_any 约束）。真正的读取防线是模型公式的命令白名单（tex-escape.sanitizeModelTexMath），
 * 它同时挡住 `\XeTeXpdffile` / `\XeTeXpicfile` 等不经 openin_any 检查的原语。
 * 主文件按文件名传入（编译目录即其所在目录）：paranoid 模式下绝对路径的主文件同样会被拒绝。
 */
export function xelatexInvocation(
  texPath: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
): { args: string[]; env: NodeJS.ProcessEnv } {
  if (dirname(resolve(texPath)) !== resolve(cwd)) {
    throw new Error("XeLaTeX 主文件必须位于编译目录内。");
  }
  return {
    args: ["-no-shell-escape", "-interaction=nonstopmode", "-halt-on-error", basename(texPath)],
    env: { ...env, openin_any: "p", openout_any: "p" },
  };
}

export async function runXelatex(
  texPath: string,
  cwd: string,
  timeoutMs = 30000,
  signal?: AbortSignal,
): Promise<{ ok: boolean; stdout: string; stderr: string; error?: string }> {
  const bin = resolveXelatexBinary() ?? "xelatex";
  const envPath = process.env.PATH ?? "";
  const binDir = dirname(bin);
  const pathWithTex = binDir && binDir !== "." && !envPath.includes(binDir)
    ? `${binDir}:${envPath}`
    : envPath;

  const invocation = xelatexInvocation(texPath, cwd, { ...process.env, PATH: pathWithTex });
  const res = await runCollected(bin, invocation.args, { cwd, env: invocation.env, timeoutMs, signal });
  switch (res.kind) {
    case "aborted":
      return { ok: false, stdout: "", stderr: "", error: "XeLaTeX 编译已中断。" };
    case "timeout":
      return { ok: false, stdout: res.stdout, stderr: res.stderr, error: `XeLaTeX 编译超时（>${timeoutMs}ms）` };
    case "spawn-error":
      return { ok: false, stdout: "", stderr: "", error: `无法启动 XeLaTeX (${bin}): ${res.error.message}` };
    case "stdin-error":
      return { ok: false, stdout: "", stderr: "", error: errorMessage(res.error) };
    case "exit": {
      const { code, stdout, stderr } = res;
      if (code === 0) return { ok: true, stdout, stderr };
      const tailLines = stdout.split(/\r?\n/u).slice(-28).join("\n");
      return {
        ok: false,
        stdout,
        stderr,
        error: `XeLaTeX 编译失败（退出码 ${code ?? "null"}）：\n${tailLines || stderr.slice(-400)}`,
      };
    }
  }
}

export async function runPythonJson<TRes = Record<string, unknown>>(
  script: string,
  payload: Record<string, unknown>,
  timeoutMs = 12000,
  signal?: AbortSignal,
): Promise<{ ok: boolean; data?: TRes; error?: string }> {
  const pythonBin = resolvePythonBinary();
  // 固定工作目录并启用 PYTHONSAFEPATH，避免后端当前目录（开发时为仓库 / 工作区）里的同名模块被导入。
  const res = await runCollected(pythonBin, ["-c", script], {
    cwd: tmpdir(),
    env: { ...process.env, PYTHONSAFEPATH: "1" },
    stdin: JSON.stringify(payload),
    timeoutMs,
    signal,
  });
  switch (res.kind) {
    case "aborted":
      return { ok: false, error: "Python 计算任务已被中断。" };
    case "timeout":
      return { ok: false, error: `Python 执行超时（>${timeoutMs}ms）。` };
    case "spawn-error":
      return { ok: false, error: `无法启动 Python (${pythonBin}): ${res.error.message}` };
    case "stdin-error":
      return { ok: false, error: errorMessage(res.error) };
    case "exit":
      break;
  }
  const stdout = res.stdout.trim();
  const stderr = res.stderr.trim();
  if (!stdout) {
    return { ok: false, error: stderr || `Python 进程退出码 ${res.code ?? "unknown"}，未返回结果。` };
  }
  try {
    const lastLine = stdout.split(/\r?\n/u).at(-1) ?? stdout;
    const parsed = JSON.parse(lastLine) as TRes & { ok?: boolean; error?: string };
    if (parsed && typeof parsed === "object" && parsed.ok === false) {
      return { ok: false, data: parsed, error: parsed.error || stderr || "Python 返回失败。" };
    }
    return { ok: true, data: parsed };
  } catch {
    return {
      ok: false,
      error: `Python 输出非有效 JSON：${stdout.slice(0, 240)}${stderr ? `\n${stderr.slice(0, 180)}` : ""}`,
    };
  }
}
