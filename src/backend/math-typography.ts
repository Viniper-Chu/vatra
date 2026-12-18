import type { TypographyRuleId } from "../shared/typography-rules";
export type TypographyMode = "text" | "formula" | "table";

interface TypographyNormalizeResult {
  text: string;
  changed: boolean;
  counts: Record<string, number>;
  warnings: string[];
}

interface StudentLeakAuditResult {
  ok: boolean;
  leaks: string[];
}

const CHOICE_PARENS = "（\u3000\u3000）";

const TOKEN_RE =
  /(?<codeBlock>```[\s\S]*?```|`[^`\n]+`)|(?<img>!\[[^\]]*\]\([^)\n]+\))|(?<htmlTable><table\b[\s\S]*?<\/table>|<pre\b[\s\S]*?<\/pre>)|(?<comment><!--[\s\S]*?-->)|(?<url>https?:\/\/[^\s<>()]+)|(?<displayDollar>\$\$[\s\S]*?\$\$)|(?<displayBracket>\\\[[\s\S]*?\\\])|(?<inlineParen>\\\([\s\S]*?\\\))|(?<inlineDollar>(?<!\\)\$(?!\$)(?:\\.|[^$\\\n])+?(?<!\\)\$)/gu;

const RM_LOG_WRAPPED_RE =
  /\\(?:mathrm|text|operatorname)\s*\{\s*([a-zA-Z]?)\s*\\?(ln|lg|log)(?:\s+([a-zA-Z0-9]))?\s*\}/gu;
const GLUED_FACTOR_LOG_RE =
  /(?<![A-Za-z\\])([a-zA-Z0-9])\s*(ln|lg|log)(?=(?:\s*(?:[_^(\[|{\\]|\d|[a-zA-Z](?![a-zA-Z]))|\s|$))/gu;
const WORD_LOG_PREFIXES = new Set(["b", "c", "f", "g", "p", "s", "v"]);
const BARE_FUNC_RE = /(?<![A-Za-z\\])(ln|lg|log|sin|cos|tan|lim|exp|max|min)(?![A-Za-z])/gu;
const COMPLEX_ISIN_RE = /(?<![A-Za-z\\])i(sin|cos)(?=\s*(?:[a-zA-Z(\\]|\\frac|\\pi))/gu;
const PARALLEL_RE = /\\parallel\b|∥/gu;
const SIMPLE_SLASH_FRAC_RE =
  /(?<![0-9A-Za-z_\\/])(?<num>\\pi|\d{1,3})\s*\/\s*(?<den>\d{1,3})(?![0-9A-Za-z/\\!])/gu;
const RECIPROCAL_TRIG_RE = /(?:\\(?:sec|csc|cot)\b|(?<![A-Za-z\\])(?:sec|csc|cot)(?=\s*[a-zA-Z(\\]))/gu;

const MATH_PROTECTED_CMD_RE = /\\(?:text|textrm|textbf|textit|mbox|hbox|operatorname)\s*\{[^{}]*\}/gu;

const EMPTY_PAREN_SRC =
  "(?:" +
  "\\\\\\((?:\\s|\\\\(?:quad|qquad|enspace|thinspace|,|;|:|~))*\\\\\\)" +
  "|\\$(?:\\s|\\\\(?:quad|qquad|enspace|thinspace|,|;|:|~))*\\((?:\\s|\\\\(?:quad|qquad|enspace|thinspace|,|;|:|~))*\\)(?:\\s|\\\\(?:quad|qquad|enspace|thinspace|,|;|:|~))*\\$" +
  "|(?:\\\\left)?\\(\\s*(?:\\\\(?:quad|qquad|enspace|hspace\\{[^{}]*\\}|\\s|\\u3000|~))*\\s*(?:\\\\right)?\\)" +
  "|（[\\s\\u3000\\\\]*(?:\\\\(?:quad|qquad|enspace|hspace\\{[^{}]*\\}))*[\\s\\u3000]*）" +
  ")";

const EMPTY_PAREN_ONLY_RE = new RegExp(`^\\s*${EMPTY_PAREN_SRC}\\s*$`, "u");
const STEM_TAIL_PAREN_RE = new RegExp(`(\\S)[ \\t]*${EMPTY_PAREN_SRC}[ \\t]*([.。]?)[ \\t]*$`, "u");
const OPTION_LINE_RE = /^\s*([A-D])\s*([.．、])\s*(.+)$/u;
const REF_DATA_LINE_RE = /^\s*(?:参考数据|附(?:参考数据|表|：|:)|（?参考公式)/u;
const SCORE_PREFIX_RE = /^(\s*\d{1,2})\s*[.．、]\s*[（(]\s*(\d{1,2})\s*分\s*[）)]\s*/u;
const SECTION_HEADING_RE = /^(\s*[一二三四五六七八九十]+、[^\n（(]{1,24})\(([^()\n]+)\)(\s*)$/u;
const SUBQ_NUM_RE = /^(\s*)[（(]\s*(\d{1,2}|[ivx]{1,4})\s*[）)]\s*/u;
const ORPHAN_DISPLAY_PUNCT_RE = /(\$\$[\s\S]*?\$\$|\\\[[\s\S]*?\\\])[ \t]*\n+[ \t]*([，,。.；;、])/gu;
const LATEX_BLANK_RE = /\\underline\s*\{\s*(?:\\(?:quad|qquad|hspace\{[^{}]*\}|phantom\{[^{}]*\}|\s|~))+\s*\}/gu;
const UNDERSCORE_RUN_RE = /(?<!_)_(?:_{1,2}|_{4,})(?!_)/gu;

function bump(counts: Record<string, number>, key: TypographyRuleId, delta = 1): void {
  if (delta <= 0) return;
  counts[key] = (counts[key] ?? 0) + delta;
}

function normalizeMathBody(
  body: string,
  counts: Record<string, number>,
  warnings: Set<string>,
): string {
  // 先处理 \mathrm{xln} 等误包
  let next = body.replace(RM_LOG_WRAPPED_RE, (_m, coeff = "", op = "", arg = "") => {
    bump(counts, "upright_log_operator");
    const c = coeff ? `${coeff}` : "";
    const a = arg ? ` ${arg}` : "";
    return `${c}\\${op}${a}`;
  });

  // 保护其余 \text{...} / \mathrm{...} 再做正则替换
  const savedCmds: string[] = [];
  next = next.replace(MATH_PROTECTED_CMD_RE, (full) => {
    const idx = savedCmds.length;
    savedCmds.push(full);
    return `\u0000MP${idx}\u0000`;
  });

  next = next.replace(GLUED_FACTOR_LOG_RE, (full, factor: string, op: string, offset: number, src: string) => {
    if (op === "log" && WORD_LOG_PREFIXES.has(factor.toLowerCase())) {
      const after = src.slice(offset + full.length);
      if (!after.startsWith("_") && !after.startsWith("(")) {
        return full;
      }
    }
    bump(counts, "glued_factor_log");
    return `${factor}\\${op}`;
  });

  next = next.replace(COMPLEX_ISIN_RE, (_m, fn: string) => {
    bump(counts, "complex_isin_fix");
    return `i\\${fn}`;
  });

  next = next.replace(BARE_FUNC_RE, (_m, fn: string) => {
    bump(counts, "upright_math_func");
    return `\\${fn}`;
  });

  next = next.replace(PARALLEL_RE, () => {
    bump(counts, "parallel_double_slash");
    return "\\mathrel{/\\!/}";
  });

  next = next.replace(SIMPLE_SLASH_FRAC_RE, (_m, num: string, den: string) => {
    bump(counts, "stacked_fraction");
    return `\\frac{${num}}{${den}}`;
  });

  next = next.replace(LATEX_BLANK_RE, () => {
    bump(counts, "blank_underline_unified");
    return "\\underline{\\hspace{1.4cm}}";
  });

  if (RECIPROCAL_TRIG_RE.test(next)) {
    warnings.add("检测到 sec/csc/cot 记号：若面向全国一卷正式讲义，请人工核实是否需改为 cos/sin 分式表达。");
  }
  RECIPROCAL_TRIG_RE.lastIndex = 0;

  if (/(?<!\/)(?<!\\!)\/(?!\/)(?!\\!)/u.test(next)) {
    warnings.add("数学式内仍含复合斜杠 `/`，建议人工确认是否应改为上下分式 \\frac{...}{...}。");
  }

  return next.replace(/\u0000MP(\d+)\u0000/gu, (_m, i) => savedCmds[Number(i)] ?? "");
}

function normalizeChoiceLines(lines: string[], counts: Record<string, number>): string[] {
  const out = [...lines];

  for (let i = 0; i < out.length; i++) {
    const line = out[i]!;
    if (EMPTY_PAREN_ONLY_RE.test(line) && i > 0) {
      let prev = i - 1;
      while (prev >= 0 && !out[prev]!.trim()) prev--;
      if (prev >= 0 && !OPTION_LINE_RE.test(out[prev]!)) {
        const nextLine = out.slice(i + 1).find((l) => l.trim());
        if (nextLine && (OPTION_LINE_RE.test(nextLine) || REF_DATA_LINE_RE.test(nextLine))) {
          const cleanPrev = out[prev]!.replace(/[。.]\s*$/u, "");
          out[prev] = `${cleanPrev}${CHOICE_PARENS}`;
          out.splice(i, 1);
          i--;
          bump(counts, "choice_parens_aligned");
          continue;
        }
      }
    }

    if (REF_DATA_LINE_RE.test(line)) {
      const m = STEM_TAIL_PAREN_RE.exec(line);
      if (m && i > 0) {
        let prev = i - 1;
        while (prev >= 0 && !out[prev]!.trim()) prev--;
        if (prev >= 0 && !OPTION_LINE_RE.test(out[prev]!)) {
          out[i] = line.replace(STEM_TAIL_PAREN_RE, "$1$2");
          if (!out[prev]!.includes(CHOICE_PARENS)) {
            out[prev] = `${out[prev]!.replace(/[。.]\s*$/u, "")}${CHOICE_PARENS}`;
          }
          bump(counts, "choice_parens_moved_off_ref");
          continue;
        }
      }
    }

    const tail = STEM_TAIL_PAREN_RE.exec(line);
    if (tail) {
      const lookahead = out.slice(i + 1, i + 4).find((l) => l.trim());
      if (lookahead && (OPTION_LINE_RE.test(lookahead) || REF_DATA_LINE_RE.test(lookahead))) {
        const replaced = line.replace(STEM_TAIL_PAREN_RE, `$1${CHOICE_PARENS}`);
        if (replaced !== line) {
          out[i] = replaced;
          bump(counts, "choice_parens_unified");
        }
      }
    }
  }

  return out;
}

export function normalizeMathTypography(
  rawText: string,
  mode: TypographyMode = "text",
): TypographyNormalizeResult {
  const counts: Record<string, number> = {};
  const warnings = new Set<string>();
  const original = rawText ?? "";
  if (!original.trim()) {
    return { text: original, changed: false, counts, warnings: [] };
  }

  // 保护代码块、图片、表格等区域并规整数学段
  let rebuilt = "";
  let cursor = 0;
  TOKEN_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = TOKEN_RE.exec(original)) !== null) {
    const start = match.index;
    if (start > cursor) {
      rebuilt += original.slice(cursor, start);
    }
    const groups = match.groups ?? {};
    const full = match[0];
    if (groups.displayDollar) {
      const inner = full.slice(2, -2);
      rebuilt += `$$${normalizeMathBody(inner, counts, warnings)}$$`;
    } else if (groups.displayBracket) {
      const inner = full.slice(2, -2);
      rebuilt += `\\[${normalizeMathBody(inner, counts, warnings)}\\]`;
    } else if (groups.inlineParen) {
      const inner = full.slice(2, -2);
      rebuilt += `\\(${normalizeMathBody(inner, counts, warnings)}\\)`;
    } else if (groups.inlineDollar) {
      const inner = full.slice(1, -1);
      rebuilt += `$${normalizeMathBody(inner, counts, warnings)}$`;
    } else {
      rebuilt += full;
    }
    cursor = start + full.length;
  }
  if (cursor < original.length) {
    rebuilt += original.slice(cursor);
  }

  // formula 模式下直接对裸 LaTeX 再做一遍无边界清洗（不损坏已有反斜杠）
  if (mode === "formula" && !/[\$\[]/u.test(original)) {
    rebuilt = normalizeMathBody(rebuilt, counts, warnings);
  }

  // 将展示公式后孤立标点拉回公式末尾
  rebuilt = rebuilt.replace(ORPHAN_DISPLAY_PUNCT_RE, (_m, block: string, punct: string) => {
    bump(counts, "orphan_display_punct_fixed");
    if (block.endsWith("$$")) {
      return `${block.slice(0, -2)}${punct}$$`;
    }
    if (block.endsWith("\\]")) {
      return `${block.slice(0, -2)}${punct}\\]`;
    }
    return `${block}${punct}`;
  });

  if (mode !== "formula") {
    // 保护行内数学/代码/链接后再执行文本行标点与子问编号规整
    const savedTokens: string[] = [];
    const maskedRebuilt = rebuilt.replace(TOKEN_RE, (full) => {
      const idx = savedTokens.length;
      savedTokens.push(full);
      return `\u0000TK${idx}\u0000`;
    });
    const rawLines = maskedRebuilt.split(/\r?\n/u);
    let inCode = false;
    const processedLines = rawLines.map((line) => {
      if (line.trim().startsWith("```")) {
        inCode = !inCode;
        return line;
      }
      if (inCode || /^\s*!\[/u.test(line)) return line;

      let cur = line;
      if (SECTION_HEADING_RE.test(cur)) {
        cur = cur.replace(SECTION_HEADING_RE, (_m, left: string, inner: string, tail: string) => {
          bump(counts, "section_parens_fullwidth");
          return `${left}（${inner}）${tail}`;
        });
      }
      if (SCORE_PREFIX_RE.test(cur)) {
        cur = cur.replace(SCORE_PREFIX_RE, (_m, num: string, pts: string) => {
          bump(counts, "score_prefix_unified");
          return `${num.trimStart()}.（${pts}分）`;
        });
      }
      if (SUBQ_NUM_RE.test(cur)) {
        cur = cur.replace(SUBQ_NUM_RE, (_m, lead: string, token: string) => {
          if (cur.includes(`（${token}）`) && cur.indexOf(`（${token}）`) === lead.length) {
            return _m;
          }
          bump(counts, "subquestion_parens_unified");
          return `${lead}（${token}）`;
        });
      }
      if (mode === "text" && !cur.trim().startsWith("#")) {
        cur = cur.replace(
          /([，,。.；;：:\s]|^)\(\s*(\d{1,2}|i{1,3}|iv)\s*\)(?=\s*(?:[\u4e00-\u9fffA-Za-z]|\u0000TK\d+\u0000))/gu,
          (_m, lead: string, token: string) => {
            bump(counts, "subquestion_parens_unified");
            return `${lead}（${token}）`;
          },
        );
      }
      cur = cur.replace(UNDERSCORE_RUN_RE, () => {
        bump(counts, "blank_underline_unified");
        return "____";
      });
      if (mode === "text" && cur.trim() && !cur.trim().startsWith("#") && !REF_DATA_LINE_RE.test(cur)) {
        cur = cur.replace(/。([ \t]*)(?=[A-Za-z0-9\u0000])/gu, () => {
          bump(counts, "prose_solid_period");
          return ". ";
        });
        cur = cur.replace(/。/gu, () => {
          bump(counts, "prose_solid_period");
          return ".";
        });
      }
      return cur;
    });

    const unmaskedLines = processedLines.map((line) =>
      line.replace(/\u0000TK(\d+)\u0000/gu, (_m, idx) => savedTokens[Number(idx)] ?? ""),
    );
    const afterChoice = normalizeChoiceLines(unmaskedLines, counts);
    rebuilt = afterChoice.join("\n");
  }

  return {
    text: rebuilt,
    changed: rebuilt !== original,
    counts,
    warnings: [...warnings],
  };
}

export function auditStudentEditionLeak(text: string): StudentLeakAuditResult {
  const leaks: string[] = [];
  const patterns: Array<{ label: string; re: RegExp }> = [
    { label: "含教师版【答案】标签", re: /【答案】/u },
    { label: "含教师版【解析】标签", re: /【解析】/u },
    { label: "含「参考答案」段落", re: /(?:^|\n)\s*(?:参考答案|答案[：:])/u },
    { label: "含「详细解析」段落", re: /(?:^|\n)\s*(?:详细解析|解析[：:])/u },
    { label: "含教师红解标记 color/#B91C1C", re: /\\textcolor\{[^}]*(?:teacher|red|B91C1C)/iu },
  ];
  for (const p of patterns) {
    if (p.re.test(text)) leaks.push(p.label);
  }
  return {
    ok: leaks.length === 0,
    leaks,
  };
}
