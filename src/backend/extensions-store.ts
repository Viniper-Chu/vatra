import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join, relative, resolve } from "node:path";
import type { DiscoveredSkillItem } from "../shared/protocol";
import type { VatraDatabase } from "./db";

export function parseSkillFrontmatter(raw: string, fallbackName: string): { name: string; description: string } {
  const match = /^---\s*\n([\s\S]*?)\n---/u.exec(raw);
  if (!match) {
    return { name: fallbackName, description: "扩展技能说明" };
  }
  const block = match[1];
  const nameLine = /^name:\s*(.+)$/mu.exec(block)?.[1]?.trim().replace(/^["']|["']$/gu, "");

  let desc = "";
  const lines = block.split(/\r?\n/u);
  const descIdx = lines.findIndex((line) => /^description:\s*/u.test(line));
  if (descIdx >= 0) {
    const firstVal = lines[descIdx]!.replace(/^description:\s*/u, "").trim();
    if (!firstVal || /^[>|][-+]?$/u.test(firstVal)) {
      const collected: string[] = [];
      for (let i = descIdx + 1; i < lines.length; i += 1) {
        const line = lines[i]!;
        if (/^[ \t]+\S/u.test(line)) {
          collected.push(line.trim());
        } else if (line.trim() === "") {
          if (collected.length > 0 && i + 1 < lines.length && /^[ \t]+\S/u.test(lines[i + 1]!)) {
            continue;
          }
          break;
        } else {
          break;
        }
      }
      desc = collected.join(" ").trim();
    } else {
      desc = firstVal.replace(/^["']|["']$/gu, "").trim();
    }
  }

  return {
    name: nameLine || fallbackName,
    description: desc || "自定义工作流技能",
  };
}

export function scanDiscoveredSkills(
  db: VatraDatabase,
  workspaceDir: string | null,
): DiscoveredSkillItem[] {
  const disabledSet = new Set(db.listDisabledSkillPaths());
  const roots: Array<{ dir: string; scope: DiscoveredSkillItem["scope"] }> = [];
  const builtinApp = resolve(__dirname, "..", "..", "skills");
  const builtinCwd = join(process.cwd(), "skills");
  roots.push({ dir: builtinApp, scope: "builtin" });
  if (builtinCwd !== builtinApp) roots.push({ dir: builtinCwd, scope: "builtin" });
  if (workspaceDir) {
    roots.push({ dir: join(workspaceDir, "skills"), scope: "workspace" });
    roots.push({ dir: join(workspaceDir, ".vatra", "skills"), scope: "workspace" });
    roots.push({ dir: join(workspaceDir, ".agents", "skills"), scope: "workspace" });
  }
  const home = homedir();
  if (home) {
    roots.push({ dir: join(home, ".gemini", "config", "skills"), scope: "user" });
    roots.push({ dir: join(home, ".agents", "skills"), scope: "user" });
  }

  const seenDirs = new Set<string>();
  const seenIds = new Set<string>();
  const out: DiscoveredSkillItem[] = [];

  for (const root of roots) {
    if (!existsSync(root.dir)) continue;
    const normalizedRoot = resolve(root.dir);
    if (seenDirs.has(normalizedRoot)) continue;
    seenDirs.add(normalizedRoot);

    let entries: string[] = [];
    try {
      entries = readdirSync(normalizedRoot);
    } catch {
      continue;
    }

    for (const entry of entries) {
      if (out.length >= 120) break;
      const skillDir = join(normalizedRoot, entry);
      try {
        if (!statSync(skillDir).isDirectory()) continue;
        const skillMd = join(skillDir, "SKILL.md");
        if (!existsSync(skillMd)) continue;
        const content = readFileSync(skillMd, "utf8");
        const meta = parseSkillFrontmatter(content, basename(skillDir));
        const dedupeKey = `${root.scope}:${meta.name}`;
        if (seenIds.has(dedupeKey)) continue;
        seenIds.add(dedupeKey);
        out.push({
          id: `${root.scope}-${entry}-${out.length}`,
          name: meta.name,
          description: meta.description,
          scope: root.scope,
          filePath: skillMd,
          enabled: !disabledSet.has(skillMd),
          editable: root.scope === "workspace",
        });
      } catch {
        // 忽略无权限或损坏的技能目录
      }
    }
  }
  return out;
}

export function readWorkspaceRuleFile(workspaceDir: string | null): {
  filePath: string | null;
  content: string;
  exists: boolean;
} {
  if (!workspaceDir || !existsSync(workspaceDir)) {
    return { filePath: null, content: "", exists: false };
  }
  const primary = join(workspaceDir, "AGENT.md");
  const legacy = join(workspaceDir, "AGENTS.md");
  const alt = join(workspaceDir, ".vatra", "rules.md");
  for (const candidate of [primary, legacy, alt]) {
    if (existsSync(candidate)) {
      try {
        return {
          filePath: candidate,
          content: readFileSync(candidate, "utf8"),
          exists: true,
        };
      } catch {
        // ignore
      }
    }
  }
  return { filePath: primary, content: "", exists: false };
}

export function saveWorkspaceRuleOrSkill(params: {
  db: VatraDatabase;
  targetKind: "rule" | "skill";
  workspaceDir: string;
  name?: string;
  description?: string;
  content: string;
}): { filePath: string; skills: DiscoveredSkillItem[] } {
  const root = resolve(params.workspaceDir);
  if (!root || !existsSync(root)) {
    throw new Error("请先为当前对话绑定有效的本地工作区目录。");
  }

  let filePath: string;
  if (params.targetKind === "rule") {
    const primary = join(root, "AGENT.md");
    const legacy = join(root, "AGENTS.md");
    filePath = existsSync(primary) ? primary : existsSync(legacy) ? legacy : primary;
    writeFileSync(filePath, params.content, "utf8");
  } else {
    const rawName = (params.name ?? "custom-skill")
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9\u4e00-\u9fff_-]+/gu, "-")
      .replace(/^-+|-+$/gu, "");
    const slug = rawName || "custom-skill";
    const skillDir = resolve(root, ".vatra", "skills", slug);
    const rel = relative(root, skillDir);
    if (rel.startsWith("..") || rel.includes("..")) {
      throw new Error("技能名称不合法，禁止越界写入。");
    }
    mkdirSync(skillDir, { recursive: true });
    filePath = join(skillDir, "SKILL.md");
    const displayName = (params.name ?? slug).trim() || slug;
    const desc = (params.description ?? "工作区自定义技能规范").trim().replace(/\r?\n/gu, " ");
    const body = params.content.trimStart().startsWith("---")
      ? params.content
      : `---\nname: ${displayName}\ndescription: ${desc}\n---\n\n${params.content}`;
    writeFileSync(filePath, body, "utf8");
  }

  return {
    filePath,
    skills: scanDiscoveredSkills(params.db, root),
  };
}
