import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import {
  isOneOf,
  MEMORY_ENTRY_TYPES,
  type DiscoveredContextRuleItem,
  type MemoryEntryItem,
  type MemoryEntryType,
  type MemoryScope,
  type MemoryTurnTrace,
} from "../shared/protocol";
import { resolveBundledSkillsDir } from "./data-dir";
import type { ToolSchemaDef } from "./providers/types";
import { errorMessage } from "../shared/errors";
import { toolAction } from "../shared/tool-taxonomy";

const MEMORY_INDEX_MAX_LINES = 200;

export const MEMORY_MANAGE_TOOL_DEF: ToolSchemaDef = {
  name: "memory_manage",
  description:
    "读取、写入、更新或删除跨对话持久化的分层记忆（支持 global 全局与 project 当前工作区/项目两级，类别分为 user / feedback / project / reference）。仅记录经确认的长期偏好、纠正反馈、项目约束与外部参考，严禁保存密码或密钥。",
  inputSchema: {
    type: "object",
    properties: {
      action: {
        type: "string",
        enum: ["list", "search", "read", "save", "delete"],
        description: "操作类型：list 列出索引，search 按任务关键词检索相关记忆，read 读取正文，save 创建或去重更新，delete 删除条目",
      },
      query: {
        type: "string",
        description: "action=search 时用于检索记忆的关键词或任务描述",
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
  return isOneOf(MEMORY_ENTRY_TYPES, raw) ? raw : "project";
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
      ? "# Vatra 全局长期记忆索引\n"
      : "# Vatra 当前项目/工作区长期记忆索引\n";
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
}): MemoryEntryItem & { deduplicated: boolean } {
  const dir = resolveMemoryScopeDir(params);
  if (!dir) {
    throw new Error("当前会话未关联项目或本地工作目录，无法写入项目级记忆，请改存为全局记忆或先绑定目录。");
  }
  mkdirSync(dir, { recursive: true });
  const existing = existsSync(dir) ? rebuildMemoryIndex(dir, params.scope) : [];
  const rawSlugCandidate = params.slug?.trim() ? sanitizeMemorySlug(params.slug.trim()) : "";
  const normalizedTargetName = params.name.trim().toLowerCase();
  const matchedExisting = existing.find(
    (e) =>
      (rawSlugCandidate && e.slug === rawSlugCandidate) ||
      (normalizedTargetName && e.name.trim().toLowerCase() === normalizedTargetName),
  );
  const slug = matchedExisting
    ? matchedExisting.slug
    : sanitizeMemorySlug(params.slug?.trim() || params.name || "memory");
  const deduplicated = Boolean(matchedExisting);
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
    deduplicated,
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

  // 0. 随应用内置的工作准则（最先注入，后续更具体的规则可覆盖；绝不回退信任外部 process.cwd()）
  const bundledSkillsDir = resolveBundledSkillsDir();
  if (bundledSkillsDir) {
    tryAdd(join(bundledSkillsDir, "AGENT.md"), "builtin", "Vatra 内置准则");
  }

  // 1. 全局用户级 AGENT.md / AGENTS.md
  const home = homedir();
  if (home) {
    tryAdd(join(home, ".vatra", "AGENT.md"), "global", "~/.vatra/AGENT.md");
    tryAdd(join(home, ".vatra", "AGENTS.md"), "global", "~/.vatra/AGENTS.md");
  }

  // 2. 从工作区根目录沿祖先链自顶向下收集 AGENT.md / AGENTS.md / AGENT.local.md / .vatra/rules.md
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
      tryAdd(join(dir, "AGENT.md"), scope, `${prefix}AGENT.md`);
      tryAdd(join(dir, "AGENTS.md"), scope, `${prefix}AGENTS.md`);
      if (isWs) {
        tryAdd(join(dir, "AGENT.local.md"), "local", "AGENT.local.md");
        tryAdd(join(dir, ".vatra", "rules.md"), "workspace", ".vatra/rules.md");
      }
    }
  }

  return results;
}

function extractQueryTerms(queryText: string): string[] {
  const terms = new Set<string>();
  const latinMatches = queryText.toLowerCase().match(/[a-z0-9_.-]{2,}/gu) ?? [];
  for (const w of latinMatches) terms.add(w);
  const zhChunks = queryText.match(/[\u4e00-\u9fff]{2,}/gu) ?? [];
  for (const chunk of zhChunks) {
    terms.add(chunk);
    for (let i = 0; i <= chunk.length - 2; i += 1) {
      terms.add(chunk.slice(i, i + 2));
    }
  }
  return [...terms].slice(0, 28);
}

export function queryRelevantMemories(params: {
  dataDir: string;
  workspaceRoot?: string | null;
  projectId?: string | null;
  queryText: string;
  limit?: number;
}): Array<{ entry: MemoryEntryItem; score: number }> {
  const globalEntries = listMemoryEntriesForScope({ dataDir: params.dataDir, scope: "global" });
  const projectEntries =
    params.workspaceRoot || params.projectId
      ? listMemoryEntriesForScope({
          dataDir: params.dataDir,
          scope: "project",
          workspaceDir: params.workspaceRoot,
          projectId: params.projectId,
        })
      : [];
  const all = [...projectEntries, ...globalEntries];
  if (all.length === 0) return [];

  const terms = extractQueryTerms(params.queryText || "");
  const limit = Math.max(1, Math.min(12, params.limit ?? 5));
  const now = Date.now();
  const typeWeight: Record<MemoryEntryType, number> = {
    feedback: 1.35,
    user: 1.25,
    project: 1.15,
    reference: 1.0,
  };

  const scored: Array<{ entry: MemoryEntryItem; score: number }> = [];
  for (const entry of all) {
    const haystack = `${entry.name}\n${entry.slug}\n${entry.description}\n${entry.content}`.toLowerCase();
    let hits = 0;
    for (const term of terms) {
      if (haystack.includes(term)) hits += 1;
    }
    if (terms.length > 0 && hits === 0) continue;
    const scopeBonus = entry.scope === "project" ? 1.2 : 0;
    const ageDays = Math.max(0, (now - entry.updatedAt) / 86_400_000);
    const recencyBonus = Math.max(0, 1.5 - ageDays * 0.05);
    const score = Number(((hits * 2 + scopeBonus + recencyBonus) * typeWeight[entry.type]).toFixed(2));
    scored.push({ entry, score });
  }
  scored.sort((a, b) => b.score - a.score || b.entry.updatedAt - a.entry.updatedAt);
  return scored.slice(0, limit);
}

export function buildMemoryContextPrompt(params: {
  dataDir: string;
  workspaceRoot: string | null;
  projectId?: string | null;
  projectCustomInstructions?: string;
  queryText?: string;
}): { prompt: string; recalled: MemoryTurnTrace["recalled"] } {
  const sections: string[] = [];
  const recalled: MemoryTurnTrace["recalled"] = [];

  const ruleFiles = discoverContextRuleFiles(params.workspaceRoot);
  for (const rf of ruleFiles) {
    if (rf.scope === "builtin") sections.push(`[层级规则 ${rf.label}]\n${rf.preview}`);
  }

  if (params.projectCustomInstructions?.trim()) {
    sections.push(`[当前项目专属指令]\n${params.projectCustomInstructions.trim().slice(0, 4000)}`);
  }

  for (const rf of ruleFiles) {
    if (rf.scope !== "builtin") sections.push(`[层级规则 ${rf.label}]\n${rf.preview}`);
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

  if (params.queryText?.trim()) {
    const relevant = queryRelevantMemories({
      dataDir: params.dataDir,
      workspaceRoot: params.workspaceRoot,
      projectId: params.projectId,
      queryText: params.queryText,
      limit: 5,
    });
    if (relevant.length > 0) {
      const lines = relevant.map(({ entry, score }) => {
        recalled.push({
          slug: entry.slug,
          name: entry.name,
          scope: entry.scope,
          type: entry.type,
          score,
        });
        return `- **${entry.name}** [${entry.scope}/${entry.type}, 相关度 ${score}]：${entry.content.replace(/\s+/gu, " ").slice(0, 260)}`;
      });
      sections.push(`[当前任务精准召回记忆]\n${lines.join("\n")}`);
    }
  }

  sections.push(
    [
      "[持久记忆闭环准则]",
      "- 如需检索历史经验，可先调用 `memory_manage({ action: 'search', query })` 或 `read` 拉取全文；",
      "- 任务过程中或收尾时，若发现经确认的用户偏好（user）、纠偏反馈（feedback）、稳定架构/排版约束（project）或有效外部入口（reference），主动调用 `memory_manage({ action: 'save', ... })` 去重沉淀（严禁写入密钥、密码、一次性流水账或个人隐私）。",
    ].join("\n"),
  );

  return { prompt: sections.join("\n\n"), recalled };
}

export function executeMemoryManageTool(params: {
  dataDir: string;
  workspaceRoot: string | null;
  projectId?: string | null;
  args: Record<string, unknown>;
}): {
  output: string;
  isError?: boolean;
  savedTrace?: MemoryTurnTrace["saved"][number];
} {
  const action = toolAction("memory_manage", params.args);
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

    if (action === "search") {
      const queryText = String(params.args.query ?? params.args.name ?? "").trim();
      const hits = queryRelevantMemories({
        dataDir: params.dataDir,
        workspaceRoot: params.workspaceRoot,
        projectId: params.projectId,
        queryText,
        limit: 8,
      });
      return {
        output: JSON.stringify(
          hits.map(({ entry, score }) => ({
            scope: entry.scope,
            slug: entry.slug,
            type: entry.type,
            name: entry.name,
            description: entry.description,
            score,
            preview: entry.content.slice(0, 320),
          })),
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
        output: `${saved.deduplicated ? "已去重更新" : "已新增保存"} ${saved.scope} 记忆「${saved.name}」（slug: ${saved.slug}, type: ${saved.type}）。`,
        savedTrace: {
          slug: saved.slug,
          name: saved.name,
          scope: saved.scope,
          deduplicated: saved.deduplicated,
        },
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
      output: errorMessage(err),
      isError: true,
    };
  }
}
