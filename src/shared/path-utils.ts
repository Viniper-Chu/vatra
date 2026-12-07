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
