/**
 * 界面数值单位的唯一来源（P-8 决定）：耗时一律写「秒」，K / M 一律按 1000 换算（与模型厂商标称一致）。
 */

/** 短耗时，保留一位小数，如「2.3 秒」。 */
export function formatSeconds(ms: number): string {
  return `${Math.max(0.1, ms / 1000).toFixed(1)} 秒`;
}

/** 用量 token 数：≥1M 用 M，≥10K 用 K，否则原样千分位。 */
export function formatTokenCount(val: number): string {
  if (val >= 1_000_000) return `${(val / 1_000_000).toFixed(2)}M`;
  if (val >= 10_000) return `${(val / 1_000).toFixed(1)}K`;
  return val.toLocaleString();
}

/** 模型上下文窗口，如「128K」。 */
export function formatContextWindow(tokens: number): string {
  return `${Math.round(tokens / 1000)}K`;
}

/** 字节体积显示（二进制 1024 进制）：B / KB / MB。 */
export function formatByteSize(bytes: number): string {
  const safe = Math.max(0, Number.isFinite(bytes) ? bytes : 0);
  if (safe < 1024) return `${Math.round(safe)} B`;
  if (safe < 1024 * 1024) return `${Math.max(1, Math.round(safe / 1024))} KB`;
  return `${(safe / (1024 * 1024)).toFixed(1)} MB`;
}
