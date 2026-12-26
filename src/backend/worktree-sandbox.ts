import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { copyFileSync, existsSync, lstatSync, mkdirSync, realpathSync, rmSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { promisify } from "node:util";
import type {
  SandboxChangedFile,
  SandboxStatusDetail,
  SessionSummary,
  WorkspaceCheckpoint,
} from "../shared/protocol";
import { TurnCheckpointCollector } from "./checkpoint-store";
import type { VatraDatabase } from "./db";
import { parsePorcelainV1 } from "./git-ops";
import { isInsideRealRoot } from "./real-path";
import { withGitSafetyEnv } from "./git-env";

const execFileAsync = promisify(execFile);

async function runGit(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", ["-C", cwd, ...args], {
    env: withGitSafetyEnv(process.env),
    maxBuffer: 8 * 1024 * 1024,
  });
  return stdout.trim();
}

export async function enableSandbox(args: {
  baseDir: string;
  dataDir: string;
  sessionId: string;
}): Promise<{ sandboxPath: string; sandboxBranch: string; sandboxBaseDir: string }> {
  const { baseDir, dataDir, sessionId } = args;
  if (!baseDir || !existsSync(baseDir)) {
    throw new Error("请先为当前对话绑定有效的本地工作文件夹，再开启安全副本沙盒。");
  }

  let repoRoot: string;
  try {
    repoRoot = await runGit(baseDir, ["rev-parse", "--show-toplevel"]);
  } catch {
    throw new Error("当前目录还不是 Git 仓库，无法建立安全副本沙盒（普通目录修改仍会自动生成检查点撤回）。");
  }

  try {
    await runGit(repoRoot, ["rev-parse", "--verify", "HEAD"]);
  } catch {
    throw new Error("当前 Git 仓库尚未产生首次提交（HEAD），请先完成一次提交后再开启安全副本沙盒。");
  }

  const realBase = realpathSync(baseDir);
  const realRepo = realpathSync(repoRoot);
  const relSub = relative(realRepo, realBase);

  const shortSess = sessionId.replace(/[^A-Za-z0-9_-]/gu, "").slice(-12) || randomUUID().slice(0, 8);
  const sandboxBranch = `vatra/sandbox-${shortSess}`;
  const sandboxContainer = join(dataDir, "sandboxes", sessionId);
  const sandboxWorktreeRoot = join(sandboxContainer, "worktree");

  await cleanupSandboxWorktree({
    sandboxPath: sandboxWorktreeRoot,
    sandboxBaseDir: realBase,
    sandboxBranch,
    dataDir,
    sessionId,
  }).catch(() => undefined);

  mkdirSync(sandboxContainer, { recursive: true });
  await runGit(realRepo, ["worktree", "add", "-B", sandboxBranch, sandboxWorktreeRoot, "HEAD"]);

  const realWtRoot = realpathSync(sandboxWorktreeRoot);
  const sandboxPath = relSub && relSub !== "." ? join(realWtRoot, relSub) : realWtRoot;
  return {
    sandboxPath,
    sandboxBranch,
    sandboxBaseDir: realBase,
  };
}

export async function inspectSandbox(args: {
  sandboxPath: string | null;
  baseDir: string | null;
  branch: string | null;
}): Promise<SandboxStatusDetail> {
  const { sandboxPath, baseDir, branch } = args;
  if (!sandboxPath || !baseDir || !existsSync(sandboxPath)) {
    return {
      active: false,
      sandboxPath: null,
      sandboxBranch: null,
      baseDir,
      changedFiles: [],
    };
  }

  let wtRoot: string;
  try {
    wtRoot = realpathSync(await runGit(sandboxPath, ["rev-parse", "--show-toplevel"]));
  } catch {
    return {
      active: false,
      sandboxPath: null,
      sandboxBranch: null,
      baseDir,
      changedFiles: [],
    };
  }

  const realSandboxSub = realpathSync(sandboxPath);
  const subOffset = relative(wtRoot, realSandboxSub);

  const { stdout } = await execFileAsync(
    "git",
    ["-C", wtRoot, "-c", "core.quotePath=false", "status", "--porcelain=v1", "-uall"],
    { env: withGitSafetyEnv(process.env), maxBuffer: 8 * 1024 * 1024 },
  );

  const changedFiles: SandboxChangedFile[] = [];
  for (const { xy, path: relFromRoot } of parsePorcelainV1(stdout)) {

    let relPath = relFromRoot;
    if (subOffset && subOffset !== ".") {
      const targetAbs = resolve(wtRoot, relFromRoot);
      const relSub = relative(realSandboxSub, targetAbs);
      if (relSub.startsWith("..") || isAbsolute(relSub)) {
        continue;
      }
      relPath = relSub;
    }

    const status: SandboxChangedFile["status"] =
      xy === "??" || xy.includes("A")
        ? "added"
        : xy.includes("D")
          ? "deleted"
          : "modified";
    changedFiles.push({ relativePath: relPath, status });
  }

  return {
    active: true,
    sandboxPath,
    sandboxBranch: branch,
    baseDir,
    changedFiles,
  };
}

export async function cleanupSandboxWorktree(args: {
  sandboxPath: string | null;
  sandboxBaseDir: string | null;
  sandboxBranch: string | null;
  dataDir: string;
  sessionId: string;
}): Promise<void> {
  const { sandboxPath, sandboxBaseDir, sandboxBranch, dataDir, sessionId } = args;
  const fallbackWtRoot = join(dataDir, "sandboxes", sessionId, "worktree");

  let wtRoot = fallbackWtRoot;
  if (sandboxPath && existsSync(sandboxPath)) {
    try {
      wtRoot = await runGit(sandboxPath, ["rev-parse", "--show-toplevel"]);
    } catch {
      wtRoot = sandboxPath;
    }
  }

  let mainRepo: string | null = null;
  if (sandboxBaseDir && existsSync(sandboxBaseDir)) {
    try {
      mainRepo = await runGit(sandboxBaseDir, ["rev-parse", "--show-toplevel"]);
    } catch {
      mainRepo = null;
    }
  }

  if (mainRepo && existsSync(wtRoot)) {
    try {
      await runGit(mainRepo, ["worktree", "remove", "--force", wtRoot]);
    } catch {
      rmSync(wtRoot, { recursive: true, force: true });
      await runGit(mainRepo, ["worktree", "prune"]).catch(() => undefined);
    }
  } else {
    rmSync(wtRoot, { recursive: true, force: true });
    if (mainRepo) {
      await runGit(mainRepo, ["worktree", "prune"]).catch(() => undefined);
    }
  }

  if (mainRepo && sandboxBranch) {
    await runGit(mainRepo, ["branch", "-D", sandboxBranch]).catch(() => undefined);
  }

  rmSync(join(dataDir, "sandboxes", sessionId), { recursive: true, force: true });
}

export async function resolveSandbox(args: {
  action: "apply" | "discard";
  session: SessionSummary;
  dataDir: string;
  db: VatraDatabase;
  runningIds: ReadonlySet<string>;
}): Promise<{
  summary: SessionSummary;
  appliedCheckpoint?: WorkspaceCheckpoint;
  appliedCount: number;
}> {
  const { action, session, dataDir, db, runningIds } = args;
  if (!session.sandboxPath || !session.sandboxBaseDir) {
    throw new Error("当前会话未开启安全副本沙盒。");
  }

  const sandboxPath = session.sandboxPath;
  const baseDir = session.sandboxBaseDir;
  let appliedCheckpoint: WorkspaceCheckpoint | undefined;
  let appliedCount = 0;

  if (action === "apply") {
    const inspected = await inspectSandbox({
      sandboxPath,
      baseDir,
      branch: session.sandboxBranch,
    });
    const changes = inspected.changedFiles;
    if (changes.length > 0) {
      const collector = new TurnCheckpointCollector(
        db,
        session.id,
        null,
        baseDir,
        "从安全副本同步了",
      );
      const realBase = realpathSync(baseDir);
      const realSandbox = realpathSync(sandboxPath);

      for (const ch of changes) {
        const destAbs = resolve(realBase, ch.relativePath);
        const srcAbs = resolve(realSandbox, ch.relativePath);
        // 按真实路径判定（符号链接目录可把写回 / 删除带到工作区外）；副本里的符号链接源文件不跟随复制。
        if (!isInsideRealRoot(realBase, ch.relativePath)) {
          continue;
        }
        const srcStat = lstatSync(srcAbs, { throwIfNoEntry: false });
        if (ch.status !== "deleted" && srcStat?.isSymbolicLink()) {
          continue;
        }
        const destStat = lstatSync(destAbs, { throwIfNoEntry: false });
        if (destStat?.isSymbolicLink()) {
          continue;
        }
        collector.captureBefore(destAbs, ch.relativePath);
        if (ch.status === "deleted") {
          rmSync(destAbs, { force: true });
          const res = collector.recordAfter(destAbs, ch.relativePath, true);
          appliedCheckpoint = res.checkpoint;
        } else if (srcStat?.isFile()) {
          mkdirSync(dirname(destAbs), { recursive: true });
          copyFileSync(srcAbs, destAbs);
          const res = collector.recordAfter(destAbs, ch.relativePath, false);
          appliedCheckpoint = res.checkpoint;
        }
        appliedCount++;
      }
    }
  }

  await cleanupSandboxWorktree({
    sandboxPath: session.sandboxPath,
    sandboxBaseDir: session.sandboxBaseDir,
    sandboxBranch: session.sandboxBranch,
    dataDir,
    sessionId: session.id,
  });

  const updated = db.updateSessionSandbox(
    session.id,
    { sandboxPath: null, sandboxBranch: null, sandboxBaseDir: null },
    runningIds,
  );
  if (!updated) {
    throw new Error("会话不存在。");
  }

  return {
    summary: updated,
    appliedCheckpoint,
    appliedCount,
  };
}
