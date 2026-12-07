import { existsSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import type { WorkspaceCheckpoint } from "../shared/protocol";
import { buildUnifiedDiff } from "../shared/unified-diff";
import { computeLineDelta, type TurnCheckpointCollector } from "./checkpoint-store";
import type { ToolSchemaDef } from "./providers/types";
import { applySmartTextEdit } from "./workspace-edit-exec";
import { withWorkspaceWriteLock } from "./workspace-lock";
import { resolveWorkspaceTarget } from "./workspace-tools";

const IGNORED_SEARCH_DIRS = new Set([".git", "node_modules", "dist", ".next", "__pycache__", ".venv"]);

function buildSchema(allowWrite: boolean): ToolSchemaDef {
  return {
    name: "code_intelligence",
    description: allowWrite
      ? "高效工程代码工具集：outline（批量提取文件函数/类/章节大纲与行号区间）、batch_read（一次并发读取最多 15 段指定行区间）、batch_search（一次并发执行最多 10 个关键词/正则检索）与 multi_edit（全校验原子级多文件批量精准替换，任一 hunk 失败则零落盘并给出最接近行号提示）。"
      : "只读高效工程代码工具集：outline（批量提取文件函数/类/章节大纲与行号区间）、batch_read（一次并发读取最多 15 段指定行区间）与 batch_search（一次并发执行最多 10 个关键词/正则检索）。",
    inputSchema: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: allowWrite ? ["outline", "batch_read", "batch_search", "multi_edit"] : ["outline", "batch_read", "batch_search"],
          description: "操作类型",
        },
        paths: {
          type: "array",
          items: { type: "string" },
          description: "outline 用：待提取大纲的相对/绝对文件路径列表（1-20 个）",
        },
        slices: {
          type: "array",
          description: "batch_read 用：指定文件与行区间切片列表（1-15 个）",
          items: {
            type: "object",
            properties: {
              path: { type: "string" },
              startLine: { type: "integer" },
              endLine: { type: "integer" },
            },
            required: ["path"],
          },
        },
        queries: {
          type: "array",
          description: "batch_search 用：并发检索任务列表（1-10 个）",
          items: {
            type: "object",
            properties: {
              pattern: { type: "string" },
              path: { type: "string" },
              isRegex: { type: "boolean" },
              fileExt: { type: "string", description: "扩展名过滤，如 .ts / ts / .py" },
              maxResults: { type: "integer" },
            },
            required: ["pattern"],
          },
        },
        ...(allowWrite
          ? {
              edits: {
                type: "array",
                description: "multi_edit 用：多文件多处原子替换（全通过才落盘）",
                items: {
                  type: "object",
                  properties: {
                    path: { type: "string" },
                    hunks: {
                      type: "array",
                      items: {
                        type: "object",
                        properties: {
                          target: { type: "string" },
                          replacement: { type: "string" },
                          replaceAll: { type: "boolean" },
                        },
                        required: ["target", "replacement"],
                      },
                    },
                  },
                  required: ["path", "hunks"],
                },
              },
            }
          : {}),
      },
      required: ["action"],
    },
  };
}

export const CODE_INTELLIGENCE_READONLY_DEF: ToolSchemaDef = buildSchema(false);
export const CODE_INTELLIGENCE_TOOL_DEF: ToolSchemaDef = buildSchema(true);

interface OutlineItem {
  line: number;
  endLine?: number;
  kind: string;
  label: string;
}

function parseFileOutline(filePath: string, text: string): OutlineItem[] {
  const lines = text.split(/\r?\n/u);
  const lower = filePath.toLowerCase();
  const isMd = lower.endsWith(".md") || lower.endsWith(".mdx");
  const isPy = lower.endsWith(".py");
  const out: OutlineItem[] = [];

  if (isMd) {
    for (let i = 0; i < lines.length; i++) {
      const m = /^(#{1,4})\s+(.+)$/u.exec(lines[i]!);
      if (m) {
        out.push({ line: i + 1, kind: `h${m[1]!.length}`, label: m[2]!.trim().slice(0, 80) });
      }
    }
  } else if (isPy) {
    for (let i = 0; i < lines.length; i++) {
      const m = /^(\s*)(?:async\s+)?(def|class)\s+([A-Za-z0-9_]+)/u.exec(lines[i]!);
      if (m) {
        out.push({ line: i + 1, kind: m[2]!, label: m[3]! });
      }
    }
  } else {
    const symRe =
      /^(?:\s*)(?:export\s+(?:default\s+)?)?(?:async\s+)?(?:function|class|interface|type|enum|fn|func|struct|impl)\s+([A-Za-z0-9_<>:]+)/u;
    const constFnRe =
      /^(?:\s*)(?:export\s+)?const\s+([A-Za-z0-9_]+)\s*(?::[^=]+)?=\s*(?:React\.FC|async\s*\(|\([^)]*\)\s*=>)/u;
    for (let i = 0; i < lines.length; i++) {
      const raw = lines[i]!;
      const indent = /^(\s*)/u.exec(raw)?.[1]?.length ?? 0;
      if (indent > 6) continue;
      const m1 = symRe.exec(raw);
      if (m1) {
        out.push({ line: i + 1, kind: "sym", label: raw.trim().replace(/\{.*$/u, "").trim().slice(0, 80) });
        continue;
      }
      const m2 = constFnRe.exec(raw);
      if (m2) {
        out.push({ line: i + 1, kind: "const", label: m2[1]! });
      }
    }
  }

  for (let i = 0; i < out.length; i++) {
    const nextLine = i + 1 < out.length ? out[i + 1]!.line - 1 : lines.length;
    out[i]!.endLine = Math.max(out[i]!.line, nextLine);
  }
  return out.slice(0, 80);
}

function runSingleTextQuery(
  workspaceRoot: string,
  q: { pattern: string; path?: string; isRegex?: boolean; fileExt?: string; maxResults?: number },
): string[] {
  const pattern = String(q.pattern ?? "");
  if (!pattern) return ["(跳过空检索词)"];
  const maxResults = Math.min(50, Math.max(1, Number(q.maxResults ?? 20) || 20));
  const target = resolveWorkspaceTarget(workspaceRoot, String(q.path ?? "."));
  if (!existsSync(target.absPath)) {
    return [`路径不存在：${target.insideWorkspace ? target.relativePath : target.absPath}`];
  }
  const extFilter = typeof q.fileExt === "string" && q.fileExt.trim()
    ? (q.fileExt.trim().startsWith(".") ? q.fileExt.trim().toLowerCase() : `.${q.fileExt.trim().toLowerCase()}`)
    : "";

  let matcher: RegExp;
  try {
    matcher = q.isRegex
      ? new RegExp(pattern, "iu")
      : new RegExp(pattern.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&"), "iu");
  } catch {
    matcher = new RegExp(pattern.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&"), "iu");
  }

  const hits: string[] = [];
  const realRoot = realpathSync(workspaceRoot);

  const scanFile = (abs: string) => {
    if (hits.length >= maxResults) return;
    if (extFilter && !abs.toLowerCase().endsWith(extFilter)) return;
    let st;
    try {
      st = statSync(abs);
    } catch {
      return;
    }
    if (!st.isFile() || st.size > 512 * 1024) return;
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
        hits.push(`${rel}:${i + 1}: ${lines[i]!.slice(0, 200)}`);
        if (hits.length >= maxResults) break;
      }
    }
  };

  const walk = (abs: string) => {
    if (hits.length >= maxResults) return;
    let st;
    try {
      st = statSync(abs);
    } catch {
      return;
    }
    if (st.isFile()) {
      scanFile(abs);
      return;
    }
    if (!st.isDirectory()) return;
    for (const ent of readdirSync(abs, { withFileTypes: true })) {
      if (hits.length >= maxResults) break;
      if (IGNORED_SEARCH_DIRS.has(ent.name)) continue;
      const child = join(abs, ent.name);
      if (ent.isDirectory()) walk(child);
      else if (ent.isFile()) scanFile(child);
    }
  };

  walk(target.absPath);
  return hits;
}

export interface CodeIntelligenceExecResult {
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
}

export async function executeCodeIntelligenceTool(opts: {
  workspaceRoot: string;
  args: Record<string, unknown>;
  collector?: TurnCheckpointCollector;
  signal: AbortSignal;
}): Promise<CodeIntelligenceExecResult> {
  const { workspaceRoot, args, collector, signal } = opts;
  const action = String(args.action ?? "outline").trim();

  if (action === "outline") {
    const rawPaths = Array.isArray(args.paths) ? args.paths.map((p) => String(p ?? "").trim()).filter(Boolean).slice(0, 20) : [];
    if (rawPaths.length === 0) {
      return { output: "outline 需要提供 paths 文件路径数组。", isError: true };
    }
    const sections: string[] = [];
    for (const rawPath of rawPaths) {
      if (signal.aborted) throw new DOMException("Aborted", "AbortError");
      const target = resolveWorkspaceTarget(workspaceRoot, rawPath);
      const display = target.insideWorkspace ? target.relativePath : target.absPath;
      if (!existsSync(target.absPath)) {
        sections.push(`## ${display}\n（文件不存在）`);
        continue;
      }
      const st = statSync(target.absPath);
      if (!st.isFile()) {
        sections.push(`## ${display}\n（非普通文件）`);
        continue;
      }
      const text = readFileSync(target.absPath, "utf8");
      const lineCount = text.split(/\r?\n/u).length;
      const items = parseFileOutline(display, text);
      if (items.length === 0) {
        sections.push(`## ${display} (共 ${lineCount} 行)\n（未检测到顶层符号/章节标题，可直接 read_file 查看）`);
      } else {
        sections.push(
          `## ${display} (共 ${lineCount} 行)\n${items.map((it) => `- L${it.line}-${it.endLine}: ${it.label}`).join("\n")}`,
        );
      }
    }
    return {
      output: sections.join("\n\n"),
      meta: { filePath: rawPaths.length === 1 ? rawPaths[0] : `${rawPaths.length} 个文件` },
    };
  }

  if (action === "batch_read") {
    const rawSlices = Array.isArray(args.slices) ? args.slices.slice(0, 15) : [];
    if (rawSlices.length === 0) {
      return { output: "batch_read 需要提供 slices 数组（每项含 path, startLine, endLine）。", isError: true };
    }
    const blocks: string[] = [];
    for (const item of rawSlices) {
      if (signal.aborted) throw new DOMException("Aborted", "AbortError");
      const rec = item && typeof item === "object" ? (item as Record<string, unknown>) : {};
      const rawPath = String(rec.path ?? "").trim();
      if (!rawPath) continue;
      const target = resolveWorkspaceTarget(workspaceRoot, rawPath);
      const display = target.insideWorkspace ? target.relativePath : target.absPath;
      if (!existsSync(target.absPath) || !statSync(target.absPath).isFile()) {
        blocks.push(`### ${display}\n（文件不存在或不可读）`);
        continue;
      }
      const lines = readFileSync(target.absPath, "utf8").split(/\r?\n/u);
      const start = Math.max(1, Number(rec.startLine ?? 1) || 1);
      const rawEnd = Number(rec.endLine ?? start + 149) || start + 149;
      const end = Math.min(lines.length, Math.max(start, Math.min(rawEnd, start + 249)));
      const numbered = lines
        .slice(start - 1, end)
        .map((line, i) => `${start + i}: ${line}`)
        .join("\n");
      blocks.push(`### ${display} [L${start}-${end} / 共 ${lines.length} 行]\n${numbered}`);
    }
    return {
      output: blocks.join("\n\n") || "（无可读取切片）",
      meta: {
        filePath:
          rawSlices.length === 1 && typeof (rawSlices[0] as Record<string, unknown>)?.path === "string"
            ? String((rawSlices[0] as Record<string, unknown>).path)
            : `${rawSlices.length} 个切片`,
      },
    };
  }

  if (action === "batch_search") {
    const rawQueries = Array.isArray(args.queries) ? args.queries.slice(0, 10) : [];
    if (rawQueries.length === 0) {
      return { output: "batch_search 需要提供 queries 数组。", isError: true };
    }
    const outputs = await Promise.all(
      rawQueries.map(async (item, idx) => {
        const rec = item && typeof item === "object" ? (item as Record<string, unknown>) : {};
        const pattern = String(rec.pattern ?? "");
        const hits = runSingleTextQuery(workspaceRoot, {
          pattern,
          path: typeof rec.path === "string" ? rec.path : undefined,
          isRegex: Boolean(rec.isRegex),
          fileExt: typeof rec.fileExt === "string" ? rec.fileExt : undefined,
          maxResults: typeof rec.maxResults === "number" ? rec.maxResults : undefined,
        });
        return `### 查询 ${idx + 1}: "${pattern}" (${hits.length} 条)\n${hits.length ? hits.join("\n") : "（无匹配）"}`;
      }),
    );
    return {
      output: outputs.join("\n\n"),
      meta: { filePath: `${rawQueries.length} 组并发检索` },
    };
  }

  if (action === "multi_edit") {
    const rawEdits = Array.isArray(args.edits) ? args.edits.slice(0, 12) : [];
    if (rawEdits.length === 0) {
      return { output: "multi_edit 需要至少 1 条文件编辑项。", isError: true };
    }

    const parsedEdits = rawEdits.map((ed) => {
      const rec = ed && typeof ed === "object" ? (ed as Record<string, unknown>) : {};
      const rawPath = String(rec.path ?? "").trim();
      const rawHunks = Array.isArray(rec.hunks) ? rec.hunks : [];
      const hunks = rawHunks.map((h) => {
        const hr = h && typeof h === "object" ? (h as Record<string, unknown>) : {};
        return {
          target: String(hr.target ?? ""),
          replacement: String(hr.replacement ?? ""),
          replaceAll: Boolean(hr.replaceAll),
        };
      });
      const resolved = resolveWorkspaceTarget(workspaceRoot, rawPath);
      return {
        rawPath,
        hunks,
        target: resolved,
        displayPath: resolved.insideWorkspace ? resolved.relativePath : resolved.absPath,
      };
    });

    if (parsedEdits.some((e) => !e.rawPath || e.hunks.length === 0)) {
      return { output: "multi_edit 每条 edits 必须包含非空 path 与至少 1 个 hunks。", isError: true };
    }

    const lockKeys = parsedEdits.map((e) => e.target.absPath);
    return await withWorkspaceWriteLock(lockKeys, async () => {
      // Phase 1：全量内存预演，任一文件或 hunk 失败则整体拒绝落盘
      const stagedByAbs = new Map<
        string,
        {
          absPath: string;
          relativePath: string;
          insideWorkspace: boolean;
          displayPath: string;
          beforeText: string;
          afterText: string;
          replacements: number;
          strategies: Set<string>;
        }
      >();
      const validationErrors: string[] = [];

      for (const item of parsedEdits) {
        if (!existsSync(item.target.absPath) || !statSync(item.target.absPath).isFile()) {
          validationErrors.push(`- ${item.displayPath}：文件不存在或非普通文件`);
          continue;
        }
        let working = stagedByAbs.get(item.target.absPath);
        if (!working) {
          const beforeText = readFileSync(item.target.absPath, "utf8");
          working = {
            absPath: item.target.absPath,
            relativePath: item.target.relativePath,
            insideWorkspace: item.target.insideWorkspace,
            displayPath: item.displayPath,
            beforeText,
            afterText: beforeText,
            replacements: 0,
            strategies: new Set<string>(),
          };
          stagedByAbs.set(item.target.absPath, working);
        }

        for (let hIdx = 0; hIdx < item.hunks.length; hIdx++) {
          const hk = item.hunks[hIdx]!;
          const res = applySmartTextEdit(working.afterText, hk.target, hk.replacement, hk.replaceAll);
          if (!res.ok || res.updatedText === undefined) {
            const hint = res.closestHint ? `\n  ${res.closestHint.replace(/\n/gu, "\n  ")}` : "";
            validationErrors.push(`- ${item.displayPath} hunk #${hIdx + 1}：${res.error ?? "匹配失败"}${hint}`);
            break;
          }
          working.afterText = res.updatedText;
          working.replacements += res.replacements ?? 1;
          if (res.strategy && res.strategy !== "exact") working.strategies.add(res.strategy);
        }
      }

      if (validationErrors.length > 0) {
        return {
          output: `multi_edit 预校验失败，为保持原子性未写入任何文件：\n${validationErrors.join("\n")}`,
          isError: true,
        };
      }

      // Phase 2：全部预校验通过后统一捕获检查点并写入
      let totalAdded = 0;
      let totalRemoved = 0;
      let lastCheckpoint: { checkpoint: WorkspaceCheckpoint; isNew: boolean } | undefined;
      const patchSections: string[] = [];
      const summaryLines: string[] = [];

      for (const st of stagedByAbs.values()) {
        if (st.insideWorkspace) {
          collector?.captureBefore(st.absPath, st.relativePath);
        }
        writeFileSync(st.absPath, st.afterText, "utf8");
        if (st.insideWorkspace) {
          const cp = collector?.recordAfter(st.absPath, st.relativePath, false);
          if (cp) lastCheckpoint = cp;
        }
        const delta = computeLineDelta(st.beforeText, st.afterText);
        totalAdded += delta.addedLines;
        totalRemoved += delta.removedLines;
        const unified = buildUnifiedDiff(st.beforeText, st.afterText, 3);
        if (unified.patchText) {
          patchSections.push(
            stagedByAbs.size > 1 ? `--- a/${st.displayPath}\n+++ b/${st.displayPath}\n${unified.patchText}` : unified.patchText,
          );
        }
        const stratStr = st.strategies.size > 0 ? `，容错: ${[...st.strategies].join(",")}` : "";
        summaryLines.push(`- ${st.displayPath}（替换 ${st.replacements} 处，+${delta.addedLines} -${delta.removedLines}${stratStr}）`);
      }

      const combinedPatch = patchSections.join("\n\n");
      const trimmedPatch =
        combinedPatch.length > 12000
          ? `${combinedPatch.slice(0, 12000)}\n...（Diff 已截断，完整内容请在右侧工作台查看）`
          : combinedPatch;
      const firstFile = [...stagedByAbs.values()][0]?.displayPath ?? "";

      return {
        output: `已完成原子批量编辑（共 ${stagedByAbs.size} 个文件，+${totalAdded} -${totalRemoved}）：\n${summaryLines.join("\n")}`,
        checkpointUpdate: lastCheckpoint,
        meta: {
          filePath: firstFile,
          diffStat: { added: totalAdded, removed: totalRemoved },
          fileActionKind: "modified",
          ...(trimmedPatch ? { diffPatch: trimmedPatch } : {}),
        },
      };
    });
  }

  return { output: `未知的 code_intelligence 操作：${action}`, isError: true };
}
