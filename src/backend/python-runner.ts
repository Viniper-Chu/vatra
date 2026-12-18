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

  return new Promise((resolve) => {
    const child = spawn(
      bin,
      ["-interaction=nonstopmode", "-halt-on-error", texPath],
      {
        cwd,
        stdio: ["ignore", "pipe", "pipe"],
        env: { ...process.env, PATH: pathWithTex },
      },
    );
    const outChunks: Buffer[] = [];
    const errChunks: Buffer[] = [];
    let settled = false;

    const finish = (res: { ok: boolean; stdout: string; stderr: string; error?: string }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      resolve(res);
    };

    const onAbort = () => {
      child.kill("SIGTERM");
      finish({ ok: false, stdout: "", stderr: "", error: "XeLaTeX 编译已中断。" });
    };
    if (signal) {
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener("abort", onAbort, { once: true });
    }

    const timer = setTimeout(() => {
      child.kill("SIGTERM");
      finish({
        ok: false,
        stdout: Buffer.concat(outChunks).toString("utf8"),
        stderr: Buffer.concat(errChunks).toString("utf8"),
        error: `XeLaTeX 编译超时（>${timeoutMs}ms）`,
      });
    }, timeoutMs);

    child.stdout?.on("data", (buf: Buffer) => outChunks.push(buf));
    child.stderr?.on("data", (buf: Buffer) => errChunks.push(buf));

    child.on("error", (err) => {
      finish({
        ok: false,
        stdout: "",
        stderr: "",
        error: `无法启动 XeLaTeX (${bin}): ${err.message}`,
      });
    });

    child.on("close", (code) => {
      const stdout = Buffer.concat(outChunks).toString("utf8");
      const stderr = Buffer.concat(errChunks).toString("utf8");
      if (code === 0) {
        finish({ ok: true, stdout, stderr });
      } else {
        const tailLines = stdout.split(/\r?\n/u).slice(-28).join("\n");
        finish({
          ok: false,
          stdout,
          stderr,
          error: `XeLaTeX 编译失败（退出码 ${code ?? "null"}）：\n${tailLines || stderr.slice(-400)}`,
        });
      }
    });
  });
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
      finish({ ok: false, error: errorMessage(err) });
    }
  });
}
