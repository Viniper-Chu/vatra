import { spawn } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { hydrateMacGuiPath } from "./macos-env";
import { withGitSafetyEnv } from "./git-env";

interface SmartEditResult {
  ok: boolean;
  updatedText?: string;
  replacements?: number;
  strategy?: "exact" | "whitespace" | "indent";
  error?: string;
  closestHint?: string;
}

function normalizeTrimEnd(line: string): string {
  return line.replace(/[ \t]+$/u, "");
}

function leadingIndent(line: string): string {
  return /^[ \t]*/u.exec(line)?.[0] ?? "";
}

function detectFileEol(text: string): string {
  const crlfCount = (text.match(/\r\n/gu) ?? []).length;
  const lfOnlyCount = (text.match(/(?<!\r)\n/gu) ?? []).length;
  return crlfCount > lfOnlyCount ? "\r\n" : "\n";
}

function reindentReplacementLines(
  targetLines: string[],
  candidateLines: string[],
  replacementLines: string[],
): string[] {
  const firstTarget = targetLines.find((l) => l.trim().length > 0);
  const firstCand = candidateLines.find((l) => l.trim().length > 0);
  const targetPrefix = firstTarget ? leadingIndent(firstTarget) : "";
  const candPrefix = firstCand ? leadingIndent(firstCand) : "";
  if (targetPrefix === candPrefix) return replacementLines;
  return replacementLines.map((rl) => {
    if (!rl.trim()) return "";
    if (targetPrefix && rl.startsWith(targetPrefix)) {
      return `${candPrefix}${rl.slice(targetPrefix.length)}`;
    }
    if (!targetPrefix) {
      return `${candPrefix}${rl}`;
    }
    return `${candPrefix}${rl.trimStart()}`;
  });
}

function findClosestSnippetHint(fileLines: string[], targetLines: string[]): string | undefined {
  const targetTokens = targetLines.map((l) => l.trim()).filter((l) => l.length >= 3);
  if (targetTokens.length === 0 || fileLines.length === 0) return undefined;
  const tokenSet = new Set(targetTokens);
  const winLen = Math.min(fileLines.length, Math.max(1, targetLines.length));
  let bestScore = 0;
  let bestStart = 0;

  for (let i = 0; i <= fileLines.length - winLen; i++) {
    let score = 0;
    for (let k = 0; k < winLen; k++) {
      const trimmed = fileLines[i + k]!.trim();
      if (trimmed && tokenSet.has(trimmed)) {
        score += 2;
      } else if (trimmed.length >= 6) {
        for (const tok of tokenSet) {
          if (trimmed.includes(tok) || tok.includes(trimmed)) {
            score += 1;
            break;
          }
        }
      }
    }
    if (score > bestScore) {
      bestScore = score;
      bestStart = i;
    }
  }

  if (bestScore === 0) return undefined;
  const start = Math.max(0, bestStart - 1);
  const end = Math.min(fileLines.length, bestStart + winLen + 2);
  const excerpt = fileLines
    .slice(start, end)
    .map((line, idx) => `${start + idx + 1}: ${line}`)
    .join("\n");
  return `第 L${start + 1}-L${end} 行最接近片段：\n${excerpt}`;
}

export function applySmartTextEdit(
  current: string,
  targetText: string,
  replacement: string,
  replaceAll = false,
): SmartEditResult {
  if (!targetText) {
    return { ok: false, error: "target 不能为空。" };
  }

  // 第 1 级：精确字符子串匹配
  const exactCount = current.split(targetText).length - 1;
  if (exactCount > 1 && !replaceAll) {
    return {
      ok: false,
      error: `存在 ${exactCount} 处完全匹配片段，请扩大 target 上下文或传入 replaceAll: true。`,
    };
  }
  if (exactCount >= 1) {
    return {
      ok: true,
      updatedText: replaceAll
        ? current.split(targetText).join(replacement)
        : current.replace(targetText, replacement),
      replacements: replaceAll ? exactCount : 1,
      strategy: "exact",
    };
  }

  const fileEol = detectFileEol(current);
  const fileLines = current.split(/\r?\n/u);
  const targetLines = targetText.split(/\r?\n/u);
  const replLines = replacement.split(/\r?\n/u);
  const win = targetLines.length;

  // 第 2 级：忽略换行符差异与行尾空白字符匹配
  if (win >= 1 && win <= fileLines.length) {
    const wsMatches: number[] = [];
    for (let i = 0; i <= fileLines.length - win; i++) {
      let matched = true;
      for (let k = 0; k < win; k++) {
        if (normalizeTrimEnd(fileLines[i + k]!) !== normalizeTrimEnd(targetLines[k]!)) {
          matched = false;
          break;
        }
      }
      if (matched) wsMatches.push(i);
    }

    if (wsMatches.length > 1 && !replaceAll) {
      return {
        ok: false,
        error: `忽略行尾空白后存在 ${wsMatches.length} 处匹配片段，请扩大 target 上下文或传入 replaceAll: true。`,
      };
    }
    if (wsMatches.length >= 1) {
      const nextLines = [...fileLines];
      let applied = 0;
      for (let mIdx = wsMatches.length - 1; mIdx >= 0; mIdx--) {
        const start = wsMatches[mIdx]!;
        if (mIdx < wsMatches.length - 1 && start + win > wsMatches[mIdx + 1]!) continue;
        nextLines.splice(start, win, ...replLines);
        applied += 1;
        if (!replaceAll) break;
      }
      return {
        ok: true,
        updatedText: nextLines.join(fileEol),
        replacements: applied,
        strategy: "whitespace",
      };
    }
  }

  // 第 3 级：按整块共同缩进无关匹配并保持候选块真实缩进
  if (!replaceAll && win >= 1 && win <= fileLines.length && targetLines.some((l) => l.trim().length > 0)) {
    const firstT = targetLines.find((l) => l.trim().length > 0)!;
    const baseIndentT = leadingIndent(firstT).length;
    const indentMatches: number[] = [];

    for (let i = 0; i <= fileLines.length - win; i++) {
      const slice = fileLines.slice(i, i + win);
      const firstC = slice.find((l) => l.trim().length > 0);
      if (!firstC) continue;
      const baseIndentC = leadingIndent(firstC).length;
      let matched = true;
      for (let k = 0; k < win; k++) {
        const cLine = normalizeTrimEnd(slice[k]!);
        const tLine = normalizeTrimEnd(targetLines[k]!);
        if (!cLine.trim() && !tLine.trim()) continue;
        if (cLine.trim() !== tLine.trim()) {
          matched = false;
          break;
        }
        const relC = Math.max(0, leadingIndent(cLine).length - baseIndentC);
        const relT = Math.max(0, leadingIndent(tLine).length - baseIndentT);
        if (relC !== relT) {
          matched = false;
          break;
        }
      }
      if (matched) indentMatches.push(i);
    }

    if (indentMatches.length > 1) {
      return {
        ok: false,
        error: `忽略块缩进后存在 ${indentMatches.length} 处相似片段，请扩大 target 上下文范围。`,
      };
    }
    if (indentMatches.length === 1) {
      const start = indentMatches[0]!;
      const candSlice = fileLines.slice(start, start + win);
      const adjustedRepl = reindentReplacementLines(targetLines, candSlice, replLines);
      const nextLines = [...fileLines];
      nextLines.splice(start, win, ...adjustedRepl);
      return {
        ok: true,
        updatedText: nextLines.join(fileEol),
        replacements: 1,
        strategy: "indent",
      };
    }
  }

  return {
    ok: false,
    error: "未找到完全或容错匹配的 target 片段。",
    closestHint: findClosestSnippetHint(fileLines, targetLines),
  };
}

function escapeSbplString(raw: string): string {
  return raw.replace(/\\/gu, "\\\\").replace(/"/gu, '\\"');
}

function buildDarwinSandboxProfile(workspaceRoot: string): string {
  const realWs = existsSync(workspaceRoot) ? realpathSync(workspaceRoot) : workspaceRoot;
  const home = homedir();
  const allowedSubpaths = [
    realWs,
    "/tmp",
    "/private/tmp",
    "/var/folders",
    "/private/var/folders",
    "/dev",
    ...(home ? [`${home}/Library/Caches`] : []),
  ];
  const subpathRules = allowedSubpaths.map((p) => `(subpath "${escapeSbplString(p)}")`).join(" ");
  return `(version 1) (allow default) (deny file-write*) (allow file-write* ${subpathRules})`;
}

function killChildProcessGroup(childPid: number | undefined): void {
  if (!childPid) return;
  try {
    if (process.platform !== "win32") {
      process.kill(-childPid, "SIGTERM");
    } else {
      process.kill(childPid, "SIGTERM");
    }
  } catch {
    return;
  }
  const forceTimer = setTimeout(() => {
    try {
      if (process.platform !== "win32") {
        process.kill(-childPid, "SIGKILL");
      } else {
        process.kill(childPid, "SIGKILL");
      }
    } catch {
      // already exited
    }
  }, 1200);
  forceTimer.unref?.();
}

export function executeShellCommandInWorkspace(
  cwd: string,
  command: string,
  timeoutMs: number,
  signal: AbortSignal,
  useSandbox = false,
): Promise<{ output: string; isError?: boolean }> {
  return new Promise((resolveDone) => {
    const shellBin = process.platform === "darwin" ? "/bin/zsh" : "/bin/sh";
    const sandboxBin = "/usr/bin/sandbox-exec";
    const runSandboxed = useSandbox && process.platform === "darwin" && existsSync(sandboxBin);
    const spawnCmd = runSandboxed ? sandboxBin : shellBin;
    const spawnArgs = runSandboxed
      ? ["-p", buildDarwinSandboxProfile(cwd), shellBin, "-lc", command]
      : ["-lc", command];

    const child = spawn(spawnCmd, spawnArgs, {
      cwd,
      detached: process.platform !== "win32",
      stdio: ["ignore", "pipe", "pipe"],
      env: withGitSafetyEnv({ ...process.env, PATH: hydrateMacGuiPath(process.env) }),
    });

    const HEAD_LIMIT = 6144;
    const TAIL_LIMIT = 10240;
    let headBuf = "";
    let tailBuf = "";
    let totalBytes = 0;
    let settled = false;
    let exitDrainTimer: ReturnType<typeof setTimeout> | null = null;

    const appendChunk = (text: string) => {
      if (!text) return;
      totalBytes += text.length;
      if (headBuf.length < HEAD_LIMIT) {
        const take = text.slice(0, HEAD_LIMIT - headBuf.length);
        headBuf += take;
        const rest = text.slice(take.length);
        if (rest) {
          tailBuf = (tailBuf + rest).slice(-TAIL_LIMIT);
        }
      } else {
        tailBuf = (tailBuf + text).slice(-TAIL_LIMIT);
      }
    };

    const formatCapturedOutput = () => {
      const combinedLen = headBuf.length + tailBuf.length;
      if (totalBytes <= combinedLen) {
        return (headBuf + tailBuf).trim();
      }
      const dropped = Math.max(0, totalBytes - combinedLen);
      return `${headBuf}\n...[中间省略 ${dropped} 字符输出，以下保留末尾关键日志]...\n${tailBuf}`.trim();
    };

    const settleResult = (code: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (exitDrainTimer) clearTimeout(exitDrainTimer);
      signal.removeEventListener("abort", onAbort);
      const body = formatCapturedOutput() || "（无标准输出）";
      if (code === 0) {
        resolveDone({ output: body });
      } else {
        resolveDone({ output: `退出码 ${code ?? "null"}：\n${body}`, isError: true });
      }
    };

    child.stdout?.on("data", (buf: Buffer) => appendChunk(buf.toString("utf8")));
    child.stderr?.on("data", (buf: Buffer) => appendChunk(buf.toString("utf8")));

    const onAbort = () => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        if (exitDrainTimer) clearTimeout(exitDrainTimer);
        child.stdout?.destroy();
        child.stderr?.destroy();
        killChildProcessGroup(child.pid);
        resolveDone({ output: "命令已被用户中断。", isError: true });
      }
    };
    signal.addEventListener("abort", onAbort, { once: true });

    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        if (exitDrainTimer) clearTimeout(exitDrainTimer);
        signal.removeEventListener("abort", onAbort);
        child.stdout?.destroy();
        child.stderr?.destroy();
        killChildProcessGroup(child.pid);
        const body = formatCapturedOutput();
        resolveDone({
          output: `命令超时（>${timeoutMs}ms）：\n${body || "（无标准输出）"}`,
          isError: true,
        });
      }
    }, timeoutMs);

    child.on("exit", (code) => {
      if (settled || exitDrainTimer) return;
      exitDrainTimer = setTimeout(() => {
        if (settled) return;
        child.stdout?.destroy();
        child.stderr?.destroy();
        settleResult(code);
      }, 300);
      exitDrainTimer.unref?.();
    });

    child.on("close", (code) => settleResult(code));

    child.on("error", (err) => {
      clearTimeout(timer);
      if (exitDrainTimer) clearTimeout(exitDrainTimer);
      signal.removeEventListener("abort", onAbort);
      if (settled) return;
      settled = true;
      resolveDone({ output: err.message, isError: true });
    });
  });
}
