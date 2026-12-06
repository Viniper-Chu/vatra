import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import type {
  DiscoveredContextRuleItem,
  MemoryEntryItem,
  MemoryEntryType,
  MemoryScope,
} from "../shared/protocol";
import type { ToolSchemaDef } from "./providers/types";

const MEMORY_INDEX_MAX_LINES = 200;

export const MEMORY_MANAGE_TOOL_DEF: ToolSchemaDef = {
  name: "memory_manage",
  description:
    "读取、写入、更新或删除跨对话持久化的 Claude Code 式分层记忆（支持 global 全局与 project 当前工作区/项目两级，类别分为 user / feedback / project / reference）。仅记录经确认的长期偏好、纠正反馈、项目约束与外部参考，严禁保存密码或密钥。",
  inputSchema: {
    type: "object",
    properties: {
      action: {
        type: "string",
        enum: ["list", "read", "save", "delete"],
        description: "操作类型：list 列出索引，read 读取正文，save 创建或覆盖，delete 删除条目",
      },
      scope: {
        type: "string",
        enum: ["global", "project"],
        description: "作用域：global 跨所有项目通用；project 仅限当前项目或工作区",
      },
      slug: {
        type: "string",
        description: "记忆条目标识（文件名不含 .md），read/delete 时必填，save 时可由 name 自动生成",
      },
      type: {
        type: "string",
        enum: ["user", "feedback", "project", "reference"],
        description: "save 时建议填写：user 用户画像，feedback 纠偏偏好，project 项目背景，reference 外部资源入口",
      },
      name: {
        type: "string",
        description: "记忆简短标题",
      },
      description: {
        type: "string",
        description: "用于 MEMORY.md 一行索引展示的摘要说明",
      },
      content: {
        type: "string",
        description: "Markdown 正文内容",
      },
    },
    required: ["action"],
  },
};

function sanitizeMemorySlug(raw: string): string {
  let cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/\.md$/iu, "")
    .replace(/[/\\:*?"<>|\s]+/gu, "-")
    .replace(/^-+|-+$/gu, "")
    .slice(0, 64);
  if (!cleaned) {
    cleaned = `mem-${Date.now().toString(36)}`;
  }
  if (cleaned === "memory" || cleaned === "index") {
    cleaned = "mem-note";
  }
  return cleaned;
}

function normalizeMemoryType(raw: unknown): MemoryEntryType {
  if (raw === "user" || raw === "feedback" || raw === "project" || raw === "reference") {
    return raw;
  }
  return "project";
}

function projectScopeKey(workspaceRoot?: string | null, projectId?: string | null): string | null {
  if (workspaceRoot && existsSync(workspaceRoot)) {
    try {
      const real = realpathSync(workspaceRoot);
      const base = basename(real).replace(/[^a-zA-Z0-9\u4e00-\u9fff_-]+/gu, "_").slice(0, 28) || "ws";
      let hash = 0;
      for (let i = 0; i < real.length; i++) {
        hash = ((hash << 5) - hash + real.charCodeAt(i)) | 0;
      }
      return `${base}_${(hash >>> 0).toString(16)}`;
    } catch {
      // ignore realpath error
    }
  }
  if (projectId && projectId.trim()) {
    return `proj_${projectId.trim().replace(/[^a-zA-Z0-9_-]+/gu, "_")}`;
  }
  return null;
}

export function resolveMemoryScopeDir(params: {
  dataDir: string;
  scope: MemoryScope;
  workspaceDir?: string | null;
  projectId?: string | null;
}): string | null {
  if (params.scope === "global") {
    return join(params.dataDir, "memory", "global");
  }
  const key = projectScopeKey(params.workspaceDir, params.projectId);
  if (!key) return null;
  return join(params.dataDir, "memory", "projects", key);
}

function parseMemoryMarkdown(
  raw: string,
  filePath: string,
  scope: MemoryScope,
  fallbackSlug: string,
): MemoryEntryItem {
  const fmMatch = /^---\s*\n([\s\S]*?)\n---\s*\n?([\s\S]*)$/u.exec(raw);
  let name = fallbackSlug;
  let description = "";
  let type: MemoryEntryType = "project";
  let updatedAt = Date.now();
  let body = raw.trim();

  if (fmMatch) {
    const fm = fmMatch[1];
    body = fmMatch[2].trim();
    const n = /^name:\s*(.+)$/mu.exec(fm)?.[1]?.trim().replace(/^["']|["']$/gu, "");
    const d = /^description:\s*(.+)$/mu.exec(fm)?.[1]?.trim().replace(/^["']|["']$/gu, "");
    const t = /^type:\s*(.+)$/mu.exec(fm)?.[1]?.trim().replace(/^["']|["']$/gu, "");
    const u = /^updatedAt:\s*(\d+)$/mu.exec(fm)?.[1];
    if (n) name = n;
    if (d) description = d;
    if (t) type = normalizeMemoryType(t);
    if (u) updatedAt = Number(u) || updatedAt;
  }

  return {
    id: `${scope}:${fallbackSlug}`,
    slug: fallbackSlug,
    scope,
    type,
    name,
    description: description || body.replace(/\s+/gu, " ").slice(0, 120),
    content: body,
    filePath,
    updatedAt,
  };
}

function rebuildMemoryIndex(dir: string, scope: MemoryScope): MemoryEntryItem[] {
  if (!existsSync(dir)) return [];
  const files = readdirSync(dir)
    .filter((f) => f.endsWith(".md") && f.toUpperCase() !== "MEMORY.MD")
    .sort();
  const entries: MemoryEntryItem[] = [];
  for (const file of files) {
    const full = join(dir, file);
    try {
      const raw = readFileSync(full, "utf8");
      const slug = file.replace(/\.md$/iu, "");
      entries.push(parseMemoryMarkdown(raw, full, scope, slug));
    } catch {
      // 忽略损坏文件
    }
  }
  entries.sort((a, b) => b.updatedAt - a.updatedAt);

  const header =
    scope === "global"
      ? "# Vatre 全局长期记忆索引\n"
      : "# Vatre 当前项目/工作区长期记忆索引\n";
  const lines = [
    header,
    ...entries.map((e) => `- [${e.name}](${e.slug}.md) (${e.type}) - ${e.description.replace(/\r?\n/gu, " ")}`),
  ];
  writeFileSync(join(dir, "MEMORY.md"), lines.slice(0, MEMORY_INDEX_MAX_LINES).join("\n") + "\n", "utf8");
  return entries;
}

export function listMemoryEntriesForScope(params: {
  dataDir: string;
  scope: MemoryScope;
  workspaceDir?: string | null;
  projectId?: string | null;
}): MemoryEntryItem[] {
  const dir = resolveMemoryScopeDir(params);
  if (!dir || !existsSync(dir)) return [];
  return rebuildMemoryIndex(dir, params.scope);
}

export function saveMemoryEntry(params: {
  dataDir: string;
  scope: MemoryScope;
  workspaceDir?: string | null;
  projectId?: string | null;
  slug?: string;
  type: MemoryEntryType;
  name: string;
  description: string;
  content: string;
}): MemoryEntryItem {
  const dir = resolveMemoryScopeDir(params);
  if (!dir) {
    throw new Error("当前会话未关联项目或本地工作目录，无法写入项目级记忆，请改存为全局记忆或先绑定目录。");
  }
  mkdirSync(dir, { recursive: true });
  const slug = sanitizeMemorySlug(params.slug?.trim() || params.name || "memory");
  const filePath = join(dir, `${slug}.md`);
  const updatedAt = Date.now();
  const safeName = (params.name.trim() || slug).replace(/[\r\n]+/gu, " ");
  const safeDesc = (params.description.trim() || params.content.trim().replace(/\s+/gu, " ").slice(0, 120)).replace(
    /[\r\n]+/gu,
    " ",
  );
  const type = normalizeMemoryType(params.type);

  const mdText = [
    "---",
    `name: ${safeName}`,
    `description: ${safeDesc}`,
    `type: ${type}`,
    `updatedAt: ${updatedAt}`,
    "---",
    "",
    params.content.trim(),
    "",
  ].join("\n");

  writeFileSync(filePath, mdText, "utf8");
  rebuildMemoryIndex(dir, params.scope);
  return {
    id: `${params.scope}:${slug}`,
    slug,
    scope: params.scope,
    type,
    name: safeName,
    description: safeDesc,
    content: params.content.trim(),
    filePath,
    updatedAt,
  };
}

export function deleteMemoryEntry(params: {
  dataDir: string;
  scope: MemoryScope;
  slug: string;
  workspaceDir?: string | null;
  projectId?: string | null;
}): boolean {
  const dir = resolveMemoryScopeDir(params);
  if (!dir || !existsSync(dir)) return false;
  const slug = sanitizeMemorySlug(params.slug);
  const filePath = join(dir, `${slug}.md`);
  if (!existsSync(filePath)) return false;
  unlinkSync(filePath);
  rebuildMemoryIndex(dir, params.scope);
  return true;
}

export function discoverContextRuleFiles(workspaceRoot?: string | null): DiscoveredContextRuleItem[] {
  const results: DiscoveredContextRuleItem[] = [];
  const seenRealPaths = new Set<string>();

  const tryAdd = (
    filePath: string,
    scope: DiscoveredContextRuleItem["scope"],
    label: string,
  ) => {
    if (!existsSync(filePath)) return;
    try {
      const real = realpathSync(filePath);
      if (seenRealPaths.has(real)) return;
      seenRealPaths.add(real);
      const text = readFileSync(real, "utf8").trim();
      if (!text) return;
      results.push({
        scope,
        label,
        filePath: real,
        preview: text.slice(0, 6000),
        charCount: text.length,
      });
    } catch {
      // 忽略不可读文件
    }
  };

  // 1. 全局用户级 CLAUDE.md / AGENTS.md
  const home = homedir();
  if (home) {
    tryAdd(join(home, ".vatre", "CLAUDE.md"), "global", "~/.vatre/CLAUDE.md");
    tryAdd(join(home, ".vatre", "AGENTS.md"), "global", "~/.vatre/AGENTS.md");
  }

  // 2. 从工作区根目录沿祖先链自顶向下收集 CLAUDE.md / AGENTS.md / CLAUDE.local.md / .vatre/rules.md
  if (workspaceRoot && existsSync(workspaceRoot)) {
    let realWs = resolve(workspaceRoot);
    try {
      realWs = realpathSync(workspaceRoot);
    } catch {
      // fallback
    }
    const chain: string[] = [];
    let cur = realWs;
    const stopAt = home ? resolve(home) : "/";
    for (let depth = 0; depth < 8; depth++) {
      chain.unshift(cur);
      if (cur === stopAt) break;
      const parent = dirname(cur);
      if (parent === cur) break;
      cur = parent;
    }

    for (const dir of chain) {
      const isWs = dir === realWs;
      const scope: DiscoveredContextRuleItem["scope"] = isWs ? "workspace" : "ancestor";
      const prefix = isWs ? "" : `${basename(dir) || "/"}/`;
      tryAdd(join(dir, "AGENTS.md"), scope, `${prefix}AGENTS.md`);
      tryAdd(join(dir, "CLAUDE.md"), scope, `${prefix}CLAUDE.md`);
      if (isWs) {
        tryAdd(join(dir, ".vatre", "rules.md"), "workspace", ".vatre/rules.md");
        tryAdd(join(dir, "CLAUDE.local.md"), "local", "CLAUDE.local.md");
      }
    }
  }

  return results;
}

export function buildClaudeStyleMemoryPrompt(params: {
  dataDir: string;
  workspaceRoot: string | null;
  projectId?: string | null;
  projectCustomInstructions?: string;
}): string {
  const sections: string[] = [];

  if (params.projectCustomInstructions?.trim()) {
    sections.push(`[当前项目专属指令]\n${params.projectCustomInstructions.trim().slice(0, 4000)}`);
  }

  const ruleFiles = discoverContextRuleFiles(params.workspaceRoot);
  for (const rf of ruleFiles) {
    sections.push(`[层级规则 ${rf.label}]\n${rf.preview}`);
  }

  const globalEntries = listMemoryEntriesForScope({
    dataDir: params.dataDir,
    scope: "global",
  });
  if (globalEntries.length > 0) {
    const indexPath = join(params.dataDir, "memory", "global", "MEMORY.md");
    const body = readFileSync(indexPath, "utf8").split(/\r?\n/u).slice(0, MEMORY_INDEX_MAX_LINES).join("\n").trim();
    if (body) {
      sections.push(`[全局长期记忆索引 (global)]\n${body}`);
    }
  }

  if (params.workspaceRoot || params.projectId) {
    const projEntries = listMemoryEntriesForScope({
      dataDir: params.dataDir,
      scope: "project",
      workspaceDir: params.workspaceRoot,
      projectId: params.projectId,
    });
    const projDir = resolveMemoryScopeDir({
      dataDir: params.dataDir,
      scope: "project",
      workspaceDir: params.workspaceRoot,
      projectId: params.projectId,
    });
    if (projEntries.length > 0 && projDir) {
      const indexPath = join(projDir, "MEMORY.md");
      const body = readFileSync(indexPath, "utf8").split(/\r?\n/u).slice(0, MEMORY_INDEX_MAX_LINES).join("\n").trim();
      if (body) {
        sections.push(`[当前项目记忆索引 (project)]\n${body}`);
      }
    }
  }

  sections.push(
    [
      "[Claude 式持久记忆使用准则]",
      "- 如上方索引存在相关条目，可用 `memory_manage({ action: 'read', scope, slug })` 按需拉取全文；",
      "- 当用户明确纠正你的做法、告知长期协作偏好（feedback/user）或确认重要项目架构决策（project/reference）时，主动调用 `memory_manage({ action: 'save', ... })` 沉淀为跨会话记忆；",
      "- 切勿将一次性任务细节、完整代码正文、密码或 API 密钥写入长期记忆。",
    ].join("\n"),
  );

  return sections.join("\n\n");
}

export function executeMemoryManageTool(params: {
  dataDir: string;
  workspaceRoot: string | null;
  projectId?: string | null;
  args: Record<string, unknown>;
}): { output: string; isError?: boolean } {
  const action = String(params.args.action ?? "list");
  const scope: MemoryScope = params.args.scope === "project" ? "project" : "global";

  try {
    if (action === "list") {
      const globalList = listMemoryEntriesForScope({ dataDir: params.dataDir, scope: "global" });
      const projectList = listMemoryEntriesForScope({
        dataDir: params.dataDir,
        scope: "project",
        workspaceDir: params.workspaceRoot,
        projectId: params.projectId,
      });
      return {
        output: JSON.stringify(
          {
            global: globalList.map((e) => ({ slug: e.slug, type: e.type, name: e.name, description: e.description })),
            project: projectList.map((e) => ({ slug: e.slug, type: e.type, name: e.name, description: e.description })),
          },
          null,
          2,
        ),
      };
    }

    if (action === "read") {
      const slug = sanitizeMemorySlug(String(params.args.slug ?? ""));
      const entries = listMemoryEntriesForScope({
        dataDir: params.dataDir,
        scope,
        workspaceDir: params.workspaceRoot,
        projectId: params.projectId,
      });
      const hit = entries.find((e) => e.slug === slug);
      if (!hit) {
        return { output: `未在 ${scope} 记忆中找到条目「${slug}」。`, isError: true };
      }
      return {
        output: `# ${hit.name} (${hit.type})\n\n${hit.content}`,
      };
    }

    if (action === "save") {
      const name = String(params.args.name ?? params.args.slug ?? "").trim();
      const content = String(params.args.content ?? "").trim();
      if (!name || !content) {
        return { output: "保存记忆需要提供 name 与 content。", isError: true };
      }
      const saved = saveMemoryEntry({
        dataDir: params.dataDir,
        scope,
        workspaceDir: params.workspaceRoot,
        projectId: params.projectId,
        slug: params.args.slug ? String(params.args.slug) : undefined,
        type: normalizeMemoryType(params.args.type),
        name,
        description: String(params.args.description ?? ""),
        content,
      });
      return {
        output: `已保存 ${saved.scope} 记忆「${saved.name}」（slug: ${saved.slug}, type: ${saved.type}）。`,
      };
    }

    if (action === "delete") {
      const slug = sanitizeMemorySlug(String(params.args.slug ?? ""));
      const ok = deleteMemoryEntry({
        dataDir: params.dataDir,
        scope,
        slug,
        workspaceDir: params.workspaceRoot,
        projectId: params.projectId,
      });
      return ok
        ? { output: `已从 ${scope} 记忆中删除条目「${slug}」。` }
        : { output: `未找到可删除的 ${scope} 记忆「${slug}」。`, isError: true };
    }

    return { output: `不支持的 memory_manage 操作：${action}`, isError: true };
  } catch (err) {
    return {
      output: err instanceof Error ? err.message : String(err),
      isError: true,
    };
  }
}
