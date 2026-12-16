export const IMAGE_FILE_EXTS = [".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp", ".svg"] as const;

export function baseFileName(filePath: string | null | undefined): string {
  if (!filePath) return "";
  const clean = filePath.replace(/[/\\]+$/u, "");
  const parts = clean.split(/[/\\]/u);
  return parts[parts.length - 1] || clean;
}

export function folderBaseName(folderPath: string | null | undefined): string {
  return baseFileName(folderPath);
}

export function fileExtBadge(filePath: string): string {
  const name = baseFileName(filePath);
  const dot = name.lastIndexOf(".");
  if (dot < 0 || dot === name.length - 1) return "FILE";
  return name.slice(dot + 1).toUpperCase().slice(0, 6);
}

export function isImagePath(filePath: string): boolean {
  const lower = filePath.toLowerCase();
  return IMAGE_FILE_EXTS.some((ext) => lower.endsWith(ext));
}

export function safeJsonParse<T>(raw: unknown, fallback: T): T {
  if (typeof raw !== "string" || !raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function escapeNewlinesAndTrailingCommasInJson(src: string): string {
  let out = "";
  let inString = false;
  let escaped = false;
  for (let i = 0; i < src.length; i++) {
    const ch = src[i]!;
    if (inString) {
      if (escaped) {
        out += ch;
        escaped = false;
      } else if (ch === "\\") {
        out += ch;
        escaped = true;
      } else if (ch === '"') {
        out += ch;
        inString = false;
      } else if (ch === "\n") {
        out += "\\n";
      } else if (ch === "\r") {
        out += "\\r";
      } else if (ch === "\t") {
        out += "\\t";
      } else if (ch.charCodeAt(0) < 0x20) {
        out += " ";
      } else {
        out += ch;
      }
      continue;
    }

    if (ch === '"') {
      out += ch;
      inString = true;
      continue;
    }

    if (ch === ",") {
      let j = i + 1;
      while (j < src.length && /\s/u.test(src[j]!)) j++;
      if (src[j] === "}" || src[j] === "]") {
        continue;
      }
    }
    out += ch;
  }
  return out;
}

export function repairAndParseToolArgs(raw: unknown): {
  ok: boolean;
  value: Record<string, unknown>;
  repaired: boolean;
  error?: string;
} {
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    return { ok: true, value: raw as Record<string, unknown>, repaired: false };
  }
  if (typeof raw !== "string") {
    return { ok: false, value: {}, repaired: false, error: "参数必须为 JSON 对象字符串" };
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: true, value: {}, repaired: false };
  }
  try {
    const parsed = JSON.parse(trimmed);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return { ok: true, value: parsed as Record<string, unknown>, repaired: false };
    }
    return { ok: false, value: {}, repaired: false, error: "参数根节点必须为 JSON 对象" };
  } catch (firstErr) {
    let candidate = trimmed;
    const fenceMatch = /^```(?:json|jsonc)?\s*\r?\n([\s\S]*?)\r?\n?\s*```$/iu.exec(candidate);
    if (fenceMatch) {
      candidate = fenceMatch[1]!.trim();
    }
    candidate = escapeNewlinesAndTrailingCommasInJson(candidate);
    try {
      const parsedRepaired = JSON.parse(candidate);
      if (parsedRepaired && typeof parsedRepaired === "object" && !Array.isArray(parsedRepaired)) {
        return { ok: true, value: parsedRepaired as Record<string, unknown>, repaired: true };
      }
      return { ok: false, value: {}, repaired: false, error: "修复后参数仍非 JSON 对象" };
    } catch {
      const msg = firstErr instanceof Error ? firstErr.message : String(firstErr);
      return { ok: false, value: {}, repaired: false, error: msg };
    }
  }
}

export function safeJsonParseObj(raw: unknown): Record<string, unknown> {
  return repairAndParseToolArgs(raw).value;
}

export const HIDDEN_ORCHESTRATION_TOOLS: ReadonlySet<string> = new Set([
  "update_steps",
  "update_goal_state",
  "exit_plan_mode",
  "enter_plan_mode",
  "ask_user_question",
]);

export const RAW_ACTION_TARGETS: ReadonlySet<string> = new Set([
  "batch_search",
  "batch_read",
  "outline",
  "multi_edit",
  "parallel",
  "sequential",
  "all",
]);

const HOME_PATH_SEG_RE = new RegExp("(^|[\\s'\"`:=(])/(?:Users|home)/[^/\\s'\"`:)]+", "gu");

export function shortenDisplayPath(raw: string, workspaceDir?: string | null): string {
  let text = String(raw ?? "");
  if (!text) return "";
  const ws = workspaceDir?.replace(/[/\\]+$/u, "").trim();
  if (ws && text.includes(ws)) {
    text = text.split(`${ws}/`).join("").split(ws).join(".");
  }
  return text.replace(HOME_PATH_SEG_RE, "$1~");
}

export function extractListFilesEntries(output: string, baseDir?: string | null): string[] {
  const rawLines = String(output ?? "")
    .split(/\r?\n/u)
    .map((l) => l.trim())
    .filter(Boolean);
  if (rawLines.length === 0) return [];
  const prefix = baseDir ? `${baseDir.replace(/[/\\]+$/u, "")}/` : "";
  return rawLines.map((line) => {
    if (prefix && line.startsWith(prefix)) {
      return line.slice(prefix.length) || ".";
    }
    return shortenDisplayPath(line);
  });
}

export function formatCleanToolPreview(opts: {
  name: string;
  output?: string;
  target?: string;
  filePath?: string;
  workspaceDir?: string | null;
}): string {
  const { name, output = "", target, filePath, workspaceDir } = opts;
  const trimmed = output.trim();
  if (!trimmed) return "";

  if (name === "list_files") {
    const entries = extractListFilesEntries(trimmed, filePath || target);
    const maxShow = 35;
    if (entries.length <= maxShow) return entries.join("\n");
    return `${entries.slice(0, maxShow).join("\n")}\n... 另有 ${entries.length - maxShow} 项未展开`;
  }

  let cleaned = shortenDisplayPath(trimmed, workspaceDir);
  if (cleaned.length > 2400) {
    cleaned = `${cleaned.slice(0, 1800)}\n...\n${cleaned.slice(-450)}`;
  }
  return cleaned;
}

export function parseCompactCommand(raw: string): { isCompact: boolean; focusHint?: string } {
  const m = /^\s*\/compact(?:\s+([\s\S]*))?\s*$/iu.exec(raw);
  if (!m) return { isCompact: false };
  const hint = m[1]?.trim();
  return hint ? { isCompact: true, focusHint: hint } : { isCompact: true };
}
