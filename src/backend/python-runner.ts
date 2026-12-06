import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

let cachedPythonBin: string | null = null;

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

export async function runPythonJson<TRes = Record<string, unknown>>(
  script: string,
  payload: Record<string, unknown>,
  timeoutMs = 12000,
  signal?: AbortSignal,
): Promise<{ ok: boolean; data?: TRes; error?: string }> {
  const pythonBin = resolvePythonBinary();
  return new Promise((resolve) => {
    const child = spawn(pythonBin, ["-c", script], {
      stdio: ["pipe", "pipe", "pipe"],
      env: process.env,
    });

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let settled = false;

    const finish = (res: { ok: boolean; data?: TRes; error?: string }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      resolve(res);
    };

    const onAbort = () => {
      child.kill("SIGTERM");
      finish({ ok: false, error: "Python 计算任务已被中断。" });
    };
    if (signal) {
      if (signal.aborted) {
        child.kill("SIGTERM");
        finish({ ok: false, error: "Python 计算任务已被中断。" });
        return;
      }
      signal.addEventListener("abort", onAbort, { once: true });
    }

    const timer = setTimeout(() => {
      child.kill("SIGTERM");
      finish({ ok: false, error: `Python 执行超时（>${timeoutMs}ms）。` });
    }, timeoutMs);

    child.stdout?.on("data", (buf: Buffer) => stdoutChunks.push(buf));
    child.stderr?.on("data", (buf: Buffer) => stderrChunks.push(buf));

    child.on("error", (err) => {
      finish({ ok: false, error: `无法启动 Python (${pythonBin}): ${err.message}` });
    });

    child.on("close", (code) => {
      const stdout = Buffer.concat(stdoutChunks).toString("utf8").trim();
      const stderr = Buffer.concat(stderrChunks).toString("utf8").trim();
      if (!stdout) {
        finish({
          ok: false,
          error: stderr || `Python 进程退出码 ${code ?? "unknown"}，未返回结果。`,
        });
        return;
      }
      try {
        const lastLine = stdout.split(/\r?\n/u).at(-1) ?? stdout;
        const parsed = JSON.parse(lastLine) as TRes & { ok?: boolean; error?: string };
        if (parsed && typeof parsed === "object" && parsed.ok === false) {
          finish({ ok: false, data: parsed, error: parsed.error || stderr || "Python 返回失败。" });
          return;
        }
        finish({ ok: true, data: parsed });
      } catch {
        finish({
          ok: false,
          error: `Python 输出非有效 JSON：${stdout.slice(0, 240)}${stderr ? `\n${stderr.slice(0, 180)}` : ""}`,
        });
      }
    });

    try {
      child.stdin?.write(JSON.stringify(payload));
      child.stdin?.end();
    } catch (err) {
      finish({ ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  });
}
