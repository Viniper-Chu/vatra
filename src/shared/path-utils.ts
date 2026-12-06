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

export function safeJsonParseObj(raw: unknown): Record<string, unknown> {
  if (typeof raw !== "string" || !raw.trim()) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}
