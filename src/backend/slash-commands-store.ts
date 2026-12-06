import { existsSync, mkdirSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join, relative, resolve } from "node:path";
import type { CustomSlashCommandItem } from "../shared/protocol";

function sanitizeCommandSlug(rawName: string): string {
  const cleaned = rawName
    .trim()
    .replace(/^\/+/u, "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}_-]+/gu, "-")
    .replace(/^-+|-+$/gu, "");
  return cleaned || "custom-cmd";
}

function parseCommandMarkdown(raw: string, fallbackName: string): {
  description: string;
  argumentHint?: string;
  body: string;
} {
  const match = /^---\s*\n([\s\S]*?)\n---\s*\n?([\s\S]*)$/u.exec(raw);
  if (!match) {
    const firstNonEmpty = raw
      .split(/\r?\n/u)
      .map((l) => l.trim())
      .find(Boolean);
    return {
      description: firstNonEmpty ? firstNonEmpty.slice(0, 72) : `自定义指令 /${fallbackName}`,
      body: raw.trim(),
    };
  }
  const header = match[1]!;
  const body = match[2]!.trim();
  const desc =
    /^description:\s*(.+)$/mu.exec(header)?.[1]?.trim().replace(/^["']|["']$/gu, "") ||
    `自定义指令 /${fallbackName}`;
  const argumentHint =
    /^argument[-_]?hint:\s*(.+)$/imu.exec(header)?.[1]?.trim().replace(/^["']|["']$/gu, "") ||
    undefined;
  return {
    description: desc,
    ...(argumentHint ? { argumentHint } : {}),
    body,
  };
}

function resolveCommandsDir(scope: "workspace" | "user", workspaceDir?: string | null): string {
  if (scope === "workspace") {
    if (!workspaceDir || !existsSync(workspaceDir)) {
      throw new Error("工作区未绑定本地目录，无法读写项目级斜杠指令。");
    }
    return join(resolve(workspaceDir), ".vatra", "commands");
  }
  const home = homedir();
  if (!home) throw new Error("无法确定用户主目录。");
  return join(home, ".vatra", "commands");
}

export function scanCustomSlashCommands(workspaceDir?: string | null): CustomSlashCommandItem[] {
  const dirs: Array<{ dir: string; scope: "workspace" | "user" }> = [];
  if (workspaceDir && existsSync(workspaceDir)) {
    dirs.push({ dir: join(resolve(workspaceDir), ".vatra", "commands"), scope: "workspace" });
  }
  const home = homedir();
  if (home) {
    dirs.push({ dir: join(home, ".vatra", "commands"), scope: "user" });
  }

  const seen = new Set<string>();
  const out: CustomSlashCommandItem[] = [];
  for (const entry of dirs) {
    if (!existsSync(entry.dir)) continue;
    let names: string[] = [];
    try {
      names = readdirSync(entry.dir).filter((f) => f.toLowerCase().endsWith(".md"));
    } catch {
      continue;
    }
    for (const file of names.sort()) {
      const slug = sanitizeCommandSlug(basename(file, ".md"));
      if (seen.has(slug)) continue;
      seen.add(slug);
      const filePath = join(entry.dir, file);
      try {
        const raw = readFileSync(filePath, "utf8");
        const parsed = parseCommandMarkdown(raw, slug);
        out.push({
          name: slug,
          description: parsed.description,
          ...(parsed.argumentHint ? { argumentHint: parsed.argumentHint } : {}),
          content: parsed.body,
          scope: entry.scope,
          filePath,
        });
      } catch {
        // 忽略无法读取的文件
      }
    }
  }
  return out;
}

export function saveCustomSlashCommand(params: {
  scope: "workspace" | "user";
  workspaceDir?: string | null;
  name: string;
  description?: string;
  argumentHint?: string;
  content: string;
}): { command: CustomSlashCommandItem; commands: CustomSlashCommandItem[] } {
  const rootDir = resolveCommandsDir(params.scope, params.workspaceDir);
  mkdirSync(rootDir, { recursive: true });
  const slug = sanitizeCommandSlug(params.name);
  const filePath = resolve(rootDir, `${slug}.md`);
  const rel = relative(rootDir, filePath);
  if (rel.startsWith("..") || rel.includes("/")) {
    throw new Error("非法指令文件名。");
  }
  const cleanDesc = (params.description ?? "").trim().replace(/\r?\n/gu, " ") || `自定义指令 /${slug}`;
  const cleanHint = (params.argumentHint ?? "").trim().replace(/\r?\n/gu, " ");
  const body = params.content.trim();
  const frontmatter = [
    "---",
    `description: ${cleanDesc}`,
    ...(cleanHint ? [`argumentHint: ${cleanHint}`] : []),
    "---",
    "",
    body,
    "",
  ].join("\n");
  writeFileSync(filePath, frontmatter, "utf8");
  const commands = scanCustomSlashCommands(params.workspaceDir);
  const saved =
    commands.find((c) => c.scope === params.scope && c.name === slug) ?? {
      name: slug,
      description: cleanDesc,
      ...(cleanHint ? { argumentHint: cleanHint } : {}),
      content: body,
      scope: params.scope,
      filePath,
    };
  return { command: saved, commands };
}

export function deleteCustomSlashCommand(params: {
  scope: "workspace" | "user";
  workspaceDir?: string | null;
  name: string;
}): { deletedName: string; commands: CustomSlashCommandItem[] } {
  const rootDir = resolveCommandsDir(params.scope, params.workspaceDir);
  const slug = sanitizeCommandSlug(params.name);
  const filePath = resolve(rootDir, `${slug}.md`);
  const rel = relative(rootDir, filePath);
  if (!rel.startsWith("..") && existsSync(filePath)) {
    unlinkSync(filePath);
  }
  return {
    deletedName: slug,
    commands: scanCustomSlashCommands(params.workspaceDir),
  };
}

export function expandCustomSlashCommand(
  rawInput: string,
  workspaceDir?: string | null,
): string | null {
  const trimmed = rawInput.trim();
  const match = /^\/([^\s/]+)(?:\s+([\s\S]*))?$/u.exec(trimmed);
  if (!match) return null;
  const cmdName = sanitizeCommandSlug(match[1]!);
  if (["plan", "goal", "grill", "grill-me", "compact", "memory"].includes(cmdName)) {
    return null;
  }
  const hit = scanCustomSlashCommands(workspaceDir).find((c) => c.name === cmdName);
  if (!hit || !hit.content) return null;
  const argText = (match[2] ?? "").trim();
  if (hit.content.includes("$ARGUMENTS")) {
    return hit.content.replace(/\$ARGUMENTS/gu, argText);
  }
  return argText ? `${hit.content}\n\n${argText}` : hit.content;
}
