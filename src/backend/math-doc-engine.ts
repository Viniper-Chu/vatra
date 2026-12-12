import { validateExamSections, type MathHandoutSectionInput, type MathHandoutQuestionInput } from "./exam-validation";
import { resolveWorkspaceTarget, isCredentialSecretPath } from "./workspace-tools";
import { copyFileSync, mkdtempSync, readdirSync, renameSync, rmSync, statSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, extname, join, resolve } from "node:path";
import type { DocBundleEdition, DocBundleMeta } from "../shared/protocol";
import { auditStudentEditionLeak, normalizeMathTypography, type TypographyMode } from "./math-typography";
import type { ToolSchemaDef } from "./providers/types";
import { runPythonJson, runXelatex } from "./python-runner";

export const MATH_DOC_MANAGE_TOOL_DEF: ToolSchemaDef = {
  name: "math_doc_manage",
  description:
    "vatra-math-doc 数学讲义排版与编译引擎：1) lint_typography 按 Obsidian 数学规范自检并规整文本/文件；2) compile_dual_handout 生成师生双版 PDF（XeLaTeX 编译 + 真实学生物理页码反填 + 零泄露校验 + 150 DPI 预览）与配对 DOCX；3) docx_surgical_edit 保留原格式、公式与表格局部替换 Word 文档。",
  inputSchema: {
    type: "object",
    properties: {
      action: {
        type: "string",
        enum: ["lint_typography", "compile_dual_handout", "docx_surgical_edit"],
        description: "要执行的操作类型",
      },
      mode: {
        type: "string",
        enum: ["text", "formula", "table"],
        description: "lint_typography 时的规整模式（默认 text）",
      },
      text: { type: "string", description: "待检查或规整的 Markdown/LaTeX 文本" },
      filePath: { type: "string", description: "可选文件输入路径（compile_dual_handout 可直接读取工作区 JSON 中的 sections 与卷面配置，免重复输出整卷。另支持 lint_typography / docx_surgical_edit）" },
      applyFix: { type: "boolean", description: "lint_typography 传入 filePath 时是否将规整结果写回文件" },
      outputDir: { type: "string", description: "双版讲义输出子目录（相对工作区，默认 handouts）" },
      slug: { type: "string", description: "双版讲义文件名前缀（默认 math-handout）" },
      title: { type: "string", description: "讲义或试卷主标题" },
      subtitle: { type: "string", description: "副标题或考纲说明" },
      examProfile: {
        type: "string",
        enum: ["custom", "new_curriculum_2024"],
        description: "新课标全国卷数学完整模拟卷选 new_curriculum_2024（自动检查 8+3+3+5、150 分），其他题量选 custom。",
      },
      examInfo: {
        type: "array",
        items: { type: "string" },
        description: "可选三行卷首信息（如 [考试全称, 学科与版本, 年月时长满分]）",
      },
      knowledgeCards: {
        type: "array",
        items: {
          type: "object",
          properties: {
            title: { type: "string" },
            content: { type: "string" },
          },
          required: ["title", "content"],
        },
      },
      sections: {
        type: "array",
        description: "讲义或试卷大题分区数组",
        items: {
          type: "object",
          properties: {
            title: { type: "string", description: "题型标题（如 一、单项选择题（共 2 小题，每小题 5 分，共 10 分。））" },
            questions: {
              type: "array",
              items: {
                type: "object",
                properties: {
                  type: {
                    type: "string",
                    enum: ["single_choice", "multi_choice", "fill", "solution"],
                  },
                  score: { type: "number" },
                  stem: { type: "string" },
                  options: { type: "array", items: { type: "string" } },
                  answer: { type: "string" },
                  analysis: { type: "string" },
                  stepScores: { type: "array", items: { type: "string" } },
                  figurePath: { type: "string", description: "学生与教师共用题图路径（SVG/PNG）" },
                  teacherFigurePath: { type: "string", description: "仅教师版解析辅助图路径" },
                  answerLines: { type: "number", description: "解答题学生作答区预留行数（默认 5）" },
                },
                required: ["type", "stem", "answer", "analysis"],
              },
            },
          },
          required: ["title", "questions"],
        },
      },
      replacements: {
        type: "array",
        description: "docx_surgical_edit 的局部替换列表",
        items: {
          type: "object",
          properties: {
            find: { type: "string" },
            replace: { type: "string" },
          },
          required: ["find", "replace"],
        },
      },
      outputPath: { type: "string", description: "docx_surgical_edit 可选另存路径" },
    },
    required: ["action"],
  },
};

export interface MathHandoutCompileResult {
  ok: boolean;
  output: string;
  docBundle?: DocBundleMeta;
  bundleTitle?: string;
  error?: string;
}

function escapeLatexProse(plain: string): string {
  return plain
    .replace(/\\/gu, "\\textbackslash{}")
    .replace(/([%$&#_{}])/gu, "\\$1")
    .replace(/~/gu, "\\textasciitilde{}")
    .replace(/\^/gu, "\\textasciicircum{}");
}

function measureFillBlankMm(answer: string): number {
  const plain = answer
    .replace(/\\[a-zA-Z]+/gu, "x")
    .replace(/[\${}\s]/gu, "");
  return Math.max(20, Math.min(52, Math.round(plain.length * 3.4 + 14)));
}

/**
 * 将含 $...$ / $$...$$ / **粗体** / 填空横线 的数学讲义文本转换为安全 XeLaTeX 代码。
 */
export function markdownMathToLatex(raw: string, answerForBlank = ""): string {
  const blankMm = measureFillBlankMm(answerForBlank);
  raw = raw.replace(/[①-⑳]/gu, c => "（" + (c.charCodeAt(0) - 0x245f) + "）");
  const parts: string[] = [];
  const tokenRe = /(\$\$[\s\S]*?\$\$|\\\[[\s\S]*?\\\]|\\\([\s\S]*?\\\)|(?<!\\)\$(?!\$)(?:\\.|[^$\\\n])+?(?<!\\)\$)/gu;
  let cursor = 0;
  let match: RegExpExecArray | null;
  while ((match = tokenRe.exec(raw)) !== null) {
    if (match.index > cursor) {
      parts.push(renderProseChunkToLatex(raw.slice(cursor, match.index), blankMm));
    }
    let mathTok = match[0];
    if (mathTok.startsWith("$$")) {
      const inner = mathTok.slice(2, -2).trim();
      parts.push(`\n\\[\n${inner}\n\\]\n`);
    } else {
      parts.push(mathTok);
    }
    cursor = match.index + mathTok.length;
  }
  if (cursor < raw.length) {
    parts.push(renderProseChunkToLatex(raw.slice(cursor), blankMm));
  }
  return parts.join("").trim();
}

function renderProseChunkToLatex(chunk: string, blankMm: number): string {
  const boldTokenRe = /\*\*([^*\n]+)\*\*/gu;
  const segments: string[] = [];
  let cursor = 0;
  let m: RegExpExecArray | null;
  while ((m = boldTokenRe.exec(chunk)) !== null) {
    if (m.index > cursor) {
      segments.push(renderPlainWithBlanks(chunk.slice(cursor, m.index), blankMm));
    }
    segments.push(`\\textbf{${renderPlainWithBlanks(m[1]!, blankMm)}}`);
    cursor = m.index + m[0].length;
  }
  if (cursor < chunk.length) {
    segments.push(renderPlainWithBlanks(chunk.slice(cursor), blankMm));
  }
  return segments
    .join("")
    .replace(/\r?\n\r?\n+/gu, "\n\n")
    .replace(/\r?\n/gu, "\\\\{}\n");
}

function renderPlainWithBlanks(text: string, blankMm: number): string {
  const blankRe = /____+/gu;
  const choiceTailRe = /（[\s\u3000]*）$/u;
  const out: string[] = [];
  let cursor = 0;
  let m: RegExpExecArray | null;
  while ((m = blankRe.exec(text)) !== null) {
    if (m.index > cursor) {
      out.push(escapeLatexProse(text.slice(cursor, m.index)));
    }
    out.push(`\\underline{\\hspace{${blankMm}mm}}`);
    cursor = m.index + m[0].length;
  }
  let tail = text.slice(cursor);
  let hasChoiceTail = false;
  if (choiceTailRe.test(tail)) {
    tail = tail.replace(choiceTailRe, "");
    hasChoiceTail = true;
  }
  out.push(escapeLatexProse(tail));
  if (hasChoiceTail) {
    out.push("\\hfill（\\hspace{1.4em}）");
  }
  return out.join("");
}

function buildTexPreamble(opts: { title: string; isTeacher: boolean; totalStudentPages?: number }): string {
  const roleLabel = opts.isTeacher ? "教师版" : "学生版";
  return [
    "\\documentclass[12pt,a4paper,UTF8,heading=false,scheme=plain]{ctexart}",
    "\\usepackage[a4paper,left=20mm,right=20mm,top=20mm,bottom=21mm,footskip=10mm]{geometry}",
    "\\usepackage{amsmath,amssymb,xcolor,graphicx,fancyhdr}",
    "\\IfFileExists{unicode-math.sty}{\\usepackage{unicode-math}\\IfFontExistsTF{texgyretermes-math.otf}{\\setmathfont{texgyretermes-math.otf}}{}}{}",
    "\\IfFontExistsTF{Times New Roman}{\\setmainfont{Times New Roman}}{}",
    "\\IfFontExistsTF{Source Han Serif SC}{\\setCJKmainfont{Source Han Serif SC}}{\\IfFontExistsTF{SourceHanSerifSC-Regular.otf}{\\setCJKmainfont{SourceHanSerifSC-Regular.otf}[BoldFont=SourceHanSerifSC-Bold.otf]}{\\IfFontExistsTF{Songti SC}{\\setCJKmainfont{Songti SC}}{}}}",
    "\\definecolor{teacherred}{HTML}{B91C1C}",
    "\\definecolor{cardborder}{HTML}{CBD5E1}",
    "\\setlength{\\headheight}{15pt}",
    "\\setlength{\\parindent}{0pt}",
    "\\setlength{\\parskip}{4pt}",
    "\\linespread{1.34}\\selectfont",
    "\\lineskiplimit=3.5pt",
    "\\lineskip=4.5pt",
    "\\newwrite\\vatrapgfile",
    "\\immediate\\openout\\vatrapgfile=\\jobname.pgmap",
    opts.isTeacher
      ? `\\pagestyle{fancy}\n\\fancyhf{}\n\\renewcommand{\\headrulewidth}{0pt}\n\\fancyhead[C]{\\small\\color{gray} ${escapeLatexProse(opts.title)}（${roleLabel}）}\n\\fancyfoot[C]{\\small 第 \\thepage 页\\quad（对应学生版第 \\VatraStudentPage{\\value{page}} 页）}`
      : `\\pagestyle{fancy}\n\\fancyhf{}\n\\renewcommand{\\headrulewidth}{0pt}\n\\fancyhead[C]{\\small\\color{gray} ${escapeLatexProse(opts.title)}（${roleLabel}）}\n\\fancyfoot[C]{\\small 第 \\thepage 页}`,
  ].join("\n");
}

function buildOptionsTex(options: string[] | undefined): string {
  if (!options || options.length === 0) return "";
  const labels = ["A", "B", "C", "D", "E", "F"];
  const items = options.map((opt, idx) => {
    const clean = opt.replace(/^[A-F]\s*[.．、]\s*/u, "").trim();
    return `${labels[idx] ?? String(idx + 1)}. ${markdownMathToLatex(clean)}`;
  });
  const maxLen = Math.max(...options.map((o) => o.replace(/[\$\\{}]/gu, "").length));
  if (options.length === 4 && maxLen <= 12) {
    return `\n\n\\noindent\\begin{tabular}{@{}*{4}{p{\\dimexpr(\\linewidth-6\\tabcolsep)/4-0.1pt\\relax}}@{}}\n${items.join(" & ")}\n\\end{tabular}`;
  }
  if (options.length === 4 && maxLen <= 28) {
    return `\n\n\\noindent\\begin{tabular}{@{}*{2}{p{\\dimexpr(\\linewidth-2\\tabcolsep)/2-0.1pt\\relax}}@{}}\n${items[0]} & ${items[1]} \\\\\n${items[2]} & ${items[3]}\n\\end{tabular}`;
  }
  return `\n\n${items.join("\\\\\n")}`;
}

async function rasterizeSvgIfNeeded(srcPath: string, outDir: string, tag: string): Promise<string | null> {
  if (!existsSync(srcPath)) return null;
  if (srcPath.toLowerCase().endsWith(".svg")) {
    const pngOut = join(outDir, `${tag}.png`);
    const res = await runPythonJson<{ ok: boolean; path?: string }>(
      `
import sys, json
import pymupdf
payload = json.load(sys.stdin)
doc = pymupdf.open(payload["svg"])
page = doc[0]
pix = page.get_pixmap(dpi=220, alpha=False)
pix.save(payload["png"])
doc.close()
print(json.dumps({"ok": True, "path": payload["png"]}))
      `,
      { svg: srcPath, png: pngOut },
    );
    if (res.ok && existsSync(pngOut)) return pngOut;
    return null;
  }
  const safeExt = (extname(srcPath).toLowerCase() || ".png").replace(/[^.\da-z]/gu, "") || ".png";
  const staged = join(outDir, `${tag}${safeExt}`);
  if (resolve(srcPath) !== resolve(staged)) {
    copyFileSync(srcPath, staged);
  }
  return staged;
}

function buildHandoutTexBody(opts: {
  title: string;
  subtitle?: string;
  examInfo?: string[];
  knowledgeCards: Array<{ title: string; content: string }>;
  sections: MathHandoutSectionInput[];
  isTeacher: boolean;
  figureMap: Map<string, string>;
}): string {
  const lines: string[] = [];
  lines.push("\\begin{document}");

  if (opts.examInfo && opts.examInfo.length > 0) {
    lines.push("\\begin{center}");
    opts.examInfo.slice(0, 3).forEach((row, idx) => {
      lines.push(idx === 0 ? `{\\Large\\bfseries ${escapeLatexProse(row)}}\\\\[3pt]` : `{\\normalsize ${escapeLatexProse(row)}}\\\\[2pt]`);
    });
    lines.push("\\end{center}\\vspace{4pt}");
  } else {
    lines.push(`\\begin{center}{\\Large\\bfseries ${escapeLatexProse(opts.title)}（${opts.isTeacher ? "教师版" : "学生版"}）}`);
    if (opts.subtitle) {
      lines.push(`\\\\[4pt]{\\small\\color{gray} ${escapeLatexProse(opts.subtitle)}}`);
    }
    lines.push("\\end{center}\\vspace{4pt}");
  }

  // 教师版紧凑客观题速查区（与各题答案核对一致）
  if (opts.isTeacher) {
    const quickItems: string[] = [];
    let qCounter = 0;
    for (const sec of opts.sections) {
      for (const q of sec.questions) {
        qCounter++;
        if (q.type === "single_choice" || q.type === "multi_choice" || q.type === "fill") {
          quickItems.push(`${qCounter}. ${markdownMathToLatex(q.answer)}`);
        }
      }
    }
    if (quickItems.length > 0) {
      lines.push(
        `\\noindent\\fcolorbox{cardborder}{white}{\\parbox{\\dimexpr\\textwidth-2\\fboxsep-2\\fboxrule\\relax}{\\small\\textcolor{teacherred}{\\textbf{【客观题答案速查】}} ${quickItems.join("\\quad ")}}}\\vspace{6pt}`,
      );
    }
  }

  // 知识卡片（师生同留）
  for (const card of opts.knowledgeCards) {
    lines.push(
      `\n\\begin{samepage}\\noindent\\fcolorbox{cardborder}{white}{\\parbox{\\dimexpr\\textwidth-2\\fboxsep-2\\fboxrule\\relax}{\\textbf{${escapeLatexProse(card.title)}}\\\\[3pt]${markdownMathToLatex(card.content)}}}\\par\\end{samepage}\\vspace{6pt}`,
    );
  }

  let qIndex = 0;
  for (const sec of opts.sections) {
    let firstInSection = true;
    for (const q of sec.questions) {
      qIndex++;
      const scorePrefix = typeof q.score === "number" && q.score > 0 ? `（${q.score}分）` : "";
      const qHead = `${qIndex}.${scorePrefix}`;
      const stemTex = markdownMathToLatex(q.stem, q.answer);
      const optsTex = buildOptionsTex(q.options);

      // Keep the page marker in the same physical box as the question and its choices.
      lines.push("\\par\\penalty0\\noindent\\begin{minipage}{\\linewidth}");
      if (firstInSection) {
        lines.push("\\textbf{" + escapeLatexProse(sec.title) + "}\\par\\vspace{3pt}");
        firstInSection = false;
      }
      lines.push(`\\write\\vatrapgfile{Q:${qIndex}:\\thepage}`);
      lines.push(`\\noindent ${qHead}${stemTex}${optsTex}`);

      const figKey = q.figurePath ? opts.figureMap.get(`fig_${qIndex}`) : undefined;
      if (figKey) {
        lines.push(
          `\n\\begin{center}\\includegraphics[width=0.42\\textwidth,keepaspectratio]{${figKey}}\\end{center}`,
        );
      }
      lines.push("\\end{minipage}\\par\\nopagebreak[4]");

      if (!opts.isTeacher && q.type === "solution") {
        const reserveLines = Math.max(3, Math.min(12, q.answerLines ?? 5));
        lines.push(`\\vspace*{${reserveLines * 14}pt}`);
      }

      if (opts.isTeacher) {
        lines.push(`\\par\\nopagebreak\\vspace{3pt}`);
        lines.push(
          `\\noindent{\\color{teacherred}\\textbf{【答案】}${markdownMathToLatex(q.answer)}}`,
        );
        lines.push(`\\par\\nopagebreak\\vspace{2pt}`);
        const stepSuffix =
          q.stepScores && q.stepScores.length > 0
            ? q.stepScores.map((s) => `\\hfill\\dotfill\\hspace{0.5em}${escapeLatexProse(s)}`).join("\\\\\n")
            : "";
        lines.push(
          `\\noindent{\\color{teacherred}\\textbf{【解析】}${markdownMathToLatex(q.analysis)}${stepSuffix}}`,
        );
        const tFigKey = q.teacherFigurePath ? opts.figureMap.get(`tfig_${qIndex}`) : undefined;
        if (tFigKey) {
          lines.push(
            `\n\\begin{center}\\includegraphics[width=0.38\\textwidth,keepaspectratio]{${tFigKey}}\\end{center}`,
          );
        }
        lines.push("\\ifhmode\\vadjust{\\write\\vatrapgfile{E:" + qIndex + ":\\thepage}}\\else\\write\\vatrapgfile{E:" + qIndex + ":\\thepage}\\fi\\par\\vspace{6pt}");
      } else {
        lines.push(`\\vspace{4pt}`);
      }
    }
  }

  lines.push("\n\\clearpage\n\\immediate\\closeout\\vatrapgfile\n\\end{document}");
  return lines.join("\n");
}

function parsePageMapFile(pgmapPath: string): Map<number, number[]> {
  const map = new Map<number, number[]>();
  if (!existsSync(pgmapPath)) return map;
  const raw = readFileSync(pgmapPath, "utf8");
  for (const line of raw.split(/\r?\n/u)) {
    const m = /^[QE]:(\d+):(\d+)\s*$/u.exec(line.trim());
    if (!m) continue;
    const q = Number(m[1]);
    const p = Number(m[2]);
    if (!map.has(q)) map.set(q, []);
    const pages = map.get(q)!;
    if (line.startsWith("E:") && pages.length) {
      for (let page = pages[0] + 1; page <= p; page++) pages.push(page);
    } else pages.push(p);
  }
  return map;
}

function buildTeacherStudentPageMacro(
  studentQMap: Map<number, number[]>,
  teacherQMap: Map<number, number[]>,
  totalTeacherPages: number,
): { macroTex: string; perPageMapping: Map<number, string> } {
  const teacherPageToStudentPages = new Map<number, number[]>();
  const qByTeacherPage = new Map<number, number[]>();
  for (const [qIdx, tPages] of teacherQMap.entries()) {
    for (const tp of tPages) {
      if (!qByTeacherPage.has(tp)) qByTeacherPage.set(tp, []);
      qByTeacherPage.get(tp)!.push(qIdx);
    }
  }

  let lastKnownStudentPage = 1;
  const perPageMapping = new Map<number, string>();
  const cases: string[] = ["\\relax"];

  for (let tp = 1; tp <= Math.max(1, totalTeacherPages); tp++) {
    const qList = qByTeacherPage.get(tp) ?? [];
    const sPages: number[] = [];
    for (const q of qList) {
      const sp = studentQMap.get(q) ?? [];
      sPages.push(...sp);
    }
    const uniqueSorted = [...new Set(sPages)].sort((a, b) => a - b);
    let label: string;
    if (uniqueSorted.length > 0) {
      lastKnownStudentPage = uniqueSorted.at(-1)!;
      teacherPageToStudentPages.set(tp, uniqueSorted);
      label =
        uniqueSorted[0] === uniqueSorted.at(-1)
          ? String(uniqueSorted[0])
          : `${uniqueSorted[0]}--${uniqueSorted.at(-1)}`;
    } else {
      label = String(lastKnownStudentPage);
    }
    perPageMapping.set(tp, label);
    cases.push(`\\or ${label}`);
  }

  const macroTex = `\\newcommand{\\VatraStudentPage}[1]{\\ifcase#1${cases.join("")}\\else ${lastKnownStudentPage}\\fi}`;
  return { macroTex, perPageMapping };
}

async function inspectAndRenderPdf(
  pdfPath: string,
  footerByPage: Map<number, string>,
  auditLeak: boolean,
  preview = true,
  expectedQuestions?: number,
): Promise<{
  pageCount: number;
  leaks: string[];
  previews: Array<{ page: number; dataUrl: string; footerNote?: string }>;
}> {
  const py = await runPythonJson<{
    ok: boolean;
    pageCount: number;
    extractedText: string;
    pageTexts: string[];
    previews: Array<{ page: number; dataUrl: string }>;
  }>(
    `
import sys, json, base64
import pymupdf

payload = json.load(sys.stdin)
doc = pymupdf.open(payload["pdf"])
texts = []
previews = []
max_preview = min(len(doc), 8) if payload["preview"] else 0
for idx, page in enumerate(doc):
    texts.append(page.get_text("text"))
    if idx < max_preview:
        pix = page.get_pixmap(dpi=150, alpha=False)
        b64 = base64.b64encode(pix.tobytes("png")).decode("ascii")
        previews.append({"page": idx + 1, "dataUrl": f"data:image/png;base64,{b64}"})
count = len(doc)
doc.close()
print(json.dumps({
    "ok": True,
    "pageCount": count,
    "pageTexts": texts,
    "extractedText": "\\n".join(texts),
    "previews": previews
}))
    `,
    { pdf: pdfPath, preview },
    20000,
  );

  if (!py.ok || !py.data) {
    return { pageCount: 0, leaks: [py.error || "PDF 解析失败"], previews: [] };
  }

  const leakAudit = auditLeak ? auditStudentEditionLeak(py.data.extractedText) : { ok: true, leaks: [] };
  const texts = py.data.pageTexts.map(t => t.replace(/\s+/gu, ""));
  if (footerByPage.size) {
    for (const [page, label] of footerByPage) {
      const text = texts[page - 1]?.replace(/(?:--|[–—])/gu, "-");
      if (!text?.includes("对应学生版第" + label.replace("--", "-") + "页")) {
        leakAudit.leaks.push("第 " + page + " 页页脚未匹配");
      }
    }
  }
  if (expectedQuestions !== undefined && !auditLeak) {
    const full = texts.join("");
    if ([...full.matchAll(/【答案】(?:(?!【答案】|【解析】).)+【解析】/gu)].length !== expectedQuestions) {
      leakAudit.leaks.push("教师版答案或解析缺失");
    }
  }
  const previews = py.data.previews.map((p) => {
    const mapped = footerByPage.get(p.page);
    return {
      page: p.page,
      dataUrl: p.dataUrl,
      ...(mapped ? { footerNote: `对应学生版第 ${mapped.replace("--", "–")} 页` } : {}),
    };
  });

  return {
    pageCount: py.data.pageCount,
    leaks: leakAudit.leaks,
    previews,
  };
}

async function generateDualDocxFiles(params: {
  studentDocxPath: string;
  teacherDocxPath: string;
  title: string;
  subtitle?: string;
  knowledgeCards: Array<{ title: string; content: string }>;
  sections: MathHandoutSectionInput[];
}): Promise<{ ok: boolean; error?: string }> {
  const res = await runPythonJson<{ ok: boolean; error?: string }>(
    `
import sys, json, zipfile
import xml.etree.ElementTree as ET

W_NS = "http://schemas.openxmlformats.org/wordprocessingml/2006/main"
XML_NS = "http://www.w3.org/XML/1998/namespace"
ET.register_namespace("w", W_NS)

def wtag(name):
    return f"{{{W_NS}}}{name}"

def make_para(text, bold=False, color=None, size_half_pt=24, align=None, space_after=100):
    p = ET.Element(wtag("p"))
    pPr = ET.SubElement(p, wtag("pPr"))
    if align:
        jc = ET.SubElement(pPr, wtag("jc"))
        jc.set(wtag("val"), align)
    sp = ET.SubElement(pPr, wtag("spacing"))
    sp.set(wtag("after"), str(space_after))
    sp.set(wtag("line"), "340")
    sp.set(wtag("lineRule"), "auto")
    r = ET.SubElement(p, wtag("r"))
    rPr = ET.SubElement(r, wtag("rPr"))
    rFonts = ET.SubElement(rPr, wtag("rFonts"))
    rFonts.set(wtag("ascii"), "Times New Roman")
    rFonts.set(wtag("hAnsi"), "Times New Roman")
    rFonts.set(wtag("eastAsia"), "Source Han Serif SC")
    sz = ET.SubElement(rPr, wtag("sz"))
    sz.set(wtag("val"), str(size_half_pt))
    szCs = ET.SubElement(rPr, wtag("szCs"))
    szCs.set(wtag("val"), str(size_half_pt))
    if bold:
        ET.SubElement(rPr, wtag("b"))
    if color:
        c = ET.SubElement(rPr, wtag("color"))
        c.set(wtag("val"), color)
    t = ET.SubElement(r, wtag("t"))
    t.set(f"{{{XML_NS}}}space", "preserve")
    t.text = text
    return p

def write_docx(out_path, paragraphs):
    doc = ET.Element(wtag("document"))
    body = ET.SubElement(doc, wtag("body"))
    for p in paragraphs:
        body.append(p)
    sectPr = ET.SubElement(body, wtag("sectPr"))
    pgSz = ET.SubElement(sectPr, wtag("pgSz"))
    pgSz.set(wtag("w"), "11906")
    pgSz.set(wtag("h"), "16838")
    pgMar = ET.SubElement(sectPr, wtag("pgMar"))
    for side in ("top", "right", "bottom", "left"):
        pgMar.set(wtag(side), "1134")

    content_types = '''<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
</Types>'''
    rels = '''<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
</Relationships>'''
    doc_bytes = ET.tostring(doc, encoding="utf-8", xml_declaration=True)
    with zipfile.ZipFile(out_path, "w", zipfile.ZIP_DEFLATED) as zf:
        zf.writestr("[Content_Types].xml", content_types)
        zf.writestr("_rels/.rels", rels)
        zf.writestr("word/document.xml", doc_bytes)

payload = json.load(sys.stdin)
for is_teacher, path in ((False, payload["studentDocx"]), (True, payload["teacherDocx"])):
    paras = [
        make_para(f"{payload['title']}（{'教师版' if is_teacher else '学生版'}）", bold=True, size_half_pt=32, align="center", space_after=140)
    ]
    if payload.get("subtitle"):
        paras.append(make_para(payload["subtitle"], size_half_pt=21, color="526075", align="center", space_after=140))
    for card in payload.get("knowledgeCards", []):
        paras.append(make_para(card["title"], bold=True, size_half_pt=24, space_after=60))
        paras.append(make_para(card["content"], size_half_pt=22, space_after=120))
    q_idx = 0
    for sec in payload.get("sections", []):
        paras.append(make_para(sec["title"], bold=True, size_half_pt=24, space_after=100))
        for q in sec.get("questions", []):
            q_idx += 1
            score = f"（{q['score']}分）" if q.get("score") else ""
            paras.append(make_para(f"{q_idx}.{score}{q['stem']}", size_half_pt=24, space_after=60))
            opts = q.get("options") or []
            if opts:
                labels = ["A", "B", "C", "D", "E", "F"]
                opt_line = "   ".join(f"{labels[i] if i < len(labels) else i+1}. {o}" for i, o in enumerate(opts))
                paras.append(make_para(opt_line, size_half_pt=22, space_after=80))
            if is_teacher:
                paras.append(make_para(f"【答案】{q['answer']}", bold=True, color="B91C1C", size_half_pt=23, space_after=50))
                paras.append(make_para(f"【解析】{q['analysis']}", color="B91C1C", size_half_pt=23, space_after=140))
    write_docx(path, paras)
print(json.dumps({"ok": True}))
    `,
    {
      studentDocx: params.studentDocxPath,
      teacherDocx: params.teacherDocxPath,
      title: params.title,
      subtitle: params.subtitle ?? "",
      knowledgeCards: params.knowledgeCards,
      sections: params.sections,
    },
    15000,
  );
  return { ok: Boolean(res.ok), ...(res.error ? { error: res.error } : {}) };
}

export async function compileDualHandout(params: {
  workspaceRoot: string;
  args: Record<string, unknown>;
  signal?: AbortSignal;
}): Promise<MathHandoutCompileResult> {
  const { workspaceRoot, signal } = params;
  let args = params.args;
  if (args.filePath && !args.sections) {
    const target = resolveWorkspaceTarget(workspaceRoot, String(args.filePath));
    if (!target.insideWorkspace || isCredentialSecretPath(target.absPath) || !/\.json$/iu.test(target.absPath)) {
      return { ok: false, output: "请提供工作区内的试卷 JSON 文件。" };
    }
    try {
      if (statSync(target.absPath).size > 8 * 1024 * 1024) throw new Error("文件过大");
      const input = JSON.parse(readFileSync(target.absPath, "utf8"));
      args = { ...input, ...args };
    } catch {
      return { ok: false, output: "无法读取试卷，请检查 JSON 格式及大小（上限 8 MB）。" };
    }
  }
  const slugRaw = String(args.slug ?? "math-handout").trim().replace(/[^a-zA-Z0-9\u4e00-\u9fff_-]+/gu, "-");
  const slug = slugRaw || "math-handout";
  const outputRel = String(args.outputDir ?? "handouts").trim() || "handouts";
  const target = resolveWorkspaceTarget(workspaceRoot, outputRel);
  if (!target.insideWorkspace) return { ok: false, output: "双版输出目录应在工作区内。" };
  const destination = target.absPath;
  const sections = Array.isArray(args.sections) ? args.sections as MathHandoutSectionInput[] : [];
  if (!sections.length) return { ok: false, output: "缺少 sections 题目分区数据。" };
  const standard = args.examProfile === "new_curriculum_2024" ||
    (args.examProfile !== "custom" && /新(?:课标|高考).*数学.*(?:模拟|试)卷/u.test(String(args.title ?? "")));
  const issues = validateExamSections(sections, standard);
  for (const q of sections.flatMap(s => s?.questions ?? [])) {
    for (const path of [q?.figurePath, q?.teacherFigurePath]) {
      if (path && !resolveWorkspaceTarget(workspaceRoot, path).insideWorkspace) issues.push("引用的配图应在工作区内。");
    }
  }
  if (issues.length) return { ok: false, output: "编译前检查未通过：" + issues.join(" ") };
  mkdirSync(destination, { recursive: true });
  const stage = mkdtempSync(join(destination, ".vatra-build-"));
  const prior = join(stage, "prior");
  const moved: string[] = [];
  const saved: string[] = [];
  let keepStage = false;
  try {
    const result = await renderHandout(workspaceRoot, args, signal, stage, slug);
    if (!result.ok || !result.docBundle) return result;
    signal?.throwIfAborted();
    mkdirSync(prior);
    for (const name of readdirSync(stage).filter(n => /\.(?:tex|pdf|pgmap|docx|png|jpg|jpeg)$/iu.test(n))) {
      const dest = join(destination, name);
      if (existsSync(dest)) {
        if (!statSync(dest).isFile()) throw new Error("目标位置已有同名目录。");
        renameSync(dest, join(prior, name));
        saved.push(name);
      }
      renameSync(join(stage, name), dest);
      moved.push(name);
    }
    for (const edition of result.docBundle.editions) {
      if (edition.pdfPath) edition.pdfPath = join(destination, basename(edition.pdfPath));
      if (edition.docxPath) edition.docxPath = join(destination, basename(edition.docxPath));
    }
    result.output = result.output.replaceAll(stage, destination);
    if (standard) result.output += "\n已核对题型、选项、题量与分值，共 19 题、150 分。数学正确性及图形需独立核验。";
    return result;
  } catch (error) {
    try {
      for (const name of moved.reverse()) renameSync(join(destination, name), join(stage, name));
      for (const name of saved) renameSync(join(prior, name), join(destination, name));
    } catch {
      keepStage = true;
      throw new Error("双版回滚未完成，恢复目录为 " + stage);
    }
    throw error;
  } finally {
    if (!keepStage) rmSync(stage, { recursive: true, force: true });
  }
}

async function renderHandout(
  workspaceRoot: string, args: Record<string, unknown>, signal: AbortSignal | undefined, outDir: string, slug: string,
): Promise<MathHandoutCompileResult> {

  const title = String(args.title ?? "高中数学专题讲义").trim();
  const subtitle = typeof args.subtitle === "string" ? args.subtitle.trim() : undefined;
  const examInfo = Array.isArray(args.examInfo) ? args.examInfo.map((x) => String(x)) : undefined;
  const rawCards = Array.isArray(args.knowledgeCards)
    ? (args.knowledgeCards as Array<{ title?: string; content?: string }>)
    : [];
  const rawSections = Array.isArray(args.sections)
    ? (args.sections as MathHandoutSectionInput[])
    : [];

  if (rawSections.length === 0) {
    return { ok: false, output: "缺少 sections 题目分区数据。", error: "missing sections" };
  }

  // 1. 统一执行 Obsidian 2026-11-29 排版自检 + 学生版零泄露校验
  const ruleCounts: Record<string, number> = {};
  const warnings = new Set<string>();
  const addCounts = (src: Record<string, number>) => {
    for (const [k, v] of Object.entries(src)) ruleCounts[k] = (ruleCounts[k] ?? 0) + v;
  };

  const knowledgeCards = rawCards.map((c) => {
    const norm = normalizeMathTypography(String(c.content ?? ""), "text");
    addCounts(norm.counts);
    norm.warnings.forEach((w) => warnings.add(w));
    return {
      title: String(c.title ?? "知识要点").trim(),
      content: norm.text,
    };
  });

  const sections: MathHandoutSectionInput[] = rawSections.map((sec) => {
    const secTitle = normalizeMathTypography(String(sec.title ?? "一、题目"), "text");
    addCounts(secTitle.counts);
    const questions: MathHandoutQuestionInput[] = (sec.questions ?? []).map((q) => {
      const stemNorm = normalizeMathTypography(String(q.stem ?? ""), "text");
      addCounts(stemNorm.counts);
      stemNorm.warnings.forEach((w) => warnings.add(w));

      const normOpts = (q.options ?? []).map((o) => {
        const res = normalizeMathTypography(String(o), "text");
        addCounts(res.counts);
        return res.text;
      });
      const ansNorm = normalizeMathTypography(String(q.answer ?? ""), "formula");
      addCounts(ansNorm.counts);
      const anaNorm = normalizeMathTypography(String(q.analysis ?? ""), "text");
      addCounts(anaNorm.counts);
      anaNorm.warnings.forEach((w) => warnings.add(w));

      return {
        type: q.type ?? "solution",
        score: typeof q.score === "number" ? q.score : undefined,
        stem: stemNorm.text,
        options: normOpts,
        answer: ansNorm.text,
        analysis: anaNorm.text,
        stepScores: Array.isArray(q.stepScores) ? q.stepScores.map(String) : undefined,
        figurePath: typeof q.figurePath === "string" && q.figurePath.trim() ? q.figurePath.trim() : undefined,
        teacherFigurePath:
          typeof q.teacherFigurePath === "string" && q.teacherFigurePath.trim()
            ? q.teacherFigurePath.trim()
            : undefined,
        answerLines: typeof q.answerLines === "number" ? q.answerLines : undefined,
      };
    });
    return { title: secTitle.text, questions };
  });

  for (const sec of sections) {
    for (const q of sec.questions) {
      const leak = auditStudentEditionLeak([q.stem, ...(q.options ?? [])].join("\n"));
      if (!leak.ok) return { ok: false, output: "学生题面混入答案或解析：" + leak.leaks.join("、") };
    }
  }

  // 2. 预处理 SVG/图片资源（转高分 PNG 保证 XeLaTeX 稳定内嵌）
  const figureMap = new Map<string, string>();
  let figQIdx = 0;
  for (const sec of sections) {
    for (const q of sec.questions) {
      figQIdx++;
      if (q.figurePath) {
        const abs = resolve(workspaceRoot, q.figurePath);
        const ready = await rasterizeSvgIfNeeded(abs, outDir, `${slug}-fig-${figQIdx}`);
        if (!ready) return { ok: false, output: "第 " + figQIdx + " 题配图不存在或无法转换。" };
        figureMap.set(`fig_${figQIdx}`, basename(ready));
      }
      if (q.teacherFigurePath) {
        const abs = resolve(workspaceRoot, q.teacherFigurePath);
        const ready = await rasterizeSvgIfNeeded(abs, outDir, `${slug}-tfig-${figQIdx}`);
        if (!ready) return { ok: false, output: "第 " + figQIdx + " 题解析配图不存在或无法转换。" };
        figureMap.set(`tfig_${figQIdx}`, basename(ready));
      }
    }
  }

  // No cross-references. Page markers are emitted by TeX at shipout.
  const studentBase = `${slug}-学生版`;
  const studentTexPath = join(outDir, `${studentBase}.tex`);
  const studentPdfPath = join(outDir, `${studentBase}.pdf`);
  const studentTex = [
    buildTexPreamble({ title, isTeacher: false }),
    buildHandoutTexBody({
      title,
      subtitle,
      examInfo,
      knowledgeCards,
      sections,
      isTeacher: false,
      figureMap,
    }),
  ].join("\n");
  writeFileSync(studentTexPath, studentTex, "utf8");

  {
    const texRes = await runXelatex(studentTexPath, outDir, 30000, signal);
    if (!texRes.ok) {
      return { ok: false, output: `学生版 XeLaTeX 编译失败：${texRes.error}`, error: texRes.error };
    }
  }
  const studentQMap = parsePageMapFile(join(outDir, `${studentBase}.pgmap`));

  // 4. 校验学生版 PDF 零泄露并渲染 150 DPI 预览
  const studentCheck = await inspectAndRenderPdf(studentPdfPath, new Map(), true);
  if (studentCheck.leaks.length > 0) {
    return {
      ok: false,
      output: `安全阻断：学生版 PDF 检测到答案泄露风险（${studentCheck.leaks.join("；")}），已中止交付。`,
      error: "student edition leak detected",
    };
  }

  // 5. 编译教师版 Pass 1 获取实际教师页码范围 -> 反填准确学生页码 -> Pass 2 最终定稿
  const teacherBase = `${slug}-教师版`;
  const teacherTexPath = join(outDir, `${teacherBase}.tex`);
  const teacherPdfPath = join(outDir, `${teacherBase}.pdf`);
  const bodyTeacher = buildHandoutTexBody({
    title,
    subtitle,
    examInfo,
    knowledgeCards,
    sections,
    isTeacher: true,
    figureMap,
  });

  const placeholderMacro = "\\newcommand{\\VatraStudentPage}[1]{1}";
  writeFileSync(
    teacherTexPath,
    [buildTexPreamble({ title, isTeacher: true }), placeholderMacro, bodyTeacher].join("\n"),
    "utf8",
  );
  const tPass1 = await runXelatex(teacherTexPath, outDir, 30000, signal);
  if (!tPass1.ok) {
    return { ok: false, output: `教师版首次编译失败：${tPass1.error}`, error: tPass1.error };
  }

  const teacherQMap = parsePageMapFile(join(outDir, `${teacherBase}.pgmap`));
  const tProbeCount = await inspectAndRenderPdf(teacherPdfPath, new Map(), false, false);
  if (!tProbeCount.pageCount || studentQMap.size !== figQIdx || teacherQMap.size !== figQIdx) {
    return { ok: false, output: "师生题号页码记录不完整，请检查题干和排版。" };
  }
  const { macroTex, perPageMapping } = buildTeacherStudentPageMacro(
    studentQMap,
    teacherQMap,
    tProbeCount.pageCount,
  );

  writeFileSync(
    teacherTexPath,
    [buildTexPreamble({ title, isTeacher: true }), macroTex, bodyTeacher].join("\n"),
    "utf8",
  );
  {
    const tPass = await runXelatex(teacherTexPath, outDir, 30000, signal);
    if (!tPass.ok) {
      return { ok: false, output: `教师版页码反填编译失败：${tPass.error}`, error: tPass.error };
    }
  }
  const teacherCheck = await inspectAndRenderPdf(teacherPdfPath, perPageMapping, false, true, figQIdx);

  if (teacherCheck.pageCount !== tProbeCount.pageCount || teacherCheck.leaks.length ||
      JSON.stringify([...teacherQMap]) !== JSON.stringify([...parsePageMapFile(join(outDir, teacherBase + ".pgmap"))])) {
    return { ok: false, output: "教师版分页或回读检查失败。" + teacherCheck.leaks.join("、") };
  }
  for (const base of [studentBase, teacherBase]) {
    const log = readFileSync(join(outDir, base + ".log"), "utf8");
    const findings = log.match(/^(?:Missing character:|Overfull \\[hv]box).*$/gmu);
    if (findings?.length) return { ok: false, output: base + " 发现缺字或超出版心：" + findings.slice(0, 5).join("\n") };
  }

  // 6. 同步生成学生/教师配对 DOCX
  const studentDocxPath = join(outDir, `${studentBase}.docx`);
  const teacherDocxPath = join(outDir, `${teacherBase}.docx`);
  const docxRes = await generateDualDocxFiles({
    studentDocxPath,
    teacherDocxPath,
    title,
    subtitle,
    knowledgeCards,
    sections,
  });
  if (!docxRes.ok) {
    warnings.add(`DOCX 伴生导出警告：${docxRes.error ?? "未知错误"}`);
  }

  const editions: DocBundleEdition[] = [
    {
      id: "student",
      label: "学生版",
      pdfPath: studentPdfPath,
      docxPath: existsSync(studentDocxPath) ? studentDocxPath : undefined,
      pageCount: studentCheck.pageCount,
      pagePreviews: studentCheck.previews,
    },
    {
      id: "teacher",
      label: "教师版",
      pdfPath: teacherPdfPath,
      docxPath: existsSync(teacherDocxPath) ? teacherDocxPath : undefined,
      pageCount: teacherCheck.pageCount,
      pagePreviews: teacherCheck.previews,
    },
  ];

  const docBundle: DocBundleMeta = {
    editions,
    studentLeakFree: studentCheck.leaks.length === 0,
    ruleCounts,
    warnings: [...warnings],
  };

  const footerSummary = [...perPageMapping.entries()]
    .map(([tp, sp]) => `教师第 ${tp} 页 → 学生第 ${sp.replace("--", "–")} 页`)
    .join("；");

  const summary = [
    `已编译师生双版讲义「${title}」（学生版 ${studentCheck.pageCount} 页，未检测到答案标记；教师版 ${teacherCheck.pageCount} 页已反填真实页码）：`,
    `- 学生版 PDF：[${basename(studentPdfPath)}](${studentPdfPath})`,
    `- 教师版 PDF：[${basename(teacherPdfPath)}](${teacherPdfPath})`,
    ...(existsSync(studentDocxPath) ? [`- 学生版 DOCX：[${basename(studentDocxPath)}](${studentDocxPath})`] : []),
    ...(existsSync(teacherDocxPath) ? [`- 教师版 DOCX：[${basename(teacherDocxPath)}](${teacherDocxPath})`] : []),
    ...[...warnings].map(w => "提示：" + w),
    "- DOCX 为文字副本，公式、图形和版式请以 PDF 为准。",
    `- 真实页码映射：${footerSummary}`,
  ].join("\n");

  return {
    ok: true,
    output: summary,
    docBundle,
    bundleTitle: `${title}（师生双版）`,
  };
}

export async function runDocxSurgicalEdit(params: {
  dataDir: string;
  workspaceRoot: string;
  filePath: string;
  outputPath?: string;
  replacements: Array<{ find: string; replace: string }>;
  signal?: AbortSignal;
}): Promise<{ ok: boolean; output: string; savedPath?: string; backupPath?: string; replacedCount?: number }> {
  const absIn = resolve(params.workspaceRoot, params.filePath);
  if (!existsSync(absIn)) {
    return { ok: false, output: `找不到目标 DOCX 文件：${absIn}` };
  }
  const absOut = params.outputPath ? resolve(params.workspaceRoot, params.outputPath) : absIn;
  mkdirSync(dirname(absOut), { recursive: true });
  const backupDir = join(params.dataDir, "backups");
  mkdirSync(backupDir, { recursive: true });
  const backupPath = join(backupDir, `${Date.now()}-${basename(absIn)}`);

  const py = await runPythonJson<{ ok: boolean; replacedCount: number; details: Array<Record<string, unknown>> }>(
    `
import sys, json, shutil, zipfile
import xml.etree.ElementTree as ET

W_NS = "http://schemas.openxmlformats.org/wordprocessingml/2006/main"
M_NS = "http://schemas.openxmlformats.org/officeDocument/2006/math"
XML_NS = "http://www.w3.org/XML/1998/namespace"
ET.register_namespace("w", W_NS)
ET.register_namespace("m", M_NS)

def wtag(n):
    return f"{{{W_NS}}}{n}"

def collect_text_nodes(node, out):
    tag = node.tag
    if tag == f"{{{M_NS}}}oMath" or tag == f"{{{M_NS}}}oMathPara":
        return
    if tag == wtag("t"):
        out.append(node)
        return
    for ch in node:
        collect_text_nodes(ch, out)

def apply_replacements_to_para(p_el, replacements):
    count = 0
    for item in replacements:
        find = str(item.get("find", ""))
        repl = str(item.get("replace", ""))
        if not find:
            continue
        while True:
            t_nodes = []
            collect_text_nodes(p_el, t_nodes)
            if not t_nodes:
                break
            texts = [t.text or "" for t in t_nodes]
            full = "".join(texts)
            idx = full.find(find)
            if idx < 0:
                break
            end = idx + len(find)
            pos = 0
            replaced_done = False
            for t in t_nodes:
                s = t.text or ""
                s_start = pos
                s_end = pos + len(s)
                pos = s_end
                if s_end <= idx or s_start >= end:
                    continue
                local_start = max(0, idx - s_start)
                local_end = min(len(s), end - s_start)
                if not replaced_done:
                    new_s = s[:local_start] + repl + s[local_end:]
                    t.set(f"{{{XML_NS}}}space", "preserve")
                    t.text = new_s
                    replaced_done = True
                else:
                    new_s = s[:local_start] + s[local_end:]
                    t.text = new_s
            count += 1
    return count

payload = json.load(sys.stdin)
shutil.copy2(payload["src"], payload["backup"])

tmp_out = payload["dst"] + ".tmp.docx"
total_replaced = 0
with zipfile.ZipFile(payload["src"], "r") as zin, zipfile.ZipFile(tmp_out, "w", zipfile.ZIP_DEFLATED) as zout:
    for info in zin.infolist():
        raw = zin.read(info.filename)
        if info.filename == "word/document.xml":
            root = ET.fromstring(raw)
            for p_el in root.iter(wtag("p")):
                total_replaced += apply_replacements_to_para(p_el, payload["replacements"])
            raw = ET.tostring(root, encoding="utf-8", xml_declaration=True)
        zout.writestr(info, raw)

shutil.move(tmp_out, payload["dst"])
print(json.dumps({"ok": True, "replacedCount": total_replaced, "details": []}))
    `,
    { src: absIn, dst: absOut, backup: backupPath, replacements: params.replacements },
    15000,
    params.signal,
  );

  if (!py.ok || !py.data) {
    return { ok: false, output: `DOCX 保留格式修改失败：${py.error ?? "未知错误"}` };
  }

  return {
    ok: true,
    savedPath: absOut,
    backupPath,
    replacedCount: py.data.replacedCount,
    output: `已完成 DOCX 原位保留格式修改：共替换 ${py.data.replacedCount} 处，原样式/公式/表格未破坏。\n- 输出文件：[${basename(absOut)}](${absOut})\n- 原稿备份：${backupPath}`,
  };
}

export async function executeMathDocManage(params: {
  dataDir: string;
  workspaceRoot: string;
  args: Record<string, unknown>;
  signal?: AbortSignal;
}): Promise<MathHandoutCompileResult> {
  const action = String(params.args.action ?? "lint_typography");
  if (action === "lint_typography") {
    const mode = (params.args.mode as TypographyMode) || "text";
    let input = typeof params.args.text === "string" ? params.args.text : "";
    let absPath: string | null = null;
    if (!input && typeof params.args.filePath === "string" && params.args.filePath.trim()) {
      absPath = resolve(params.workspaceRoot, params.args.filePath.trim());
      if (!existsSync(absPath)) {
        return { ok: false, output: `找不到文件：${absPath}`, error: "file not found" };
      }
      input = readFileSync(absPath, "utf8");
    }
    const norm = normalizeMathTypography(input, mode);
    const leak = auditStudentEditionLeak(norm.text);
    if (absPath && params.args.applyFix === true && norm.changed) {
      writeFileSync(absPath, norm.text, "utf8");
    }
    return {
      ok: true,
      output: JSON.stringify(
        {
          changed: norm.changed,
          counts: norm.counts,
          warnings: norm.warnings,
          studentLeakAudit: leak,
          ...(absPath && params.args.applyFix === true ? { savedPath: absPath } : {}),
          normalizedText: norm.text,
        },
        null,
        2,
      ),
    };
  }

  if (action === "docx_surgical_edit") {
    const fp = String(params.args.filePath ?? "").trim();
    const replacements = Array.isArray(params.args.replacements)
      ? (params.args.replacements as Array<{ find: string; replace: string }>)
      : [];
    if (!fp || replacements.length === 0) {
      return { ok: false, output: "docx_surgical_edit 需要提供 filePath 与 replacements。", error: "invalid args" };
    }
    const out = await runDocxSurgicalEdit({
      dataDir: params.dataDir,
      workspaceRoot: params.workspaceRoot,
      filePath: fp,
      outputPath: typeof params.args.outputPath === "string" ? params.args.outputPath : undefined,
      replacements,
      signal: params.signal,
    });
    return {
      ok: out.ok,
      output: out.output,
      ...(out.ok ? {} : { error: out.output }),
    };
  }

  if (action === "compile_dual_handout") {
    return compileDualHandout({
      workspaceRoot: params.workspaceRoot,
      args: params.args,
      signal: params.signal,
    });
  }

  return { ok: false, output: `不支持的 math_doc_manage action: ${action}`, error: "unknown action" };
}
