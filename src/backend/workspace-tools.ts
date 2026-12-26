import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { repairAndParseToolArgs } from "../shared/path-utils";
import type {
  PermissionMode,
  WorkspaceCheckpoint,
  WorkspaceFileItem,
  WorkspaceToolName,
} from "../shared/protocol";
import { computeLineDelta, type TurnCheckpointCollector } from "./checkpoint-store";
import { buildUnifiedDiff, truncateDiffForToolOutput } from "../shared/unified-diff";
import type { ToolSchemaDef } from "./providers/types";
import { applySmartTextEdit, executeShellCommandInWorkspace } from "./workspace-edit-exec";
import { withWorkspaceWriteLock } from "./workspace-lock";
import { errorMessage } from "../shared/errors";
import { clampIntArg, type IntArgSpec } from "./tools/int-arg";
import { realpathOfClosestExisting } from "./real-path";
import { resolveBundledSkillsDir } from "./data-dir";

const LIST_DEPTH_ARG = { def: 3, min: 1, max: 6 } satisfies IntArgSpec;
const SEARCH_RESULTS_ARG = { def: 40, min: 1, max: 80 } satisfies IntArgSpec;
const COMMAND_TIMEOUT_ARG = { def: 60000, min: 1000, max: 180000 } satisfies IntArgSpec;

/** 递归扫描工作区（列目录、全文检索、代码智能、题库）时统一跳过的依赖与构建目录。 */
export const WORKSPACE_SCAN_IGNORED_DIRS: ReadonlySet<string> = new Set([
  ".git",
  "node_modules",
  "dist",
  ".next",
  "__pycache__",
  ".venv",
]);

/**
 * 在目标路径（文件或目录）下逐行匹配：跳过忽略目录、不可读条目、>512KB 与二进制文件，
 * 命中格式 `路径:行号: 行内容`（工作区内为相对路径），达到 maxResults 即停。
 */
export function grepWorkspace(
  workspaceRoot: string,
  target: { absPath: string; insideWorkspace: boolean },
  matcher: RegExp,
  opts: { maxResults: number; lineChars: number; extFilter?: string },
): string[] {
  const { maxResults, lineChars, extFilter } = opts;
  const hits: string[] = [];
  const realRoot = realpathSync(workspaceRoot);
  const statOrNull = (abs: string) => {
    try {
      return statSync(abs);
    } catch {
      return null;
    }
  };
  const scanFile = (abs: string) => {
    if (hits.length >= maxResults) return;
    if (extFilter && !abs.toLowerCase().endsWith(extFilter)) return;
    const st = statOrNull(abs);
    if (!st || !st.isFile() || st.size > 512 * 1024) return;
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
      if (matcher.test(lines[i]!)) {
        hits.push(`${rel}:${i + 1}: ${lines[i]!.slice(0, lineChars)}`);
        if (hits.length >= maxResults) break;
      }
    }
  };
  const walk = (abs: string) => {
    if (hits.length >= maxResults) return;
    const st = statOrNull(abs);
    if (!st) return;
    if (st.isFile()) {
      scanFile(abs);
      return;
    }
    if (!st.isDirectory()) return;
    for (const ent of readdirSync(abs, { withFileTypes: true })) {
      if (hits.length >= maxResults) break;
      if (WORKSPACE_SCAN_IGNORED_DIRS.has(ent.name)) continue;
      const child = join(abs, ent.name);
      // 目录检索不展开凭据文件内容：与 read_file 的凭据规则一致，需看内容时须显式读取并经审批。
      if (isCredentialSecretPath(relative(target.absPath, child))) continue;
      if (ent.isDirectory()) walk(child);
      else if (ent.isFile()) scanFile(child);
    }
  };
  walk(target.absPath);
  return hits;
}

/** 展开 `~` / `~/…` 为当前用户主目录；其它输入原样返回。 */
export function expandHomePath(raw: string): string {
  if (raw === "~") return homedir();
  if (raw.startsWith("~/")) return join(homedir(), raw.slice(2));
  return raw;
}

export const WORKSPACE_TOOL_DEFS: ToolSchemaDef[] = [
  {
    name: "list_files",
    description: "列出工作区或指定本机目录（支持 ~ 或绝对路径）下的文件与文件夹（最多 200 项）。",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "相对工作目录的子路径，或本机绝对/~/路径，留空表示当前工作目录" },
        maxDepth: { type: "integer", description: `最大遍历深度，默认 ${LIST_DEPTH_ARG.def}，最大 ${LIST_DEPTH_ARG.max}` },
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
        maxResults: { type: "integer", description: `最大匹配条数，默认 ${SEARCH_RESULTS_ARG.def}` },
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
        timeoutMs: { type: "integer", description: `超时毫秒数（默认 ${COMMAND_TIMEOUT_ARG.def}，上限 ${COMMAND_TIMEOUT_ARG.max}）` },
        sandbox: { type: "boolean", description: "是否在 macOS 沙盒中限制写入仅限当前工作区及临时目录（默认 false）" },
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
    "向回答界面实时呈现并同步多步任务的执行步骤进度表单（不阻断执行）。支持通过 dependsOn 声明步骤前置依赖、通过 note 标注结果/反馈说明，并在结果偏离预期时通过 adjustmentReason 动态调整计划。仅当任务需要 3 步及以上时主动调用；1～2 步简单问答直接回复即可。",
  inputSchema: {
    type: "object",
    properties: {
      adjustmentReason: {
        type: "string",
        description: "如中途根据执行反馈动态增删、重排或修改了后续步骤，填写调整原因",
      },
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
            dependsOn: {
              type: "array",
              items: { type: "string" },
              description: "可选前置依赖步骤 ID 列表（如 [\"step_1\"]）",
            },
            note: {
              type: "string",
              description: "可选该步骤的检查产出或偏离说明",
            },
          },
          required: ["title", "status"],
        },
      },
    },
    required: ["steps"],
  },
};

export function ensureDefaultAgentWorkspace(dataDir: string): string {
  const dir = join(dataDir, "agent-workspace");
  mkdirSync(dir, { recursive: true });
  return dir;
}

export function resolveWorkspaceTarget(
  workspaceRoot: string,
  rawPath: string,
): {
  absPath: string;
  relativePath: string;
  insideWorkspace: boolean;
  /** 面向用户的路径：工作区内为相对路径，越界为绝对路径。 */
  displayPath: string;
} {
  const realRoot = realpathSync(workspaceRoot);
  const normalizedInput = expandHomePath(rawPath.trim());
  const candidate = isAbsolute(normalizedInput)
    ? resolve(normalizedInput)
    : resolve(realRoot, normalizedInput);
  const realTarget = realpathOfClosestExisting(candidate);
  const rel = relative(realRoot, realTarget);
  const insideWorkspace = rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
  const relativePath = rel || ".";
  return { absPath: realTarget, relativePath, insideWorkspace, displayPath: insideWorkspace ? relativePath : realTarget };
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
    // 任意层级的 .git 条目（目录或 gitfile）及其内部
    normalized.split("/").includes(".git") ||
    normalized.includes(".git/config") ||
    normalized.includes(".ssh/") ||
    normalized.includes("library/keychains") ||
    normalized.includes("secret") ||
    normalized.includes("credential")
  );
}

type ResolvedTarget = ReturnType<typeof resolveWorkspaceTarget>;

const isSecretTarget = (res: ResolvedTarget) =>
  isCredentialSecretPath(res.relativePath) || isCredentialSecretPath(res.absPath);

/** 读取类工具的敏感判定：凭据路径，或已绑定工作区时越界且不在受信技能目录。 */
function isSensitiveReadTarget(res: ResolvedTarget, hasBoundWorkspace: boolean): boolean {
  return isSecretTarget(res) || (!res.insideWorkspace && hasBoundWorkspace && !isTrustedSkillReadPath(res.absPath));
}

/**
 * 写入类工具的敏感判定：凭据路径（含任意层级 `.git/`，大小写不敏感，见 isCredentialSecretPath）或工作区外。
 * 写入 `.git/`（配置、钩子、属性驱动）可让后续免审的只读 git 命令执行任意程序。
 */
function isSensitiveWriteTarget(res: ResolvedTarget): boolean {
  return isSecretTarget(res) || !res.insideWorkspace;
}

/**
 * 按原始路径判定写入目标是否敏感（工作区外或凭据路径）：所有写文件的工具共用同一条规则，
 * 内置 write_file / edit_file 与扩展文档工具（Office、讲义、绘图、OCR 写回）一致。无法解析时按敏感处理。
 */
export function isSensitiveWritePath(workspaceRoot: string, rawPath: string): boolean {
  try {
    return isSensitiveWriteTarget(resolveWorkspaceTarget(workspaceRoot, rawPath));
  } catch {
    return true;
  }
}

/** 按原始路径判定读取目标是否敏感：与 read_file 同一规则（凭据路径，或已绑定工作区时越界且不在受信技能目录）。 */
export function isSensitiveReadPath(workspaceRoot: string, rawPath: string, hasBoundWorkspace: boolean): boolean {
  try {
    return isSensitiveReadTarget(resolveWorkspaceTarget(workspaceRoot, rawPath), hasBoundWorkspace);
  } catch {
    return true;
  }
}

function isTrustedSkillReadPath(absPath: string): boolean {
  try {
    const normalized = resolve(absPath);
    const home = homedir();
    const bundledSkillsDir = resolveBundledSkillsDir();
    const roots = [
      ...(bundledSkillsDir ? [bundledSkillsDir] : []),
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

/**
 * 把命令解析为程序实际收到的参数（argv）：只接受空白分隔的「字面词」，词内可含整段单引号（shell 不在单引号内展开），
 * 引号在此去除。任何依赖白名单外字符的写法（串联、管道、重定向、变量 / 命令替换、zsh 的 =(…)、*(e:…:) 等）返回 null。
 */
function parseLiteralArgv(command: string): string[] | null {
  const word = String.raw`(?:[A-Za-z0-9_./,:=+@%~^-]|'[^'\n\r]*')+`;
  if (!new RegExp(String.raw`^${word}(?:[ \t]+${word})*$`, "u").test(command)) return null;
  const argv = command.split(/[ \t]+(?=(?:[^']*'[^']*')*[^']*$)/u).map((w) => w.replace(/'/gu, ""));
  // zsh 会把以 = 开头的词展开为命令路径（前置空引号 ''= 同样展开），按去引号后的参数判定
  if (argv.some((a) => a.startsWith("="))) return null;
  return argv;
}

/** 列出 / 查看类 git 子命令；branch 仅限列出（无参数或列出选项），建、删、改名分支须审批。 */
const GIT_READ_SUBCOMMANDS = new Set(["status", "diff", "log", "show", "rev-parse", "branch"]);
const GIT_BRANCH_LIST_FLAGS = new Set(["-a", "--all", "-r", "--remotes", "--list", "-l", "-v", "-vv", "--verbose", "--show-current"]);
/** 白名单命令中能写文件或执行外部程序的选项（按去引号后的参数判定，避免 '-exec' 之类绕过）。 */
const FIND_UNSAFE_OPTIONS = new Set(["-delete", "-exec", "-execdir", "-ok", "-okdir", "-fprint", "-fprint0", "-fprintf", "-fls"]);
const UNSAFE_LONG_OPTION_PREFIXES = ["--output", "--pre", "--ext-diff", "--textconv"];
/**
 * rg / grep 免审允许的长选项（白名单：rg 的 --pre、--hostname-bin 等会执行外部程序，黑名单屡被绕过）。
 * `--` 之后均为模式或路径，不再判定。
 */
const SEARCH_SAFE_LONG_OPTIONS = new Set([
  "after-context", "before-context", "binary", "case-sensitive", "color", "colour", "column", "context", "count",
  "count-matches", "encoding", "exclude", "exclude-dir", "extended-regexp", "files", "files-with-matches",
  "files-without-match", "fixed-strings", "follow", "glob", "heading", "help", "hidden", "iglob", "ignore-case",
  "include", "invert-match", "json", "line-number", "line-regexp", "max-columns", "max-count", "max-depth",
  "max-filesize", "multiline", "no-filename", "no-heading", "no-ignore", "no-line-number", "null", "only-matching",
  "perl-regexp", "quiet", "recursive", "regexp", "smart-case", "sort", "sortr", "stats", "text", "trim", "type",
  "type-list", "type-not", "unrestricted", "version", "vimgrep", "with-filename", "word-regexp",
]);

const DATE_SAFE_OPTIONS = new Set([
  "-u", "--utc", "--universal", "-R", "--rfc-email", "--iso-8601", "--rfc-3339", "-d", "--date", "-r", "--reference",
]);

function searchArgsAreSafe(args: readonly string[]): boolean {
  for (const a of args) {
    if (a === "--") return true;
    if (a.startsWith("--") && !SEARCH_SAFE_LONG_OPTIONS.has(a.slice(2).split("=")[0] ?? "")) return false;
  }
  return true;
}

/** 免审白名单中会执行项目代码的命令（测试运行器）：模型可先写测试 / 脚本再运行。 */
const PROJECT_CODE_RUNNERS = new Set(["npm", "node", "pytest", "python3"]);

/** 命令是否会执行项目代码（按去引号后的 argv 判定，与 isSafeAutoCommand 同一解析）。 */
function runsProjectCode(cmd: string): boolean {
  const argv = parseLiteralArgv(cmd.trim());
  return Boolean(argv && PROJECT_CODE_RUNNERS.has(argv[0] ?? ""));
}

export function isSafeAutoCommand(cmd: string): boolean {
  const trimmed = cmd.trim();
  if (!trimmed || isHardBlockedDestructiveCommand(trimmed)) return false;
  const argv = parseLiteralArgv(trimmed);
  if (!argv || argv.length === 0) return false;
  const [program, sub] = argv;
  const rest = argv.slice(1);
  if (rest.some((a) => UNSAFE_LONG_OPTION_PREFIXES.some((p) => a.startsWith(p)))) return false;
  // tail -f 会常驻；git --show-signature 会拉起 gpg。
  if (program === "tail" && rest.some((a) => /^-[A-Za-z0-9]*[fF]/u.test(a) || a.startsWith("--follow") || a === "--retry")) return false;
  if (program === "git" && rest.some((a) => a.startsWith("--show-signature") || /%G/u.test(a))) return false;
  switch (program) {
    case "pwd":
    case "whoami":
      return argv.length === 1;
    case "ls":
    case "wc":
    case "head":
    case "tail":
    case "cat":
    case "which":
    case "uname":
    case "sw_vers":
    case "df":
    case "du":
    case "pytest":
      return true;
    case "date":
      // 只读：选项白名单（GNU 接受 --se 之类缩写、macOS 接受数字位置参数，均会设置系统时间）。
      // -d / -r / -j -f 的取值紧随其后，按位置放行一个值；其余位置参数（macOS 设时间）一律拒绝。
      for (let i = 0; i < rest.length; i++) {
        const a = rest[i]!;
        if (a.startsWith("+") || /^-I[a-z]*$/u.test(a) || DATE_SAFE_OPTIONS.has(a.split("=")[0] ?? "") && a.includes("=")) continue;
        if (!DATE_SAFE_OPTIONS.has(a)) return false;
        if (["-d", "--date", "-r", "--reference"].includes(a)) i++;
      }
      return true;
    case "rg":
    case "grep":
      return searchArgsAreSafe(rest);
    case "find":
      return !rest.some((a) => FIND_UNSAFE_OPTIONS.has(a));
    case "git":
      if (!sub || !GIT_READ_SUBCOMMANDS.has(sub)) return false;
      return sub !== "branch" || argv.slice(2).every((a) => GIT_BRANCH_LIST_FLAGS.has(a));
    case "npm":
      return sub === "test" || (sub === "run" && ["typecheck", "build", "lint", "test"].includes(argv[2] ?? ""));
    case "node":
      return sub === "--test" || sub === "--version" || sub === "-v";
    case "python3":
      // python3 -c 可执行任意代码，不属于免审范围。
      return (sub === "-m" && argv[2] === "pytest") || sub === "--version";
    default:
      return false;
  }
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
  const args = repairAndParseToolArgs(argsJson).value;

  if (name === "list_files") {
    const rawPath = String(args.path ?? ".");
    const res = resolveWorkspaceTarget(workspaceRoot, rawPath);
    const display = res.insideWorkspace ? (res.relativePath === "." ? "根目录" : res.relativePath) : res.absPath;
    const sensitive = isSensitiveReadTarget(res, hasBoundWorkspace);
    return {
      title: `列出目录 ${display}`,
      target: res.displayPath,
      filePath: display,
      riskLevel: sensitive ? "sensitive" : "read",
      preview: res.displayPath,
      args,
    };
  }

  if (name === "search_text") {
    const pattern = String(args.pattern ?? "");
    const rawPath = String(args.path ?? ".");
    const res = resolveWorkspaceTarget(workspaceRoot, rawPath);
    const sensitive = isSensitiveReadTarget(res, hasBoundWorkspace);
    const display = res.insideWorkspace ? (res.relativePath === "." ? "工作区" : res.relativePath) : res.absPath;
    return {
      title: `已在 ${display} 中搜索「${pattern.slice(0, 28)}」`,
      target: display,
      filePath: res.displayPath,
      searchQuery: pattern,
      riskLevel: sensitive ? "sensitive" : "read",
      preview: `搜索模式：${pattern}\n目录：${display}`,
      args,
    };
  }

  if (name === "read_file") {
    const rawPath = String(args.path ?? "");
    const res = resolveWorkspaceTarget(workspaceRoot, rawPath);
    const sensitive = isSensitiveReadTarget(res, hasBoundWorkspace);
    const display = res.displayPath;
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
    const sensitive = isSensitiveWriteTarget(res);
    const display = res.displayPath;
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
    const sensitive = isSensitiveWriteTarget(res);
    const display = res.displayPath;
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

/**
 * 审批闸门的调用上下文。
 * - readOnly：本次调用只读取（敏感仅因读取工作区外 / 凭据路径）。P-13 决定：自动模式下读取一律免审（与 shell 只读命令一致）。
 * - unattended：会话属于定时自动化。P-14 决定：无人值守时运行项目代码的测试命令须审批。
 */
export interface ApprovalContext {
  readOnly?: boolean;
  unattended?: boolean;
}

export function needsUserApproval(
  mode: PermissionMode,
  riskLevel: "read" | "write" | "command" | "sensitive",
  command?: string,
  approvedCategories?: ReadonlySet<string>,
  context: ApprovalContext = {},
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
  if (riskLevel === "sensitive" && context.readOnly) return false;
  if (riskLevel === "command" && command && isSafeAutoCommand(command)) {
    return Boolean(context.unattended) && runsProjectCode(command);
  }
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
    fileActionKind?: "created" | "modified";
    diffPatch?: string;
  };
}> {
  const { workspaceRoot, name, parsedArgs, collector, signal } = args;

  try {
    if (name === "list_files") {
      const rawPath = String(parsedArgs.path ?? ".");
      const maxDepth = clampIntArg(parsedArgs.maxDepth, LIST_DEPTH_ARG);
      const target = resolveWorkspaceTarget(workspaceRoot, rawPath);
      const displayRoot = target.insideWorkspace ? (target.relativePath === "." ? "根目录" : target.relativePath) : target.absPath;
      if (!existsSync(target.absPath)) {
        return { output: `目录不存在：${displayRoot}`, isError: true };
      }
      const items: string[] = [];
      let skipped = 0;
      let truncated = false;
      const walk = (dir: string, depth: number) => {
        if (items.length >= 200 || depth > maxDepth) return;
        const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
          a.name.localeCompare(b.name),
        );
        for (const ent of entries) {
          if (items.length >= 200) { truncated = true; break; }
          if (WORKSPACE_SCAN_IGNORED_DIRS.has(ent.name) || ent.name === ".DS_Store") { skipped++; continue; }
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
        output: [
          items.length ? items.join("\n") : skipped ? "（无常规条目）" : "（空目录）",
          skipped ? "（已过滤 " + skipped + " 项缓存或忽略条目，目录并非空目录）" : "",
          truncated ? "（仅列出前 200 项，不能据此判定其他文件不存在）" : "",
        ].filter(Boolean).join("\n"),
        meta: { filePath: displayRoot },
      };
    }

    if (name === "search_text") {
      const pattern = String(parsedArgs.pattern ?? "");
      if (!pattern) return { output: "请提供搜索关键词 pattern。", isError: true };
      const maxResults = clampIntArg(parsedArgs.maxResults, SEARCH_RESULTS_ARG);
      const rawPath = String(parsedArgs.path ?? ".");
      const target = resolveWorkspaceTarget(workspaceRoot, rawPath);
      const displayRoot = target.displayPath;
      if (!existsSync(target.absPath)) {
        return { output: `路径不存在：${displayRoot}`, isError: true };
      }
      let matcher: RegExp;
      try {
        matcher = new RegExp(pattern, "iu");
      } catch {
        matcher = new RegExp(pattern.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&"), "iu");
      }
      const hits = grepWorkspace(workspaceRoot, target, matcher, { maxResults, lineChars: 220 });
      return {
        output: hits.length ? hits.join("\n") : "未找到匹配结果。",
        meta: { filePath: displayRoot },
      };
    }

    if (name === "read_file") {
      const rawPath = String(parsedArgs.path ?? "");
      if (!rawPath) return { output: "缺少文件路径参数 path。", isError: true };
      const target = resolveWorkspaceTarget(workspaceRoot, rawPath);
      const displayPath = target.displayPath;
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
      const displayPath = target.displayPath;
      return await withWorkspaceWriteLock(target.absPath, async () => {
        signal.throwIfAborted();
        const existedBefore = existsSync(target.absPath);
        let prevContent = "";
        if (existedBefore) {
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
        const diffDelta = computeLineDelta(prevContent, content);
        const unified = buildUnifiedDiff(prevContent, content, 3);
        const diffPatch =
          truncateDiffForToolOutput(unified.patchText);
        return {
          output: `已写入 ${displayPath}（${content.split(/\r?\n/u).length} 行）`,
          checkpointUpdate,
          meta: {
            filePath: displayPath,
            diffStat: { added: diffDelta.addedLines, removed: diffDelta.removedLines },
            fileActionKind: existedBefore ? ("modified" as const) : ("created" as const),
            ...(diffPatch ? { diffPatch } : {}),
          },
        };
      });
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
      const displayPath = target.displayPath;
      return await withWorkspaceWriteLock(target.absPath, async () => {
        signal.throwIfAborted();
        if (!existsSync(target.absPath)) {
          return { output: `文件不存在：${displayPath}`, isError: true };
        }
        const current = readFileSync(target.absPath, "utf8");
        const smart = applySmartTextEdit(current, targetText, replacement, replaceAll);
        if (!smart.ok || smart.updatedText === undefined) {
          const hintBlock = smart.closestHint ? `\n\n${smart.closestHint}` : "";
          return {
            output: `在 ${displayPath} 中编辑失败：${smart.error ?? "未找到匹配片段。"}${hintBlock}`,
            isError: true,
          };
        }
        if (target.insideWorkspace) {
          collector?.captureBefore(target.absPath, target.relativePath);
        }
        const updated = smart.updatedText;
        writeFileSync(target.absPath, updated, "utf8");
        const checkpointUpdate = target.insideWorkspace
          ? collector?.recordAfter(target.absPath, target.relativePath, false)
          : undefined;
        const diffDelta = computeLineDelta(current, updated);
        const unified = buildUnifiedDiff(current, updated, 3);
        const diffPatch =
          truncateDiffForToolOutput(unified.patchText);
        const stratNote = smart.strategy && smart.strategy !== "exact" ? `，容错策略: ${smart.strategy}` : "";
        return {
          output: `已修改 ${displayPath}（替换 ${smart.replacements ?? 1} 处${stratNote}）`,
          checkpointUpdate,
          meta: {
            filePath: displayPath,
            diffStat: { added: diffDelta.addedLines, removed: diffDelta.removedLines },
            fileActionKind: "modified" as const,
            ...(diffPatch ? { diffPatch } : {}),
          },
        };
      });
    }

    if (name === "run_command") {
      const command = String(parsedArgs.command ?? "").trim();
      if (!command) return { output: "命令不能为空。", isError: true };
      if (isHardBlockedDestructiveCommand(command)) {
        return { output: "系统安全策略拦截：禁止执行高危系统级破坏命令。", isError: true };
      }
      const timeoutMs = clampIntArg(parsedArgs.timeoutMs, COMMAND_TIMEOUT_ARG);
      const useSandbox = Boolean(parsedArgs.sandbox);
      return await executeShellCommandInWorkspace(workspaceRoot, command, timeoutMs, signal, useSandbox);
    }

    return { output: `未知工具：${String(name)}`, isError: true };
  } catch (err) {
    return {
      output: errorMessage(err),
      isError: true,
    };
  }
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
      if (WORKSPACE_SCAN_IGNORED_DIRS.has(ent.name) || ent.name === ".DS_Store") continue;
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
    if (!target.insideWorkspace || isCredentialSecretPath(target.relativePath)) continue;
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
