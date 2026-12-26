import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import type { BackgroundJobItem } from "../shared/protocol";
import type { ToolSchemaDef } from "./providers/types";
import { isHardBlockedDestructiveCommand, resolveWorkspaceTarget } from "./workspace-tools";
import { clampIntArg, type IntArgSpec } from "./tools/int-arg";
import { agentCommandEnv } from "./git-env";
import { toolPathArg } from "../shared/tool-taxonomy";

const JOB_TAIL_CHARS_ARG = { def: 4000, min: 200, max: 32000 } satisfies IntArgSpec;

const MAX_ACTIVE_JOBS = 8;
const MAX_FINISHED_JOBS_RETAINED = 64;
const MAX_OUTPUT_CHARS = 64 * 1024;

export const JOB_START_TOOL_DEF: ToolSchemaDef = {
  name: "job_start",
  description:
    "启动一个后台长时运行进程（如开发服务器、构建监视、长时数据脚本或服务守护），返回 jobId 供后续 job_list / job_output / job_kill 管理，禁止传入高危破坏性命令。",
  inputSchema: {
    type: "object",
    properties: {
      command: { type: "string", description: "要在工作区内后台执行的 shell 命令" },
      cwd: { type: "string", description: "可选相对工作目录（默认当前会话工作区根目录）" },
    },
    required: ["command"],
  },
};

export const JOB_LIST_TOOL_DEF: ToolSchemaDef = {
  name: "job_list",
  description: "列出当前会话或全部托管中的后台进程及其运行状态、PID 与输出长度。",
  inputSchema: {
    type: "object",
    properties: {
      allSessions: { type: "boolean", description: "是否包含其他会话的后台进程（默认 false）" },
    },
  },
};

export const JOB_OUTPUT_TOOL_DEF: ToolSchemaDef = {
  name: "job_output",
  description: "查看指定后台进程的最新标准输出与错误日志尾部，以及实时运行状态。",
  inputSchema: {
    type: "object",
    properties: {
      jobId: { type: "string", description: "由 job_start 返回的后台任务 ID" },
      tailChars: { type: "integer", description: `可选返回末尾字符数（默认 ${JOB_TAIL_CHARS_ARG.def}，上限 ${JOB_TAIL_CHARS_ARG.max}）` },
    },
    required: ["jobId"],
  },
};

export const JOB_KILL_TOOL_DEF: ToolSchemaDef = {
  name: "job_kill",
  description: "结束指定的后台托管进程及其整个进程组（先 SIGTERM，超时自动补发 SIGKILL 清理子进程）。",
  inputSchema: {
    type: "object",
    properties: {
      jobId: { type: "string", description: "要终止的后台任务 ID" },
    },
    required: ["jobId"],
  },
};

interface ManagedJobEntry {
  item: BackgroundJobItem;
  child: ChildProcess;
  killing: boolean;
  killTimer?: ReturnType<typeof setTimeout>;
  emitTimer?: ReturnType<typeof setTimeout>;
  exitWaiters: Array<() => void>;
}

export class BackgroundJobManager {
  private readonly jobs = new Map<string, ManagedJobEntry>();
  private readonly onJobUpdated?: (job: BackgroundJobItem) => void;

  constructor(opts: { onJobUpdated?: (job: BackgroundJobItem) => void } = {}) {
    this.onJobUpdated = opts.onJobUpdated;
  }

  listJobs(sessionId?: string | null): BackgroundJobItem[] {
    const out: BackgroundJobItem[] = [];
    for (const entry of this.jobs.values()) {
      if (sessionId && entry.item.sessionId !== sessionId) continue;
      out.push({ ...entry.item });
    }
    return out.sort((a, b) => b.startedAt - a.startedAt);
  }

  getJob(jobId: string): BackgroundJobItem | undefined {
    const entry = this.jobs.get(jobId);
    return entry ? { ...entry.item } : undefined;
  }

  startJob(params: {
    sessionId: string;
    workspaceRoot: string;
    command: string;
    cwd?: string;
  }): { ok: boolean; job?: BackgroundJobItem; output: string } {
    const command = params.command.trim();
    if (!command) {
      return { ok: false, output: "请提供要执行的后台命令 command。" };
    }
    if (isHardBlockedDestructiveCommand(command)) {
      return {
        ok: false,
        output: `安全拦截：命令「${command}」属于高危破坏性操作，禁止在后台启动。`,
      };
    }

    const activeCount = [...this.jobs.values()].filter((e) => e.item.status === "running").length;
    if (activeCount >= MAX_ACTIVE_JOBS) {
      return {
        ok: false,
        output: `当前后台托管进程已达上限（${MAX_ACTIVE_JOBS} 个），请先用 job_kill 结束闲置进程后再试。`,
      };
    }

    const rawCwd = toolPathArg(params.cwd);
    const target = rawCwd
      ? resolveWorkspaceTarget(params.workspaceRoot, rawCwd)
      : resolveWorkspaceTarget(params.workspaceRoot, ".");
    if (!existsSync(target.absPath)) {
      return { ok: false, output: `后台命令工作目录不存在：${target.absPath}` };
    }

    const id = `job_${randomUUID().slice(0, 8)}`;
    const shellBin = process.platform === "win32" ? process.env.COMSPEC || "cmd.exe" : "/bin/zsh";
    const shellArgs = process.platform === "win32" ? ["/d", "/c", command] : ["-lc", command];
    const child = spawn(shellBin, shellArgs, {
      cwd: target.absPath,
      detached: process.platform !== "win32",
      stdio: ["ignore", "pipe", "pipe"],
      env: agentCommandEnv(),
    });

    const item: BackgroundJobItem = {
      id,
      sessionId: params.sessionId,
      command,
      cwd: target.absPath,
      pid: typeof child.pid === "number" ? child.pid : null,
      status: "running",
      exitCode: null,
      startedAt: Date.now(),
      outputTail: "",
      totalBytes: 0,
    };

    const entry: ManagedJobEntry = {
      item,
      child,
      killing: false,
      exitWaiters: [],
    };
    this.jobs.set(id, entry);

    const scheduleEmit = (immediate = false) => {
      if (immediate) {
        if (entry.emitTimer) {
          clearTimeout(entry.emitTimer);
          entry.emitTimer = undefined;
        }
        this.onJobUpdated?.({ ...entry.item });
        return;
      }
      if (entry.emitTimer) return;
      entry.emitTimer = setTimeout(() => {
        entry.emitTimer = undefined;
        this.onJobUpdated?.({ ...entry.item });
      }, 180);
    };

    const appendChunk = (chunk: Buffer | string) => {
      const str = typeof chunk === "string" ? chunk : chunk.toString("utf8");
      if (!str) return;
      entry.item.totalBytes += Buffer.byteLength(str, "utf8");
      const combined = entry.item.outputTail + str;
      entry.item.outputTail =
        combined.length > MAX_OUTPUT_CHARS
          ? combined.slice(combined.length - MAX_OUTPUT_CHARS)
          : combined;
      scheduleEmit(false);
    };

    child.stdout?.on("data", appendChunk);
    child.stderr?.on("data", appendChunk);

    const finishEntry = (code: number | null) => {
      if (entry.killTimer) {
        clearTimeout(entry.killTimer);
        entry.killTimer = undefined;
      }
      entry.item.exitCode = code;
      entry.item.endedAt = Date.now();
      entry.item.status = entry.killing
        ? "killed"
        : code === 0 || code === null
          ? "exited"
          : "failed";
      const waiters = entry.exitWaiters.splice(0, entry.exitWaiters.length);
      for (const resolveWaiter of waiters) resolveWaiter();
      this.pruneFinishedJobs();
      scheduleEmit(true);
    };

    child.on("error", (err) => {
      appendChunk(`\n[进程启动异常] ${err.message}\n`);
      finishEntry(1);
    });

    child.on("exit", (code) => {
      finishEntry(code);
    });

    scheduleEmit(true);

    return {
      ok: true,
      job: { ...item },
      output: JSON.stringify(
        {
          jobId: item.id,
          pid: item.pid,
          status: item.status,
          cwd: item.cwd,
          message: `已启动后台进程 ${item.id}（PID ${item.pid ?? "未知"}）。可用 job_output 查看日志或 job_kill 终止。`,
        },
        null,
        2,
      ),
    };
  }

  getJobOutput(jobId: string, tailChars?: unknown): { ok: boolean; job?: BackgroundJobItem; output: string } {
    const entry = this.jobs.get(jobId.trim());
    if (!entry) {
      return { ok: false, output: `未找到后台进程 ID：${jobId}` };
    }
    const clamped = clampIntArg(tailChars, JOB_TAIL_CHARS_ARG);
    const tail = entry.item.outputTail.slice(-clamped);
    return {
      ok: true,
      job: { ...entry.item },
      output: [
        `[后台进程 ${entry.item.id}] 状态：${entry.item.status}${entry.item.pid ? `，PID=${entry.item.pid}` : ""}${entry.item.exitCode !== null ? `，退出码=${entry.item.exitCode}` : ""}，累计输出 ${entry.item.totalBytes} 字节`,
        tail ? `\n${tail}` : "\n（暂无输出）",
      ].join(""),
    };
  }

  async killJob(jobId: string): Promise<{ ok: boolean; job?: BackgroundJobItem; output: string }> {
    const entry = this.jobs.get(jobId.trim());
    if (!entry) {
      return { ok: false, output: `未找到后台进程 ID：${jobId}` };
    }
    if (entry.item.status !== "running") {
      return {
        ok: true,
        job: { ...entry.item },
        output: `后台进程 ${entry.item.id} 当前已处于结束态（${entry.item.status}）。`,
      };
    }

    entry.killing = true;
    const pid = entry.item.pid;

    const sendSignal = (sig: NodeJS.Signals) => {
      if (process.platform !== "win32" && typeof pid === "number" && pid > 0) {
        try {
          process.kill(-pid, sig);
          return;
        } catch {
          // fallback to direct child kill
        }
      }
      try {
        entry.child.kill(sig);
      } catch {
        // ignore already exited
      }
    };

    const waitForExit = new Promise<void>((resolve) => {
      if (entry.item.status !== "running") {
        resolve();
        return;
      }
      entry.exitWaiters.push(resolve);
      entry.killTimer = setTimeout(() => {
        if (entry.item.status === "running") {
          sendSignal("SIGKILL");
        }
        setTimeout(resolve, 180);
      }, 1200);
    });

    sendSignal("SIGTERM");
    await waitForExit;

    if (entry.item.status === "running") {
      entry.item.status = "killed";
      entry.item.endedAt = Date.now();
      this.onJobUpdated?.({ ...entry.item });
    }

    return {
      ok: true,
      job: { ...entry.item },
      output: `已终止后台进程 ${entry.item.id}（PID ${entry.item.pid ?? "未知"}）。`,
    };
  }

  private pruneFinishedJobs(): void {
    const finished = [...this.jobs.values()]
      .filter((e) => e.item.status !== "running")
      .sort((a, b) => (a.item.endedAt ?? a.item.startedAt) - (b.item.endedAt ?? b.item.startedAt));
    const excess = finished.length - MAX_FINISHED_JOBS_RETAINED;
    for (let i = 0; i < excess; i += 1) {
      const target = finished[i]!;
      if (target.emitTimer) {
        clearTimeout(target.emitTimer);
        target.emitTimer = undefined;
      }
      this.jobs.delete(target.item.id);
    }
  }

  async cleanupSession(sessionId: string): Promise<void> {
    const targets = [...this.jobs.values()].filter((e) => e.item.sessionId === sessionId);
    for (const entry of targets) {
      if (entry.item.status === "running") {
        await this.killJob(entry.item.id);
      }
      if (entry.emitTimer) {
        clearTimeout(entry.emitTimer);
        entry.emitTimer = undefined;
      }
      if (entry.killTimer) {
        clearTimeout(entry.killTimer);
        entry.killTimer = undefined;
      }
      this.jobs.delete(entry.item.id);
    }
  }

  dispose(): void {
    for (const entry of this.jobs.values()) {
      if (entry.emitTimer) {
        clearTimeout(entry.emitTimer);
        entry.emitTimer = undefined;
      }
      if (entry.killTimer) {
        clearTimeout(entry.killTimer);
        entry.killTimer = undefined;
      }
      if (entry.item.status === "running") {
        entry.killing = true;
        const pid = entry.item.pid;
        if (process.platform !== "win32" && typeof pid === "number" && pid > 0) {
          try {
            process.kill(-pid, "SIGKILL");
          } catch {
            try {
              entry.child.kill("SIGKILL");
            } catch {
              // ignore
            }
          }
        } else {
          try {
            entry.child.kill("SIGKILL");
          } catch {
            // ignore
          }
        }
        entry.item.status = "killed";
        entry.item.endedAt = Date.now();
      }
      try {
        entry.child.stdout?.destroy();
        entry.child.stderr?.destroy();
        entry.child.unref();
      } catch {
        // ignore
      }
    }
  }
}
