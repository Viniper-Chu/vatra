import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import type {
  PermissionMode,
  WorkspaceCheckpoint,
  WorkspaceFileItem,
  WorkspaceToolName,
} from "../shared/protocol";
import type { TurnCheckpointCollector } from "./checkpoint-store";
import { hydrateMacGuiPath } from "./macos-env";
import type { ToolSchemaDef } from "./providers/types";

const IGNORED_DIRS = new Set([".git", "node_modules", "dist", ".next", "__pycache__", ".venv"]);

export const WORKSPACE_TOOL_DEFS: ToolSchemaDef[] = [
  {
    name: "list_files",
    description: "列出工作区或指定本机目录（支持 ~ 或绝对路径）下的文件与文件夹（最多 200 项）。",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "相对工作目录的子路径，或本机绝对/~/路径，留空表示当前工作目录" },
        maxDepth: { type: "integer", description: "最大遍历深度，默认 3，最大 6" },
      },
    },
  },
  {
    name: "search_text",
    description: "在工作区或指定目录的文本文件中搜索关键词或正则表达式。",
    inputSchema: {
      type: "object",
      properties: {
        pattern: { type: "string", description: "要搜索的关键词或正则" },
        path: { type: "string", description: "限定搜索的子目录或文件路径（可选）" },
        maxResults: { type: "integer", description: "最大匹配条数，默认 40" },
      },
      required: ["pattern"],
    },
  },
  {
    name: "read_file",
    description: "按行号范围读取工作区内文件或任意授权的本地文本/SKILL.md 文件。",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "目标文件路径（相对工作目录、~/路径或本机绝对路径）" },
        startLine: { type: "integer", description: "起始行号（从 1 开始，默认 1）" },
        endLine: { type: "integer", description: "结束行号（默认起始后 300 行）" },
      },
      required: ["path"],
    },
  },
  {
    name: "write_file",
    description: "新建或完整覆写文件（工作区内自动记录可撤回检查点；支持工作区相对路径或绝对路径）。",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "目标文件路径" },
        content: { type: "string", description: "完整文件内容" },
      },
      required: ["path", "content"],
    },
  },
  {
    name: "edit_file",
    description: "局部精确替换现有文件中的指定文本片段（工作区内自动记录可撤回检查点）。",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "目标文件路径" },
        target: { type: "string", description: "原文精确匹配片段" },
        replacement: { type: "string", description: "替换后的新片段" },
        replaceAll: { type: "boolean", description: "是否替换所有出现位置，默认 false" },
      },
      required: ["path", "target", "replacement"],
    },
  },
  {
    name: "run_command",
    description: "在工作目录（未绑定项目时为默认 Agent 工作区）内执行非交互 zsh 命令（如脚本、系统探查、screencapture 截屏、git、构建测试等）并获取输出与退出码。",
    inputSchema: {
      type: "object",
      properties: {
        command: { type: "string", description: "要执行的 zsh 命令" },
        timeoutMs: { type: "integer", description: "超时毫秒数（默认 15000，上限 60000）" },
      },
      required: ["command"],
    },
  },
];

export const READ_ONLY_WORKSPACE_TOOL_DEFS: ToolSchemaDef[] = WORKSPACE_TOOL_DEFS.filter(
  (t) => t.name === "list_files" || t.name === "search_text" || t.name === "read_file",
);

export const EXIT_PLAN_MODE_TOOL_DEF: ToolSchemaDef = {
  name: "exit_plan_mode",
  description:
    "在完成分析与规划后调用此工具，将清晰可执行的分步方案正式移交给执行模型落实修改与生成最终回答。",
  inputSchema: {
    type: "object",
    properties: {
      plan: {
        type: "string",
        description: "结构化执行方案（目标拆解、涉及文件/公式步骤、核验方式及需要重审的条件）",
      },
    },
    required: ["plan"],
  },
};

export const ENTER_PLAN_MODE_TOOL_DEF: ToolSchemaDef = {
  name: "enter_plan_mode",
  description:
    "当现有执行方案的前提假设在现场被推翻、目标存在重大歧义或需重新决策时，退回规划模型重审方案。",
  inputSchema: {
    type: "object",
    properties: {
      reason: {
        type: "string",
        description: "说明具体发现的偏差、冲突或需要规划模型重新决策的问题",
      },
    },
    required: ["reason"],
  },
};

export const ASK_USER_QUESTION_TOOL_DEF: ToolSchemaDef = {
  name: "ask_user_question",
  description:
    "向用户呈现 Claude 式极简结构化单选/多选问询卡（1 至 4 题）以澄清需求、偏好或方案取舍，并等待用户作答后再继续。避免无意义的是/否二选一，每题提供 2 至 4 个清晰选项。",
  inputSchema: {
    type: "object",
    properties: {
      title: { type: "string", description: "问询卡简短标题（可选）" },
      questions: {
        type: "array",
        description: "1 至 4 个需要用户确认的问题",
        items: {
          type: "object",
          properties: {
            id: { type: "string" },
            header: { type: "string", description: "2 至 6 字简短维度标签" },
            question: { type: "string", description: "清晰明确的问题文本" },
            multiSelect: { type: "boolean", description: "是否允许多选，默认 false" },
            allowCustom: { type: "boolean", description: "是否允许补充自定义文字，默认 true" },
            options: {
              type: "array",
              items: {
                type: "object",
                properties: {
                  id: { type: "string" },
                  label: { type: "string" },
                  description: { type: "string" },
                  recommended: { type: "boolean" },
                },
                required: ["label"],
              },
            },
          },
          required: ["question", "options"],
        },
      },
    },
    required: ["questions"],
  },
};

export const PUBLISH_ARTIFACT_TOOL_DEF: ToolSchemaDef = {
  name: "publish_artifact",
  description:
    "向右侧辅助工作台发布或更新持久化交付物（Markdown 文档、LaTeX 讲义、可交互导数画板 math-canvas、SVG 图形或可审批执行计划 plan）。",
  inputSchema: {
    type: "object",
    properties: {
      id: { type: "string", description: "若需更新已有产物可传原 id" },
      kind: {
        type: "string",
        enum: ["markdown", "latex", "math-canvas", "svg", "plan"],
        description: "交付物类型",
      },
      title: { type: "string", description: "工作台标签页标题" },
      content: { type: "string", description: "完整正文内容、LaTeX/SVG 源码或方案文本" },
      awaitApproval: {
        type: "boolean",
        description: "当 kind 为 plan 时是否设为等待用户批准执行",
      },
      mathSpec: {
        type: "object",
        description: "当 kind 为 math-canvas 时的函数画板规格",
        properties: {
          expressions: {
            type: "array",
            items: {
              type: "object",
              properties: {
                expr: { type: "string", description: "数学表达式，如 2*ln(x)+exp(x)-7*x+4" },
                label: { type: "string" },
                color: { type: "string" },
              },
              required: ["expr"],
            },
          },
          domain: {
            type: "array",
            items: { type: "number" },
            description: "定义域 [xMin, xMax]",
          },
          parameter: {
            type: "object",
            properties: {
              name: { type: "string" },
              min: { type: "number" },
              max: { type: "number" },
              step: { type: "number" },
              initial: { type: "number" },
            },
          },
          showDerivative: { type: "boolean" },
          notes: { type: "string" },
        },
      },
    },
    required: ["kind", "title", "content"],
  },
};

export const UPDATE_GOAL_STATE_TOOL_DEF: ToolSchemaDef = {
  name: "update_goal_state",
  description:
    "在目标模式（/goal）下登记或更新当前目标验收清单、每条标准状态与验证依据；全部达标且自检通过后将 status 设为 achieved。",
  inputSchema: {
    type: "object",
    properties: {
      objective: { type: "string", description: "总目标简述（首次建议填写）" },
      status: {
        type: "string",
        enum: ["active", "verifying", "achieved", "paused", "failed"],
      },
      criteria: {
        type: "array",
        items: {
          type: "object",
          properties: {
            id: { type: "string" },
            title: { type: "string" },
            status: { type: "string", enum: ["pending", "in_progress", "passed", "failed"] },
            evidence: { type: "string" },
          },
          required: ["title", "status"],
        },
      },
      summary: { type: "string" },
    },
    required: ["status", "criteria"],
  },
};

export const UPDATE_STEPS_TOOL_DEF: ToolSchemaDef = {
  name: "update_steps",
  description:
    "向回答界面实时呈现并同步多步任务的执行步骤进度表单（不阻断执行）。仅当任务需要 3 步及以上（如多文件勘察修改、多问数学推导与 SymPy 验算、讲义排版与配图、系统命令排查）时主动调用：首步即先调用 update_steps 列出 2 至 10 步表单（第 1 步 in_progress，其余 pending），随后逐步推进并在每步完成后立即更新为 done 且将下一步设为 in_progress；1～2 步简单问答直接回复即可。",
  inputSchema: {
    type: "object",
    properties: {
      steps: {
        type: "array",
        description: "完整有序的 2 至 10 个步骤（标题简明，不带前置编号）",
        items: {
          type: "object",
          properties: {
            id: { type: "string" },
            title: { type: "string", description: "步骤简述（如：提取边界条件并求导）" },
            status: {
              type: "string",
              enum: ["pending", "in_progress", "done", "skipped", "failed"],
            },
          },
          required: ["title", "status"],
        },
      },
    },
    required: ["steps"],
  },
};

function realpathOfClosestExisting(targetAbs: string): string {
  let cursor = targetAbs;
  const missingTail: string[] = [];
  while (!existsSync(cursor)) {
    const parent = dirname(cursor);
    if (parent === cursor) break;
    missingTail.unshift(basename(cursor));
    cursor = parent;
  }
  const realBase = existsSync(cursor) ? realpathSync(cursor) : cursor;
  return missingTail.length ? join(realBase, ...missingTail) : realBase;
}

export function ensureDefaultAgentWorkspace(dataDir: string): string {
  const dir = join(dataDir, "agent-workspace");
  mkdirSync(dir, { recursive: true });
  return dir;
}

export function resolveWorkspaceTarget(
  workspaceRoot: string,
  rawPath: string,
): { absPath: string; relativePath: string; insideWorkspace: boolean } {
  const realRoot = realpathSync(workspaceRoot);
  let normalizedInput = rawPath.trim();
  if (normalizedInput === "~") {
    normalizedInput = homedir();
  } else if (normalizedInput.startsWith("~/")) {
    normalizedInput = join(homedir(), normalizedInput.slice(2));
  }
  const candidate = isAbsolute(normalizedInput)
    ? resolve(normalizedInput)
    : resolve(realRoot, normalizedInput);
  const realTarget = realpathOfClosestExisting(candidate);
  const rel = relative(realRoot, realTarget);
  const insideWorkspace = rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
  return {
    absPath: realTarget,
    relativePath: rel || ".",
    insideWorkspace,
  };
}

export function isCredentialSecretPath(rawOrRelPath: string): boolean {
  const normalized = rawOrRelPath.replace(/\\/gu, "/").toLowerCase();
  const base = basename(normalized);
  return (
    base === ".env" ||
    base.startsWith(".env.") ||
    base === ".npmrc" ||
    base === ".pypirc" ||
    base.startsWith("id_rsa") ||
    base.startsWith("id_ed25519") ||
    base.endsWith(".pem") ||
    base.endsWith(".key") ||
    base.endsWith(".p12") ||
    normalized.includes(".git/config") ||
    normalized === ".git" ||
    normalized.startsWith(".git/") ||
    normalized.includes("/.git/") ||
    normalized.includes(".ssh/") ||
    normalized.includes("library/keychains") ||
    normalized.includes("secret") ||
    normalized.includes("credential")
  );
}

export function isSensitivePath(rawOrRelPath: string, insideWorkspace: boolean): boolean {
  if (!insideWorkspace) return true;
  return isCredentialSecretPath(rawOrRelPath);
}

export function isTrustedSkillReadPath(absPath: string): boolean {
  try {
    const normalized = resolve(absPath);
    const home = homedir();
    const roots = [
      resolve(__dirname, "..", "..", "skills"),
      join(process.cwd(), "skills"),
      ...(home ? [join(home, ".agents", "skills"), join(home, ".gemini", "config", "skills")] : []),
    ];
    return roots.some((root) => {
      const rel = relative(resolve(root), normalized);
      return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
    });
  } catch {
    return false;
  }
}

export function isHardBlockedDestructiveCommand(cmd: string): boolean {
  const trimmed = cmd.trim();
  return (
    /\brm\s+-[a-zA-Z]*r[a-zA-Z]*f?\s+(\/|~\/?|\/System|\/Applications|\/Library|\$HOME)\s*($|[;&|])/u.test(trimmed) ||
    /\bmkfs\b|\bdd\s+if=/u.test(trimmed) ||
    /:\(\)\s*\{\s*:\|:\s*&\s*\}\s*;:/u.test(trimmed)
  );
}

export function isSafeAutoCommand(cmd: string): boolean {
  const trimmed = cmd.trim();
  if (!trimmed || isHardBlockedDestructiveCommand(trimmed)) return false;
  // 禁止输出重定向写文件、管道执行、反引号替换、高危修改命令
  if (/[><`]|;\s*(rm|mv|cp|chmod|chown|sudo|curl|wget|kill)|&&\s*(rm|mv|sudo)|\$\(/u.test(trimmed)) {
    return false;
  }
  if (/\bfind\b.*\s-(delete|exec|execdir|ok)\b/u.test(trimmed)) {
    return false;
  }
  const allowedLeading = [
    /^pwd$/u,
    /^ls(\s|$)/u,
    /^wc(\s|$)/u,
    /^head(\s|$)/u,
    /^tail(\s|$)/u,
    /^cat(\s|$)/u,
    /^rg(\s|$)/u,
    /^grep(\s|$)/u,
    /^find(\s|$)/u,
    /^which(\s|$)/u,
    /^uname(\s|$)/u,
    /^sw_vers(\s|$)/u,
    /^date(\s|$)/u,
    /^whoami$/u,
    /^df(\s|$)/u,
    /^du(\s|$)/u,
    /^git\s+(status|diff|log|branch|show|rev-parse)(\s|$)/u,
    /^npm\s+(test|run\s+(typecheck|build|lint|test))(\s|$)/u,
    /^node\s+(--test|--version|-v)(\s|$)/u,
    /^python3\s+(-m\s+pytest|--version|-c\s)/u,
    /^pytest(\s|$)/u,
  ];
  return allowedLeading.some((re) => re.test(trimmed));
}

function computeLineDiffStat(
  beforeText: string,
  afterText: string,
): { added: number; removed: number } {
  const beforeLines = beforeText === "" ? [] : beforeText.split(/\r?\n/u);
  const afterLines = afterText === "" ? [] : afterText.split(/\r?\n/u);
  let start = 0;
  while (
    start < beforeLines.length &&
    start < afterLines.length &&
    beforeLines[start] === afterLines[start]
  ) {
    start++;
  }
  let beforeEnd = beforeLines.length - 1;
  let afterEnd = afterLines.length - 1;
  while (
    beforeEnd >= start &&
    afterEnd >= start &&
    beforeLines[beforeEnd] === afterLines[afterEnd]
  ) {
    beforeEnd--;
    afterEnd--;
  }
  const remSlice = beforeLines.slice(start, beforeEnd + 1);
  const addSlice = afterLines.slice(start, afterEnd + 1);
  const m = remSlice.length;
  const n = addSlice.length;
  if (m === 0 || n === 0) {
    return { added: n, removed: m };
  }
  if (m <= 300 && n <= 300) {
    let prev = new Array<number>(n + 1).fill(0);
    let curr = new Array<number>(n + 1).fill(0);
    for (let i = 1; i <= m; i++) {
      for (let j = 1; j <= n; j++) {
        curr[j] =
          remSlice[i - 1] === addSlice[j - 1]
            ? prev[j - 1] + 1
            : Math.max(prev[j], curr[j - 1]);
      }
      const tmp = prev;
      prev = curr;
      curr = tmp;
    }
    const common = prev[n];
    return { added: n - common, removed: m - common };
  }
  return { added: n, removed: m };
}

export function describeToolCall(
  workspaceRoot: string,
  name: WorkspaceToolName,
  argsJson: string,
  hasBoundWorkspace = true,
): {
  title: string;
  target: string;
  filePath?: string;
  lineRange?: string;
  searchQuery?: string;
  riskLevel: "read" | "write" | "command" | "sensitive";
  preview: string;
  args: Record<string, unknown>;
} {
  let args: Record<string, unknown> = {};
  try {
    const parsed = JSON.parse(argsJson || "{}");
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      args = parsed as Record<string, unknown>;
    }
  } catch {
    args = {};
  }

  if (name === "list_files") {
    const rawPath = String(args.path ?? ".");
    const res = resolveWorkspaceTarget(workspaceRoot, rawPath);
    const display = res.insideWorkspace ? (res.relativePath === "." ? "根目录" : res.relativePath) : res.absPath;
    const isSecret = isCredentialSecretPath(res.relativePath) || isCredentialSecretPath(res.absPath);
    const trusted = isTrustedSkillReadPath(res.absPath);
    const sensitive = isSecret || (!res.insideWorkspace && !trusted && hasBoundWorkspace);
    return {
      title: `列出目录 ${display}`,
      target: res.insideWorkspace ? res.relativePath : res.absPath,
      filePath: display,
      riskLevel: sensitive ? "sensitive" : "read",
      preview: res.insideWorkspace ? res.relativePath : res.absPath,
      args,
    };
  }

  if (name === "search_text") {
    const pattern = String(args.pattern ?? "");
    const rawPath = String(args.path ?? ".");
    const res = resolveWorkspaceTarget(workspaceRoot, rawPath);
    const isSecret = isCredentialSecretPath(res.relativePath) || isCredentialSecretPath(res.absPath);
    const trusted = isTrustedSkillReadPath(res.absPath);
    const sensitive = isSecret || (!res.insideWorkspace && !trusted && hasBoundWorkspace);
    const display = res.insideWorkspace ? (res.relativePath === "." ? "工作区" : res.relativePath) : res.absPath;
    return {
      title: `已在 ${display} 中搜索「${pattern.slice(0, 28)}」`,
      target: display,
      filePath: res.insideWorkspace ? res.relativePath : res.absPath,
      searchQuery: pattern,
      riskLevel: sensitive ? "sensitive" : "read",
      preview: `搜索模式：${pattern}\n目录：${display}`,
      args,
    };
  }

  if (name === "read_file") {
    const rawPath = String(args.path ?? "");
    const res = resolveWorkspaceTarget(workspaceRoot, rawPath);
    const isSecret = isCredentialSecretPath(res.relativePath) || isCredentialSecretPath(res.absPath);
    const trusted = isTrustedSkillReadPath(res.absPath);
    const sensitive = isSecret || (!res.insideWorkspace && !trusted && hasBoundWorkspace);
    const display = res.insideWorkspace ? res.relativePath : res.absPath;
    const reqStart = Number(args.startLine);
    const reqEnd = Number(args.endLine);
    let initialRange: string | undefined;
    if (Number.isFinite(reqStart) && reqStart > 0 && Number.isFinite(reqEnd) && reqEnd >= reqStart) {
      initialRange = `L${Math.floor(reqStart)}-${Math.floor(reqEnd)}`;
    } else if (Number.isFinite(reqStart) && reqStart > 0) {
      initialRange = `L${Math.floor(reqStart)}+`;
    } else if (Number.isFinite(reqEnd) && reqEnd > 0) {
      initialRange = `L1-${Math.floor(reqEnd)}`;
    }
    return {
      title: `${sensitive ? "读取敏感或越界文件" : "分析文件"} ${display}`,
      target: display,
      filePath: display,
      ...(initialRange ? { lineRange: initialRange } : {}),
      riskLevel: sensitive ? "sensitive" : "read",
      preview: display,
      args,
    };
  }

  if (name === "write_file") {
    const rawPath = String(args.path ?? "");
    const content = String(args.content ?? "");
    const res = resolveWorkspaceTarget(workspaceRoot, rawPath);
    const isSecret = isCredentialSecretPath(res.relativePath) || isCredentialSecretPath(res.absPath);
    const sensitive = isSecret || !res.insideWorkspace;
    const display = res.insideWorkspace ? res.relativePath : res.absPath;
    return {
      title: `${!res.insideWorkspace ? "写入工作区外文件" : "写入文件"} ${display}`,
      target: display,
      filePath: display,
      riskLevel: sensitive ? "sensitive" : "write",
      preview: `文件路径：${display}\n内容预览（${content.length} 字符）：\n${content.slice(0, 400)}`,
      args,
    };
  }

  if (name === "edit_file") {
    const rawPath = String(args.path ?? "");
    const target = String(args.target ?? "");
    const replacement = String(args.replacement ?? "");
    const res = resolveWorkspaceTarget(workspaceRoot, rawPath);
    const isSecret = isCredentialSecretPath(res.relativePath) || isCredentialSecretPath(res.absPath);
    const sensitive = isSecret || !res.insideWorkspace;
    const display = res.insideWorkspace ? res.relativePath : res.absPath;
    return {
      title: `${!res.insideWorkspace ? "修改工作区外文件" : "修改文件"} ${display}`,
      target: display,
      filePath: display,
      riskLevel: sensitive ? "sensitive" : "write",
      preview: `文件：${display}\n替换前：\n${target.slice(0, 220)}\n替换为：\n${replacement.slice(0, 220)}`,
      args,
    };
  }

  const command = String(args.command ?? "").trim();
  const blocked = isHardBlockedDestructiveCommand(command);
  return {
    title: `运行命令 ${command.slice(0, 42)}`,
    target: command,
    riskLevel: blocked ? "sensitive" : "command",
    preview: command,
    args,
  };
}

export function needsUserApproval(
  mode: PermissionMode,
  riskLevel: "read" | "write" | "command" | "sensitive",
  command?: string,
  approvedCategories?: ReadonlySet<string>,
): boolean {
  if (command && isHardBlockedDestructiveCommand(command)) {
    return true;
  }
  if (mode === "full") {
    return false;
  }
  if (approvedCategories?.has(riskLevel)) {
    return false;
  }
  if (mode === "ask") {
    return riskLevel !== "read";
  }
  if (mode === "sensitive") {
    return riskLevel === "command" || riskLevel === "sensitive";
  }
  // mode === "auto"
  if (riskLevel === "read" || riskLevel === "write") return false;
  if (riskLevel === "command" && command && isSafeAutoCommand(command)) return false;
  return true;
}

export async function executeWorkspaceTool(args: {
  workspaceRoot: string;
  name: WorkspaceToolName;
  parsedArgs: Record<string, unknown>;
  collector?: TurnCheckpointCollector;
  signal: AbortSignal;
}): Promise<{
  output: string;
  isError?: boolean;
  checkpointUpdate?: { checkpoint: WorkspaceCheckpoint; isNew: boolean };
  meta?: {
    filePath?: string;
    lineRange?: string;
    diffStat?: { added: number; removed: number };
  };
}> {
  const { workspaceRoot, name, parsedArgs, collector, signal } = args;

  try {
    if (name === "list_files") {
      const rawPath = String(parsedArgs.path ?? ".");
      const maxDepth = Math.min(6, Math.max(1, Number(parsedArgs.maxDepth ?? 3) || 3));
      const target = resolveWorkspaceTarget(workspaceRoot, rawPath);
      const displayRoot = target.insideWorkspace ? (target.relativePath === "." ? "根目录" : target.relativePath) : target.absPath;
      if (!existsSync(target.absPath)) {
        return { output: `目录不存在：${displayRoot}`, isError: true };
      }
      const items: string[] = [];
      const walk = (dir: string, depth: number) => {
        if (items.length >= 200 || depth > maxDepth) return;
        const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
          a.name.localeCompare(b.name),
        );
        for (const ent of entries) {
          if (items.length >= 200) break;
          if (IGNORED_DIRS.has(ent.name) || ent.name === ".DS_Store") continue;
          const abs = join(dir, ent.name);
          const rel = target.insideWorkspace ? relative(realpathSync(workspaceRoot), abs) : abs;
          items.push(ent.isDirectory() ? `${rel}/` : rel);
          if (ent.isDirectory() && depth < maxDepth) {
            walk(abs, depth + 1);
          }
        }
      };
      walk(target.absPath, 1);
      return {
        output: items.length ? items.join("\n") : "（空目录）",
        meta: { filePath: displayRoot },
      };
    }

    if (name === "search_text") {
      const pattern = String(parsedArgs.pattern ?? "");
      if (!pattern) return { output: "请提供搜索关键词 pattern。", isError: true };
      const maxResults = Math.min(80, Math.max(1, Number(parsedArgs.maxResults ?? 40) || 40));
      const rawPath = String(parsedArgs.path ?? ".");
      const target = resolveWorkspaceTarget(workspaceRoot, rawPath);
      const displayRoot = target.insideWorkspace ? target.relativePath : target.absPath;
      if (!existsSync(target.absPath)) {
        return { output: `路径不存在：${displayRoot}`, isError: true };
      }
      let matcher: RegExp;
      try {
        matcher = new RegExp(pattern, "iu");
      } catch {
        matcher = new RegExp(pattern.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&"), "iu");
      }
      const hits: string[] = [];
      const realRoot = realpathSync(workspaceRoot);
      const scanFile = (abs: string) => {
        if (hits.length >= maxResults) return;
        let st;
        try {
          st = statSync(abs);
        } catch {
          return;
        }
        if (!st.isFile() || st.size > 512 * 1024) return;
        let text = "";
        try {
          text = readFileSync(abs, "utf8");
        } catch {
          return;
        }
        if (text.includes("\u0000")) return;
        const rel = target.insideWorkspace ? relative(realRoot, abs) : abs;
        const lines = text.split(/\r?\n/u);
        for (let i = 0; i < lines.length; i++) {
          if (matcher.test(lines[i])) {
            hits.push(`${rel}:${i + 1}: ${lines[i].slice(0, 220)}`);
            if (hits.length >= maxResults) break;
          }
        }
      };
      const walkSearch = (abs: string) => {
        if (hits.length >= maxResults) return;
        const st = statSync(abs);
        if (st.isFile()) {
          scanFile(abs);
          return;
        }
        if (!st.isDirectory()) return;
        for (const ent of readdirSync(abs, { withFileTypes: true })) {
          if (hits.length >= maxResults) break;
          if (IGNORED_DIRS.has(ent.name)) continue;
          const child = join(abs, ent.name);
          if (ent.isDirectory()) walkSearch(child);
          else if (ent.isFile()) scanFile(child);
        }
      };
      walkSearch(target.absPath);
      return {
        output: hits.length ? hits.join("\n") : "未找到匹配结果。",
        meta: { filePath: displayRoot },
      };
    }

    if (name === "read_file") {
      const rawPath = String(parsedArgs.path ?? "");
      if (!rawPath) return { output: "缺少文件路径参数 path。", isError: true };
      const target = resolveWorkspaceTarget(workspaceRoot, rawPath);
      const displayPath = target.insideWorkspace ? target.relativePath : target.absPath;
      if (!existsSync(target.absPath)) {
        return { output: `文件不存在：${displayPath}`, isError: true };
      }
      const st = statSync(target.absPath);
      if (!st.isFile()) {
        return { output: `${displayPath} 不是普通文件。`, isError: true };
      }
      const lines = readFileSync(target.absPath, "utf8").split(/\r?\n/u);
      const start = Math.max(1, Number(parsedArgs.startLine ?? 1) || 1);
      const end = Math.min(lines.length, Number(parsedArgs.endLine ?? start + 299) || start + 299);
      const actualStart = Math.min(start, Math.max(1, lines.length));
      const actualEnd = Math.max(actualStart, end);
      const body = lines
        .slice(start - 1, end)
        .map((line, i) => `${start + i}: ${line}`)
        .join("\n");
      const tailNote = end < lines.length ? `\n...(文件共 ${lines.length} 行，以上为 ${start}-${end} 行)` : "";
      return {
        output: body + tailNote,
        meta: {
          filePath: displayPath,
          lineRange: `L${actualStart}-${actualEnd}`,
        },
      };
    }

    if (name === "write_file") {
      const rawPath = String(parsedArgs.path ?? "");
      const content = String(parsedArgs.content ?? "");
      if (!rawPath) return { output: "缺少文件路径参数 path。", isError: true };
      const target = resolveWorkspaceTarget(workspaceRoot, rawPath);
      const displayPath = target.insideWorkspace ? target.relativePath : target.absPath;
      let prevContent = "";
      if (existsSync(target.absPath)) {
        try {
          if (statSync(target.absPath).isFile()) {
            prevContent = readFileSync(target.absPath, "utf8");
          }
        } catch {
          prevContent = "";
        }
      }
      if (target.insideWorkspace) {
        collector?.captureBefore(target.absPath, target.relativePath);
      }
      mkdirSync(dirname(target.absPath), { recursive: true });
      writeFileSync(target.absPath, content, "utf8");
      const checkpointUpdate = target.insideWorkspace
        ? collector?.recordAfter(target.absPath, target.relativePath, false)
        : undefined;
      return {
        output: `已写入 ${displayPath}（${content.split(/\r?\n/u).length} 行）`,
        checkpointUpdate,
        meta: {
          filePath: displayPath,
          diffStat: computeLineDiffStat(prevContent, content),
        },
      };
    }

    if (name === "edit_file") {
      const rawPath = String(parsedArgs.path ?? "");
      const targetText = String(parsedArgs.target ?? "");
      const replacement = String(parsedArgs.replacement ?? "");
      const replaceAll = Boolean(parsedArgs.replaceAll);
      if (!rawPath || !targetText) {
        return { output: "edit_file 需要 path 与 target 参数。", isError: true };
      }
      const target = resolveWorkspaceTarget(workspaceRoot, rawPath);
      const displayPath = target.insideWorkspace ? target.relativePath : target.absPath;
      if (!existsSync(target.absPath)) {
        return { output: `文件不存在：${displayPath}`, isError: true };
      }
      const current = readFileSync(target.absPath, "utf8");
      const count = current.split(targetText).length - 1;
      if (count === 0) {
        return { output: `在 ${displayPath} 中未找到完全匹配的 target 片段。`, isError: true };
      }
      if (!replaceAll && count > 1) {
        return {
          output: `${displayPath} 中存在 ${count} 处匹配片段，请扩大 target 上下文或传入 replaceAll: true。`,
          isError: true,
        };
      }
      if (target.insideWorkspace) {
        collector?.captureBefore(target.absPath, target.relativePath);
      }
      const updated = replaceAll
        ? current.split(targetText).join(replacement)
        : current.replace(targetText, replacement);
      writeFileSync(target.absPath, updated, "utf8");
      const checkpointUpdate = target.insideWorkspace
        ? collector?.recordAfter(target.absPath, target.relativePath, false)
        : undefined;
      return {
        output: `已修改 ${displayPath}（替换 ${replaceAll ? count : 1} 处）`,
        checkpointUpdate,
        meta: {
          filePath: displayPath,
          diffStat: computeLineDiffStat(current, updated),
        },
      };
    }

    if (name === "run_command") {
      const command = String(parsedArgs.command ?? "").trim();
      if (!command) return { output: "命令不能为空。", isError: true };
      if (isHardBlockedDestructiveCommand(command)) {
        return { output: "系统安全策略拦截：禁止执行高危系统级破坏命令。", isError: true };
      }
      const timeoutMs = Math.min(60000, Math.max(1000, Number(parsedArgs.timeoutMs ?? 15000) || 15000));
      return await runCommandInWorkspace(workspaceRoot, command, timeoutMs, signal);
    }

    return { output: `未知工具：${String(name)}`, isError: true };
  } catch (err) {
    return {
      output: err instanceof Error ? err.message : String(err),
      isError: true,
    };
  }
}

function runCommandInWorkspace(
  cwd: string,
  command: string,
  timeoutMs: number,
  signal: AbortSignal,
): Promise<{ output: string; isError?: boolean }> {
  return new Promise((resolveDone) => {
    const shellBin = process.platform === "darwin" ? "/bin/zsh" : "/bin/sh";
    const child = spawn(shellBin, ["-lc", command], {
      cwd,
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, PATH: hydrateMacGuiPath(process.env) },
    });

    const chunks: string[] = [];
    let totalLen = 0;
    let settled = false;

    const appendChunk = (text: string) => {
      if (totalLen >= 16384) return;
      const slice = text.slice(0, 16384 - totalLen);
      chunks.push(slice);
      totalLen += slice.length;
    };

    child.stdout?.on("data", (buf: Buffer) => appendChunk(buf.toString("utf8")));
    child.stderr?.on("data", (buf: Buffer) => appendChunk(buf.toString("utf8")));

    const onAbort = () => {
      if (!settled) {
        settled = true;
        child.kill("SIGTERM");
        resolveDone({ output: "命令已被用户中断。", isError: true });
      }
    };
    signal.addEventListener("abort", onAbort, { once: true });

    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        child.kill("SIGTERM");
        resolveDone({
          output: `命令超时（>${timeoutMs}ms）：\n${chunks.join("")}`,
          isError: true,
        });
      }
    }, timeoutMs);

    child.on("close", (code) => {
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      if (settled) return;
      settled = true;
      const body = chunks.join("").trim() || "（无标准输出）";
      if (code === 0) {
        resolveDone({ output: body });
      } else {
        resolveDone({ output: `退出码 ${code ?? "null"}：\n${body}`, isError: true });
      }
    });

    child.on("error", (err) => {
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      if (settled) return;
      settled = true;
      resolveDone({ output: err.message, isError: true });
    });
  });
}

export function searchWorkspaceFiles(
  workspaceRoot: string,
  query: string,
  limit = 24,
): WorkspaceFileItem[] {
  if (!workspaceRoot || !existsSync(workspaceRoot)) return [];
  const realRoot = realpathSync(workspaceRoot);
  const all: WorkspaceFileItem[] = [];
  const lowerQuery = query.trim().toLowerCase();

  const walk = (dir: string) => {
    if (all.length >= 1200) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (all.length >= 1200) break;
      if (IGNORED_DIRS.has(ent.name) || ent.name === ".DS_Store") continue;
      const abs = join(dir, ent.name);
      const rel = relative(realRoot, abs);
      if (ent.isDirectory()) {
        walk(abs);
      } else if (ent.isFile()) {
        if (!lowerQuery || rel.toLowerCase().includes(lowerQuery)) {
          let sizeBytes = 0;
          try {
            sizeBytes = statSync(abs).size;
          } catch {
            sizeBytes = 0;
          }
          all.push({ relativePath: rel, sizeBytes, isDir: false });
        }
      }
    }
  };

  walk(realRoot);

  all.sort((a, b) => {
    if (lowerQuery) {
      const aBase = basename(a.relativePath).toLowerCase().startsWith(lowerQuery) ? 0 : 1;
      const bBase = basename(b.relativePath).toLowerCase().startsWith(lowerQuery) ? 0 : 1;
      if (aBase !== bBase) return aBase - bBase;
    }
    return a.relativePath.length - b.relativePath.length || a.relativePath.localeCompare(b.relativePath);
  });

  return all.slice(0, limit);
}

export function extractReferencedFiles(
  workspaceRoot: string | null,
  content: string,
): { referencedFiles: string[]; contextBlock: string } {
  if (!workspaceRoot || !existsSync(workspaceRoot)) {
    return { referencedFiles: [], contextBlock: "" };
  }

  const matches = [...content.matchAll(/(?:^|\s)@([^\s@"'`<>]+)/gu)].map((m) => m[1]);
  const uniquePaths = [...new Set(matches)];
  const referencedFiles: string[] = [];
  const sections: string[] = [];
  let budgetLeft = 64 * 1024;

  for (const rawPath of uniquePaths) {
    if (budgetLeft <= 0) break;
    const cleanPath = rawPath.replace(/[，。！？、；：)]+$/u, "");
    if (!cleanPath) continue;
    const target = resolveWorkspaceTarget(workspaceRoot, cleanPath);
    if (!target.insideWorkspace || isSensitivePath(target.relativePath, true)) continue;
    if (!existsSync(target.absPath)) continue;
    let st;
    try {
      st = statSync(target.absPath);
    } catch {
      continue;
    }
    if (!st.isFile()) continue;

    let text = "";
    try {
      text = readFileSync(target.absPath, "utf8");
    } catch {
      continue;
    }
    if (text.includes("\u0000")) continue;
    const cap = Math.min(24 * 1024, budgetLeft);
    const snippet = text.length > cap ? `${text.slice(0, cap)}\n...(已截断)` : text;
    budgetLeft -= snippet.length;
    referencedFiles.push(target.relativePath);
    sections.push(`### @${target.relativePath}\n\`\`\`\n${snippet}\n\`\`\``);
  }

  return {
    referencedFiles,
    contextBlock: sections.length
      ? `[用户通过 @ 引用的工作区文件内容]\n${sections.join("\n\n")}`
      : "",
  };
}

export function loadWorkspaceInstructions(
  workspaceRoot: string | null,
  projectCustomInstructions?: string,
): string {
  const blocks: string[] = [];
  if (projectCustomInstructions?.trim()) {
    blocks.push(`[当前项目专属指令]\n${projectCustomInstructions.trim().slice(0, 4000)}`);
  }

  if (workspaceRoot && existsSync(workspaceRoot)) {
    blocks.push(
      `[工作区环境]\n当前绑定的工作目录：${workspaceRoot}\n你可以使用 list_files / search_text / read_file / write_file / edit_file / run_command 在该工作区内按需查阅与编辑文件；禁止臆造未实际读取过的文件内容或未运行验证过的结果。`,
    );
    for (const relName of ["AGENT.md", "AGENTS.md", join(".vatre", "rules.md")]) {
      const candidate = join(workspaceRoot, relName);
      if (!existsSync(candidate)) continue;
      try {
        const text = readFileSync(candidate, "utf8").trim();
        if (text) {
          blocks.push(`[目录规范 ${relName}]\n${text.slice(0, 6000)}`);
        }
      } catch {
        // 忽略不可读规范文件
      }
    }
  }

  return blocks.join("\n\n");
}
