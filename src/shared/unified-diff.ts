export interface UnifiedDiffLine {
  type: "ctx" | "add" | "del" | "hunk";
  oldLine?: number;
  newLine?: number;
  text: string;
}

interface UnifiedDiffResult {
  lines: UnifiedDiffLine[];
  added: number;
  removed: number;
  patchText: string;
}

type DiffOp = {
  type: "ctx" | "add" | "del";
  oldLine?: number;
  newLine?: number;
  text: string;
};

function splitNormalizedLines(text: string): string[] {
  if (!text) return [];
  const normalized = text.replace(/\r\n?/gu, "\n");
  const raw = normalized.split("\n");
  if (raw.length > 0 && raw[raw.length - 1] === "") {
    raw.pop();
  }
  return raw;
}

/** 计算前后文本的行级增删统计（与 buildUnifiedDiff 共用换行归一化，避免末尾 \n 虚增一行）。 */
export function computeLineDelta(
  beforeText: string,
  afterText: string,
): { addedLines: number; removedLines: number } {
  const beforeLines = splitNormalizedLines(beforeText);
  const afterLines = splitNormalizedLines(afterText);
  if (beforeLines.length === 0 && afterLines.length === 0) {
    return { addedLines: 0, removedLines: 0 };
  }
  if (beforeLines.length === 0) {
    return { addedLines: afterLines.length, removedLines: 0 };
  }
  if (afterLines.length === 0) {
    return { addedLines: 0, removedLines: beforeLines.length };
  }

  let prefix = 0;
  while (
    prefix < beforeLines.length &&
    prefix < afterLines.length &&
    beforeLines[prefix] === afterLines[prefix]
  ) {
    prefix++;
  }
  let suffix = 0;
  while (
    suffix < beforeLines.length - prefix &&
    suffix < afterLines.length - prefix &&
    beforeLines[beforeLines.length - 1 - suffix] === afterLines[afterLines.length - 1 - suffix]
  ) {
    suffix++;
  }

  const aSlice = beforeLines.slice(prefix, beforeLines.length - suffix);
  const bSlice = afterLines.slice(prefix, afterLines.length - suffix);

  if (aSlice.length * bSlice.length <= 250_000) {
    const m = aSlice.length;
    const n = bSlice.length;
    const dp = new Uint32Array((m + 1) * (n + 1));
    const width = n + 1;
    for (let i = 1; i <= m; i++) {
      const aLine = aSlice[i - 1];
      for (let j = 1; j <= n; j++) {
        if (aLine === bSlice[j - 1]) {
          dp[i * width + j] = dp[(i - 1) * width + (j - 1)]! + 1;
        } else {
          const up = dp[(i - 1) * width + j]!;
          const left = dp[i * width + (j - 1)]!;
          dp[i * width + j] = up >= left ? up : left;
        }
      }
    }
    const common = dp[m * width + n]!;
    return {
      removedLines: m - common,
      addedLines: n - common,
    };
  }

  // 超大文件降级为多重集差统计
  const counts = new Map<string, number>();
  for (const line of aSlice) counts.set(line, (counts.get(line) ?? 0) + 1);
  let matched = 0;
  for (const line of bSlice) {
    const c = counts.get(line) ?? 0;
    if (c > 0) {
      matched++;
      counts.set(line, c - 1);
    }
  }
  return {
    removedLines: aSlice.length - matched,
    addedLines: bSlice.length - matched,
  };
}

function buildMiddleOps(
  oldSlice: string[],
  newSlice: string[],
  oldBase: number,
  newBase: number,
): DiffOp[] {
  const m = oldSlice.length;
  const n = newSlice.length;
  if (m === 0) {
    return newSlice.map((text, idx) => ({ type: "add", newLine: newBase + idx, text }));
  }
  if (n === 0) {
    return oldSlice.map((text, idx) => ({ type: "del", oldLine: oldBase + idx, text }));
  }
  if (m * n > 180_000) {
    return [
      ...oldSlice.map((text, idx): DiffOp => ({ type: "del", oldLine: oldBase + idx, text })),
      ...newSlice.map((text, idx): DiffOp => ({ type: "add", newLine: newBase + idx, text })),
    ];
  }

  const width = n + 1;
  const dp = new Int32Array((m + 1) * width);
  for (let i = m - 1; i >= 0; i--) {
    const rowOff = i * width;
    const nextRowOff = (i + 1) * width;
    for (let j = n - 1; j >= 0; j--) {
      if (oldSlice[i] === newSlice[j]) {
        dp[rowOff + j] = dp[nextRowOff + j + 1]! + 1;
      } else {
        const down = dp[nextRowOff + j]!;
        const right = dp[rowOff + j + 1]!;
        dp[rowOff + j] = down >= right ? down : right;
      }
    }
  }

  const ops: DiffOp[] = [];
  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    if (oldSlice[i] === newSlice[j]) {
      ops.push({ type: "ctx", oldLine: oldBase + i, newLine: newBase + j, text: oldSlice[i]! });
      i += 1;
      j += 1;
    } else if (dp[(i + 1) * width + j]! >= dp[i * width + j + 1]!) {
      ops.push({ type: "del", oldLine: oldBase + i, text: oldSlice[i]! });
      i += 1;
    } else {
      ops.push({ type: "add", newLine: newBase + j, text: newSlice[j]! });
      j += 1;
    }
  }
  while (i < m) {
    ops.push({ type: "del", oldLine: oldBase + i, text: oldSlice[i]! });
    i += 1;
  }
  while (j < n) {
    ops.push({ type: "add", newLine: newBase + j, text: newSlice[j]! });
    j += 1;
  }
  return ops;
}

function buildFullOps(oldLines: string[], newLines: string[]): DiffOp[] {
  let prefix = 0;
  const minLen = Math.min(oldLines.length, newLines.length);
  while (prefix < minLen && oldLines[prefix] === newLines[prefix]) {
    prefix += 1;
  }

  let suffix = 0;
  while (
    suffix < oldLines.length - prefix &&
    suffix < newLines.length - prefix &&
    oldLines[oldLines.length - 1 - suffix] === newLines[newLines.length - 1 - suffix]
  ) {
    suffix += 1;
  }

  const ops: DiffOp[] = [];
  for (let i = 0; i < prefix; i++) {
    ops.push({ type: "ctx", oldLine: i + 1, newLine: i + 1, text: oldLines[i]! });
  }
  const middleOps = buildMiddleOps(
    oldLines.slice(prefix, oldLines.length - suffix),
    newLines.slice(prefix, newLines.length - suffix),
    prefix + 1,
    prefix + 1,
  );
  ops.push(...middleOps);
  for (let k = 0; k < suffix; k++) {
    const oldIdx = oldLines.length - suffix + k;
    const newIdx = newLines.length - suffix + k;
    ops.push({ type: "ctx", oldLine: oldIdx + 1, newLine: newIdx + 1, text: oldLines[oldIdx]! });
  }
  return ops;
}

export function buildUnifiedDiff(
  beforeText: string,
  afterText: string,
  contextLines = 3,
): UnifiedDiffResult {
  const oldLines = splitNormalizedLines(beforeText);
  const newLines = splitNormalizedLines(afterText);
  const ops = buildFullOps(oldLines, newLines);

  let added = 0;
  let removed = 0;
  const changeIndices: number[] = [];
  ops.forEach((op, idx) => {
    if (op.type === "add") {
      added += 1;
      changeIndices.push(idx);
    } else if (op.type === "del") {
      removed += 1;
      changeIndices.push(idx);
    }
  });

  if (changeIndices.length === 0) {
    return { lines: [], added: 0, removed: 0, patchText: "" };
  }

  const ctx = Math.max(0, contextLines);
  const windows: Array<{ start: number; end: number }> = [];
  for (const idx of changeIndices) {
    const start = Math.max(0, idx - ctx);
    const end = Math.min(ops.length - 1, idx + ctx);
    const prev = windows[windows.length - 1];
    if (prev && start <= prev.end + 1) {
      prev.end = Math.max(prev.end, end);
    } else {
      windows.push({ start, end });
    }
  }

  const lines: UnifiedDiffLine[] = [];
  const patchChunks: string[] = [];

  for (const win of windows) {
    const slice = ops.slice(win.start, win.end + 1);
    const firstOld = slice.find((s) => s.oldLine !== undefined)?.oldLine;
    const firstNew = slice.find((s) => s.newLine !== undefined)?.newLine;
    const oldStart = firstOld ?? (slice[0]?.newLine ?? 1);
    const newStart = firstNew ?? (slice[0]?.oldLine ?? 1);
    const oldCount = slice.filter((s) => s.type !== "add").length;
    const newCount = slice.filter((s) => s.type !== "del").length;
    const header = `@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`;

    lines.push({ type: "hunk", text: header });
    patchChunks.push(header);
    for (const op of slice) {
      lines.push(op);
      const prefixChar = op.type === "add" ? "+" : op.type === "del" ? "-" : " ";
      patchChunks.push(`${prefixChar}${op.text}`);
    }
  }

  return {
    lines,
    added,
    removed,
    patchText: patchChunks.join("\n"),
  };
}

const GIT_META_PREFIXES = [
  "diff --git ",
  "index ",
  "new file mode ",
  "deleted file mode ",
  "old mode ",
  "new mode ",
  "similarity index ",
  "dissimilarity index ",
  "rename from ",
  "rename to ",
  "copy from ",
  "copy to ",
  "Binary files ",
  "GIT binary patch",
];

function isGitFileHeaderLine(line: string): boolean {
  if (GIT_META_PREFIXES.some((p) => line.startsWith(p))) return true;
  if (line.startsWith("--- ") || line.startsWith("+++ ")) {
    const rest = line.slice(4).trim();
    return rest === "/dev/null" || rest.startsWith("a/") || rest.startsWith("b/");
  }
  return false;
}

export function parseUnifiedDiffPatch(patchText: string): UnifiedDiffLine[] {
  if (!patchText.trim()) return [];
  const rawLines = patchText.replace(/\r\n?/gu, "\n").split("\n");
  const result: UnifiedDiffLine[] = [];
  let oldCur = 1;
  let newCur = 1;
  let inHunk = false;

  for (const line of rawLines) {
    if (line === "\\ No newline at end of file") {
      continue;
    }
    if (line.startsWith("diff --git ")) {
      inHunk = false;
      continue;
    }
    const hunkMatch = line.match(/^@@\s+-(\d+)(?:,\d+)?\s+\+(\d+)(?:,\d+)?\s+@@/u);
    if (hunkMatch) {
      inHunk = true;
      oldCur = Number.parseInt(hunkMatch[1]!, 10) || 1;
      newCur = Number.parseInt(hunkMatch[2]!, 10) || 1;
      result.push({ type: "hunk", text: line });
      continue;
    }
    if (!inHunk) {
      if (isGitFileHeaderLine(line) || line.trim() === "") {
        continue;
      }
      // 兼容未跟踪纯新文件无 @@ 头的 + / - 简化补丁
      if (line.startsWith("+")) {
        result.push({ type: "add", newLine: newCur, text: line.slice(1) });
        newCur += 1;
      } else if (line.startsWith("-")) {
        result.push({ type: "del", oldLine: oldCur, text: line.slice(1) });
        oldCur += 1;
      }
      continue;
    }
    if (line.startsWith("+")) {
      result.push({ type: "add", newLine: newCur, text: line.slice(1) });
      newCur += 1;
      continue;
    }
    if (line.startsWith("-")) {
      result.push({ type: "del", oldLine: oldCur, text: line.slice(1) });
      oldCur += 1;
      continue;
    }
    if (line.startsWith(" ")) {
      result.push({ type: "ctx", oldLine: oldCur, newLine: newCur, text: line.slice(1) });
      oldCur += 1;
      newCur += 1;
      continue;
    }
    if (line.length > 0) {
      result.push({ type: "ctx", oldLine: oldCur, newLine: newCur, text: line });
      oldCur += 1;
      newCur += 1;
    }
  }

  return result;
}

export function countUnifiedDiffStats(patchText: string): { added: number; removed: number } {
  let added = 0;
  let removed = 0;
  for (const line of parseUnifiedDiffPatch(patchText)) {
    if (line.type === "add") added += 1;
    else if (line.type === "del") removed += 1;
  }
  return { added, removed };
}

const TOOL_DIFF_MAX_CHARS = 12000;

/** 工具结果中回显的 diff 上限：超出部分截断并提示去工作台查看完整内容。 */
export function truncateDiffForToolOutput(patch: string): string {
  return patch.length > TOOL_DIFF_MAX_CHARS
    ? `${patch.slice(0, TOOL_DIFF_MAX_CHARS)}\n...（Diff 已截断，完整内容请在右侧工作台查看）`
    : patch;
}
