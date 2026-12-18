import { spawn } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { errorMessage } from "../shared/errors";

let cachedPythonBin: string | null = null;
let cachedXelatexBin: string | null | undefined;

export function resolvePythonBinary(): string {
  if (cachedPythonBin) return cachedPythonBin;
  const home = homedir();
  const candidates = [
    ...(home
      ? [
          join(home, ".local", "share", "python-default-3.14", "bin", "python3"),
          join(home, ".local", "bin", "python3"),
        ]
      : []),
    "/opt/homebrew/bin/python3",
    "/usr/local/bin/python3",
    "/usr/bin/python3",
  ];

  for (const cand of candidates) {
    if (existsSync(cand)) {
      cachedPythonBin = cand;
      return cand;
    }
  }
  cachedPythonBin = "python3";
  return cachedPythonBin;
}

export function resolveXelatexBinary(): string | null {
  if (cachedXelatexBin !== undefined) return cachedXelatexBin;
  const home = homedir();
  const candidates: string[] = [];
  if (home) {
    const texliveRoot = join(home, ".local", "share", "texlive");
    if (existsSync(texliveRoot)) {
      try {
        const years = readdirSync(texliveRoot)
          .filter((d) => /^\d{4}$/u.test(d))
          .sort()
          .reverse();
        for (const yr of years) {
          candidates.push(join(texliveRoot, yr, "bin", "universal-darwin", "xelatex"));
          candidates.push(join(texliveRoot, yr, "bin", "aarch64-darwin", "xelatex"));
        }
      } catch {
        // ignore unreadable texlive root
      }
    }
  }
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
    const finish = (res: CollectedProcess) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      opts.signal?.removeEventListener("abort", onAbort);
      resolve(res);
    };
    const onAbort = () => {
      child.kill("SIGTERM");
      finish({ kind: "aborted" });
    };
    opts.signal?.addEventListener("abort", onAbort, { once: true });
    timer = setTimeout(() => {
      child.kill("SIGTERM");
      finish({ kind: "timeout", ...collected() });
    }, opts.timeoutMs);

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

  const res = await runCollected(bin, ["-interaction=nonstopmode", "-halt-on-error", texPath], {
    cwd,
    env: { ...process.env, PATH: pathWithTex },
    timeoutMs,
    signal,
  });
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
  const res = await runCollected(pythonBin, ["-c", script], {
    env: process.env,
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
