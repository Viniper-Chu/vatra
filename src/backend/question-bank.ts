import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { extname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { QuestionBankHit } from "../shared/protocol";
import type { ToolSchemaDef } from "./providers/types";
import { WORKSPACE_SCAN_IGNORED_DIRS } from "./workspace-tools";
import { clampIntArg, type IntArgSpec } from "./tools/int-arg";

const QUESTION_HITS_ARG = { def: 8, min: 1, max: 20 } satisfies IntArgSpec;

export const SEARCH_QUESTION_BANK_TOOL_DEF: ToolSchemaDef = {
  name: "search_question_bank",
  description:
    "检索用户配置的本地数学题库目录与当前工作区中的 SQLite / TeX / Markdown / JSON 题目，返回按题干/公式相似度排序的原题定位（路径、行号或主键）、原解摘要以及含图标记 visual。",
  inputSchema: {
    type: "object",
    properties: {
      query: {
        type: "string",
        description: "题干核心条件、关键表达式或查重关键词（建议优先包含已知条件与关键待求式）",
      },
      limit: {
        type: "integer",
        description: `返回最多命中条数，默认 ${QUESTION_HITS_ARG.def}，最大 ${QUESTION_HITS_ARG.max}`,
      },
    },
    required: ["query"],
  },
};

const VISUAL_RE = /\\includegraphics|tikzpicture|<img\b|!\[[^\]]*\]|如图|见图|下图|右图/iu;

function normalizeMathForSimilarity(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/\\(left|right|displaystyle|mathrm|text|textbf|mathbf)/gu, "")
    .replace(/\\dfrac/gu, "\\frac")
    .replace(/\\ln\b/gu, "ln")
    .replace(/\\log\b/gu, "log")
    .replace(/\\sin\b/gu, "sin")
    .replace(/\\cos\b/gu, "cos")
    .replace(/\\tan\b/gu, "tan")
    .replace(/\\exp\b/gu, "exp")
    .replace(/\\pi\b/gu, "pi")
    .replace(/[\s{}$,;；。，、：:()[\]]+/gu, " ")
    .trim();
}

function extractSearchTokens(norm: string): string[] {
  const words = norm.split(/\s+/u).filter((w) => w.length >= 2);
  const compact = norm.replace(/\s+/gu, "");
  const bigrams: string[] = [];
  for (let i = 0; i < compact.length - 1; i++) {
    bigrams.push(compact.slice(i, i + 2));
  }
  return [...new Set([...words, ...bigrams])];
}

function scoreSimilarity(queryNorm: string, queryTokens: Set<string>, candidateRaw: string): number {
  const candNorm = normalizeMathForSimilarity(candidateRaw);
  if (!candNorm || !queryNorm) return 0;

  if (candNorm.includes(queryNorm)) return 0.96;

  const candTokens = new Set(extractSearchTokens(candNorm));
  if (candTokens.size === 0 || queryTokens.size === 0) return 0;

  let overlap = 0;
  let strongWordOverlap = 0;
  let strongTotal = 0;
  for (const tok of queryTokens) {
    if (tok.length >= 3) strongTotal += 1;
    if (candTokens.has(tok)) {
      overlap += 1;
      if (tok.length >= 3) strongWordOverlap += 1;
    }
  }
  const coverage = overlap / queryTokens.size;
  const jaccard = overlap / (queryTokens.size + candTokens.size - overlap);
  const strongBonus = strongTotal > 0 ? strongWordOverlap / strongTotal : coverage;

  return Math.min(0.95, Math.round((coverage * 0.5 + jaccard * 0.25 + strongBonus * 0.25) * 1000) / 1000);
}

function collectCandidateFiles(dirs: string[]): string[] {
  const seenRoots = new Set<string>();
  const out: string[] = [];

  for (const rawDir of dirs) {
    if (!rawDir || !existsSync(rawDir)) continue;
    let realRoot: string;
    try {
      realRoot = realpathSync(rawDir);
    } catch {
      continue;
    }
    if (seenRoots.has(realRoot)) continue;
    seenRoots.add(realRoot);

    const walk = (dir: string, depth: number) => {
      if (out.length >= 400 || depth > 5) return;
      let entries;
      try {
        entries = readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const ent of entries) {
        if (out.length >= 400) break;
        if (WORKSPACE_SCAN_IGNORED_DIRS.has(ent.name) || ent.name.startsWith(".")) continue;
        const abs = join(dir, ent.name);
        if (ent.isDirectory()) {
          walk(abs, depth + 1);
        } else if (ent.isFile()) {
          const ext = extname(ent.name).toLowerCase();
          if ([".db", ".sqlite", ".sqlite3", ".tex", ".md", ".json", ".jsonl"].includes(ext)) {
            out.push(abs);
          }
        }
      }
    };
    walk(realRoot, 0);
  }
  return out;
}

function scanSqliteFile(
  absPath: string,
  queryNorm: string,
  queryTokens: Set<string>,
): QuestionBankHit[] {
  const hits: QuestionBankHit[] = [];
  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(absPath, { open: true, readOnly: true });
    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
      .all() as Array<{ name: string }>;

    for (const { name } of tables) {
      if (!/^[A-Za-z0-9_]+$/u.test(name)) continue;
      const cols = db.prepare(`PRAGMA table_info("${name}")`).all() as Array<{ name: string }>;
      const colNames = cols.map((c) => c.name);
      const textCols = colNames.filter((c) =>
        /stem|question|problem|content|title|body|tex|prompt|text|题干|题目/iu.test(c),
      );
      if (textCols.length === 0) continue;
      const answerCols = colNames.filter((c) =>
        /answer|solution|analysis|解析|解答|答案/iu.test(c),
      );
      const idCol = colNames.find((c) => /^(id|qid|question_id|problem_id)$/iu.test(c)) ?? colNames[0];

      const selectCols = [...new Set([idCol, ...textCols.slice(0, 3), ...answerCols.slice(0, 2)])];
      const rows = db
        .prepare(`SELECT ${selectCols.map((c) => `"${c}"`).join(", ")} FROM "${name}" LIMIT 1500`)
        .all() as Array<Record<string, unknown>>;

      for (const row of rows) {
        const stemText = textCols
          .map((c) => (row[c] == null ? "" : String(row[c])))
          .filter(Boolean)
          .join("\n")
          .trim();
        if (!stemText) continue;

        const sim = scoreSimilarity(queryNorm, queryTokens, stemText);
        if (sim < 0.14) continue;
        const ansText = answerCols
          .map((c) => (row[c] == null ? "" : String(row[c])))
          .filter(Boolean)
          .join("\n")
          .trim();

        hits.push({
          id: `${absPath}::${name}::${String(row[idCol] ?? hits.length)}`,
          sourcePath: absPath,
          locator: `${name}.${idCol}=${String(row[idCol] ?? "?")}`,
          snippet: stemText.slice(0, 320),
          ...(ansText ? { answerSnippet: ansText.slice(0, 260) } : {}),
          similarity: sim,
          visual: VISUAL_RE.test(stemText) || VISUAL_RE.test(ansText),
          format: "sqlite",
        });
      }
    }
  } catch {
    // 跳过无法只读打开的非题目数据库文件
  } finally {
    try {
      db?.close();
    } catch {
      // ignore close error
    }
  }
  return hits;
}

function scanTextChunks(
  absPath: string,
  ext: string,
  queryNorm: string,
  queryTokens: Set<string>,
): QuestionBankHit[] {
  let st;
  try {
    st = statSync(absPath);
  } catch {
    return [];
  }
  if (st.size > 4 * 1024 * 1024) return [];

  let content = "";
  try {
    content = readFileSync(absPath, "utf8");
  } catch {
    return [];
  }

  const hits: QuestionBankHit[] = [];
  if (ext === ".json" || ext === ".jsonl") {
    const items: unknown[] = [];
    if (ext === ".jsonl") {
      for (const line of content.split(/\r?\n/u)) {
        const t = line.trim();
        if (!t) continue;
        try {
          items.push(JSON.parse(t));
        } catch {
          // skip
        }
      }
    } else {
      try {
        const parsed = JSON.parse(content);
        if (Array.isArray(parsed)) items.push(...parsed);
        else if (parsed && typeof parsed === "object") {
          const rec = parsed as Record<string, unknown>;
          const arr = rec.questions ?? rec.items ?? rec.problems ?? rec.data;
          if (Array.isArray(arr)) items.push(...arr);
          else items.push(rec);
        }
      } catch {
        return [];
      }
    }
    items.slice(0, 1500).forEach((item, idx) => {
      if (!item || typeof item !== "object") return;
      const rec = item as Record<string, unknown>;
      const stem = String(
        rec.stem ?? rec.question ?? rec.problem ?? rec.content ?? rec.prompt ?? rec.title ?? "",
      ).trim();
      if (!stem) return;
      const ans = String(rec.answer ?? rec.solution ?? rec.analysis ?? "").trim();
      const sim = scoreSimilarity(queryNorm, queryTokens, stem);
      if (sim < 0.14) return;
      hits.push({
        id: `${absPath}::json::${String(rec.id ?? idx)}`,
        sourcePath: absPath,
        locator: `条目 ${rec.id != null ? `id=${String(rec.id)}` : `#${idx + 1}`}`,
        snippet: stem.slice(0, 320),
        ...(ans ? { answerSnippet: ans.slice(0, 260) } : {}),
        similarity: sim,
        visual: Boolean(rec.visual) || VISUAL_RE.test(stem) || VISUAL_RE.test(ans),
        format: "json",
      });
    });
    return hits;
  }

  // .tex / .md 按题目分割块与行号精确追踪
  const lines = content.split(/\r?\n/u);
  const splitBoundary =
    ext === ".tex"
      ? /^\s*(\\item\b|\\begin\{(?:problem|question|exercise|example)\}|\\section|\\subsection|第\s*[0-9一二三四五六七八九十]+\s*题)/u
      : /^\s*(?:#{1,4}\s+|(?:题目|例\s*[0-9]+|变式\s*[0-9]+|[0-9]+[\.．、]))/u;

  const blocks: Array<{ startLine: number; endLine: number; text: string }> = [];
  let curStart = 1;
  let curLines: string[] = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (
      curLines.length >= 2 &&
      (splitBoundary.test(line) || (curLines.join("\n").length > 700 && line.trim() === ""))
    ) {
      blocks.push({ startLine: curStart, endLine: i, text: curLines.join("\n").trim() });
      curStart = i + 1;
      curLines = [line];
    } else {
      if (curLines.length === 0 && line.trim() === "") {
        curStart = i + 2;
        continue;
      }
      curLines.push(line);
    }
  }
  if (curLines.length > 0) {
    blocks.push({ startLine: curStart, endLine: lines.length, text: curLines.join("\n").trim() });
  }

  for (const blk of blocks) {
    if (!blk.text || blk.text.length < 6) continue;
    const sim = scoreSimilarity(queryNorm, queryTokens, blk.text);
    if (sim < 0.14) continue;
    hits.push({
      id: `${absPath}::L${blk.startLine}`,
      sourcePath: absPath,
      locator: `第 ${blk.startLine}-${blk.endLine} 行`,
      snippet: blk.text.slice(0, 320),
      similarity: sim,
      visual: VISUAL_RE.test(blk.text),
      format: ext === ".tex" ? "tex" : "markdown",
    });
  }
  return hits;
}

export function searchLocalQuestionBank(params: {
  query: string;
  dirs: string[];
  limit?: number;
}): { hits: QuestionBankHit[]; searchedDirs: string[] } {
  const trimmed = params.query.trim();
  const limit = clampIntArg(params.limit, QUESTION_HITS_ARG);
  const validDirs = [...new Set(params.dirs.filter((d) => Boolean(d && existsSync(d))))];
  if (!trimmed || validDirs.length === 0) {
    return { hits: [], searchedDirs: validDirs };
  }

  const queryNorm = normalizeMathForSimilarity(trimmed);
  const queryTokens = new Set(extractSearchTokens(queryNorm));
  const files = collectCandidateFiles(validDirs);

  const allHits: QuestionBankHit[] = [];
  for (const file of files) {
    const ext = extname(file).toLowerCase();
    if (ext === ".db" || ext === ".sqlite" || ext === ".sqlite3") {
      allHits.push(...scanSqliteFile(file, queryNorm, queryTokens));
    } else {
      allHits.push(...scanTextChunks(file, ext, queryNorm, queryTokens));
    }
  }

  allHits.sort((a, b) => b.similarity - a.similarity);
  return {
    hits: allHits.slice(0, limit),
    searchedDirs: validDirs,
  };
}
