import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import type { GitChangedFileItem, GitWorkspaceStatus } from "../shared/protocol";
import { withGitSafetyEnv } from "./git-env";

function runGit(cwd: string, args: string[]): { ok: boolean; stdout: string; stderr: string } {
  try {
    const stdout = execFileSync("git", args, {
      cwd,
      env: withGitSafetyEnv(process.env),
      encoding: "utf8",
      timeout: 10000,
      maxBuffer: 4 * 1024 * 1024,
      stdio: ["ignore", "pipe", "pipe"],
    });
    return { ok: true, stdout, stderr: "" };
  } catch (err) {
    const e = err as { stdout?: string; stderr?: string; message?: string };
    return {
      ok: false,
      stdout: String(e.stdout ?? ""),
      stderr: String(e.stderr ?? e.message ?? "git 执行失败"),
    };
  }
}

function mapPorcelainStatus(xy: string): GitChangedFileItem["status"] {
  if (xy === "??") return "untracked";
  if (xy.includes("R")) return "renamed";
  if (xy.includes("D")) return "deleted";
  if (xy.includes("A")) return "added";
  return "modified";
}

function assertRelativeInsideRepo(repoRoot: string, relPath: string): string {
  const normalized = resolve(repoRoot, relPath);
  const rel = relative(repoRoot, normalized);
  if (rel.startsWith("..") || isAbsolute(rel)) {
    throw new Error(`禁止越出 Git 仓库根目录的路径：${relPath}`);
  }
  return rel;
}

/**
 * `git status --porcelain=v1` 输出的唯一解析：两位状态码 + 路径（重命名取新路径，去掉 git 为特殊字符路径加的引号）。
 * 状态码到领域状态的映射由各调用方决定。
 */
export function parsePorcelainV1(stdout: string): Array<{ xy: string; path: string }> {
  const out: Array<{ xy: string; path: string }> = [];
  for (const rawLine of stdout.split(/\r?\n/u)) {
    if (!rawLine || rawLine.length < 4) continue;
    let path = rawLine.slice(3).trim();
    const arrowIdx = path.indexOf(" -> ");
    if (arrowIdx >= 0) path = path.slice(arrowIdx + 4).trim();
    if (path.length >= 2 && path.startsWith('"') && path.endsWith('"')) path = path.slice(1, -1);
    out.push({ xy: rawLine.slice(0, 2), path });
  }
  return out;
}

export function inspectGitStatus(workspaceRoot: string | null): GitWorkspaceStatus {
  if (!workspaceRoot || !existsSync(workspaceRoot)) {
    return {
      isGitRepo: false,
      repoRoot: workspaceRoot ?? "",
      branch: "",
      ahead: 0,
      behind: 0,
      files: [],
    };
  }

  const top = runGit(workspaceRoot, ["rev-parse", "--show-toplevel"]);
  if (!top.ok || !top.stdout.trim()) {
    return {
      isGitRepo: false,
      repoRoot: workspaceRoot,
      branch: "",
      ahead: 0,
      behind: 0,
      files: [],
    };
  }

  const repoRoot = top.stdout.trim();
  const branchRes = runGit(repoRoot, ["rev-parse", "--abbrev-ref", "HEAD"]);
  const branch = branchRes.ok ? branchRes.stdout.trim() : "HEAD";

  let ahead = 0;
  let behind = 0;
  const abRes = runGit(repoRoot, ["rev-list", "--left-right", "--count", "@{u}...HEAD"]);
  if (abRes.ok) {
    const parts = abRes.stdout.trim().split(/\s+/u);
    behind = Number.parseInt(parts[0] || "0", 10) || 0;
    ahead = Number.parseInt(parts[1] || "0", 10) || 0;
  }

  const stRes = runGit(repoRoot, ["-c", "core.quotePath=false", "status", "--porcelain=v1", "-uall"]);
  const files: GitChangedFileItem[] = [];
  if (stRes.ok) {
    for (const { xy, path: relPath } of parsePorcelainV1(stRes.stdout)) {
      files.push({
        relativePath: relPath,
        status: mapPorcelainStatus(xy),
        staged: xy[0] !== " " && xy[0] !== "?",
      });
    }
  }

  return {
    isGitRepo: true,
    repoRoot,
    branch,
    ahead,
    behind,
    files: files.slice(0, 200),
  };
}

export function inspectGitFileDiff(workspaceRoot: string, relativePath: string): { diff: string } {
  const status = inspectGitStatus(workspaceRoot);
  if (!status.isGitRepo) {
    throw new Error("当前工作目录不是 Git 仓库。");
  }
  const rel = assertRelativeInsideRepo(status.repoRoot, relativePath);
  const unstaged = runGit(status.repoRoot, ["diff", "--", rel]);
  if (unstaged.ok && unstaged.stdout.trim()) {
    return { diff: unstaged.stdout.slice(0, 20000) };
  }
  const staged = runGit(status.repoRoot, ["diff", "--cached", "--", rel]);
  if (staged.ok && staged.stdout.trim()) {
    return { diff: staged.stdout.slice(0, 20000) };
  }
  const abs = join(status.repoRoot, rel);
  if (existsSync(abs) && statSync(abs).isFile() && statSync(abs).size <= 256 * 1024) {
    const text = readFileSync(abs, "utf8");
    const numbered = text
      .split(/\r?\n/u)
      .slice(0, 160)
      .map((l) => `+ ${l}`)
      .join("\n");
    return { diff: `--- /dev/null\n+++ b/${rel}\n${numbered}` };
  }
  return { diff: "（该文件暂无文本 Diff，可能为二进制或空文件）" };
}

export function commitGitChanges(opts: {
  workspaceRoot: string;
  message: string;
  paths?: string[];
}): { ok: boolean; commitHash: string; summary: string; status: GitWorkspaceStatus } {
  const msg = opts.message.trim();
  if (!msg) {
    throw new Error("提交说明（Commit Message）不能为空。");
  }
  const initial = inspectGitStatus(opts.workspaceRoot);
  if (!initial.isGitRepo) {
    throw new Error("当前工作目录尚未初始化为 Git 仓库。");
  }

  const targetPaths = Array.isArray(opts.paths)
    ? opts.paths.map((p) => assertRelativeInsideRepo(initial.repoRoot, p))
    : [];
  const addArgs = targetPaths.length > 0 ? ["add", "--", ...targetPaths] : ["add", "-A"];
  const addRes = runGit(initial.repoRoot, addArgs);
  if (!addRes.ok) {
    throw new Error(`暂存改动失败：${addRes.stderr}`);
  }

  const commitRes = runGit(initial.repoRoot, ["commit", "-m", msg]);
  if (!commitRes.ok) {
    throw new Error(`Git 提交失败：${commitRes.stderr || commitRes.stdout}`);
  }

  const hashRes = runGit(initial.repoRoot, ["rev-parse", "--short", "HEAD"]);
  const commitHash = hashRes.ok ? hashRes.stdout.trim() : "committed";
  return {
    ok: true,
    commitHash,
    summary: `已提交 ${commitHash}：${msg.split(/\r?\n/u)[0]}`,
    status: inspectGitStatus(initial.repoRoot),
  };
}
