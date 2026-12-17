import { copyFileSync, existsSync, readFileSync } from "node:fs";
import { extname, join, resolve } from "node:path";
import type { MathHandoutSectionInput } from "./exam-validation";
import { runPythonJson } from "./python-runner";

export function escapeLatexProse(plain: string): string {
  return plain
    .replace(/\\/gu, "\\textbackslash{}")
    .replace(/([%$&#_{}])/gu, "\\$1")
    .replace(/~/gu, "\\textasciitilde{}")
    .replace(/\^/gu, "\\textasciicircum{}")
    .replace(/）\./gu, "）\\kern-0.32em.");
}

export function measureFillBlankMm(answer: string): number {
  let plain = answer.trim();
  const hasFrac = /\\(?:d?frac)\b/u.test(plain);
  const cjkCount = (plain.match(/[\u4e00-\u9fff]/gu) ?? []).length;
  plain = plain
    .replace(/\\(?:d?frac)\s*\{([^{}]*)\}\s*\{([^{}]*)\}/gu, (_m, a: string, b: string) =>
      a.length >= b.length ? a : b,
    )
    .replace(/\\[a-zA-Z]+/gu, "x")
    .replace(/[\${}\s^_]/gu, "");
  const asciiCount = Math.max(0, plain.length - cjkCount);
  const widthMm = Math.round(cjkCount * 4.4 + asciiCount * 2.5 + (hasFrac ? 6 : 11));
  return Math.max(13, Math.min(48, widthMm));
}

function normalizeMathFragmentHyphens(mathToken: string): string {
  return mathToken
    .replace(
      /\b([A-Z](?:_\{[^}]+\}|_[A-Za-z0-9])?(?:[A-Z](?:_\{[^}]+\}|_[A-Za-z0-9])?)*)-((?:[A-Z](?:_\{[^}]+\}|_[A-Za-z0-9])?){2,})/gu,
      "$1\\text{-}$2",
    )
    .replace(/\\boldsymbol\s*\{(\d+)\}/gu, "\\symbf{$1}");
}

/**
 * 将含 $...$ / $$...$$ / **粗体** / 填空横线 / 子问编号 的数学讲义文本转换为安全 XeLaTeX 代码。
 */
export function markdownMathToLatex(
  raw: string,
  answerForBlank = "",
  opts: { hangParagraphs?: boolean } = {},
): string {
  const blankMm = measureFillBlankMm(answerForBlank);
  raw = raw.replace(/[①-⑳]/gu, (c) => "（" + (c.charCodeAt(0) - 0x245f) + "）");
  const lines = raw.split(/\r?\n/u);
  if (opts.hangParagraphs && lines.length > 1) {
    return lines
      .map((line, idx) => {
        const trimmed = line.trim();
        if (!trimmed) return "";
        const texLine = convertInlineRichMath(trimmed, blankMm);
        const subM = /^(（\d{1,2}）|（[ivx]{1,4}）)\s*([\s\S]*)$/u.exec(trimmed);
        if (subM) {
          const restTex = convertInlineRichMath(subM[2]!, blankMm);
          return (idx > 0 ? "\\par\\vspace{1.5pt}" : "") + `\\VatraSubQ{${subM[1]}}{${restTex}}`;
        }
        return idx === 0 ? texLine : `\\par ${texLine}`;
      })
      .filter(Boolean)
      .join("\n");
  }
  return convertInlineRichMath(raw, blankMm);
}

function convertInlineRichMath(raw: string, blankMm: number): string {
  const parts: string[] = [];
  const tokenRe =
    /(\$\$[\s\S]*?\$\$|\\\[[\s\S]*?\\\]|\\\([\s\S]*?\\\)|(?<!\\)\$(?!\$)(?:\\.|[^$\\\n])+?(?<!\\)\$)/gu;
  let cursor = 0;
  let match: RegExpExecArray | null;
  while ((match = tokenRe.exec(raw)) !== null) {
    if (match.index > cursor) {
      parts.push(renderProseChunkToLatex(raw.slice(cursor, match.index), blankMm));
    }
    const mathTok = match[0]!;
    if (mathTok.startsWith("$$")) {
      const inner = normalizeMathFragmentHyphens(mathTok.slice(2, -2).trim());
      parts.push(`\n\\[\n${inner}\n\\]\n`);
    } else {
      parts.push(normalizeMathFragmentHyphens(mathTok));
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
    let prefix = "";
    if (m.index > cursor) {
      prefix = text.slice(cursor, m.index);
      const trimmed = prefix.trimEnd();
      if (/[\u4e00-\u9fff）]$/u.test(trimmed)) {
        out.push(escapeLatexProse(trimmed));
        out.push("\\hspace{0.3em}");
      } else {
        out.push(escapeLatexProse(prefix));
      }
    }
    out.push("\\underline{\\hspace{" + blankMm + "mm}}");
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
    out.push("\\hfill（\\hspace{1.8em}）\\kern-0.35em");
  }
  return out.join("");
}

export function buildTexPreamble(opts: {
  title: string;
  headerTitle?: string;
  isTeacher: boolean;
}): string {
  const roleLabel = opts.isTeacher ? "教师版" : "学生版";
  const baseHeader = (opts.headerTitle || opts.title).trim().replace(/（(?:教师版|学生版)）$/u, "");
  const runningTitle = escapeLatexProse(baseHeader);
  return [
    "\\documentclass[12pt,a4paper,UTF8,heading=false,scheme=plain]{ctexart}",
    "\\usepackage[a4paper,left=20mm,right=20mm,top=20mm,bottom=21mm,footskip=10mm]{geometry}",
    "\\usepackage{amsmath,amssymb,xcolor,graphicx,fancyhdr,array,calc}",
    "\\IfFileExists{unicode-math.sty}{\\usepackage{unicode-math}\\IfFontExistsTF{texgyretermes-math.otf}{\\setmathfont{texgyretermes-math.otf}}{}}{\\IfFileExists{bm.sty}{\\usepackage{bm}}{}}",
    "\\AtBeginDocument{\\ifdefined\\symbfit\\renewcommand{\\boldsymbol}[1]{\\symbfit{#1}}\\fi}",
    "\\IfFontExistsTF{Times New Roman}{\\setmainfont{Times New Roman}}{}",
    "\\IfFontExistsTF{SourceHanSerifSC-Regular.otf}{\\setCJKmainfont{SourceHanSerifSC-Regular.otf}[BoldFont=SourceHanSerifSC-Bold.otf]}{\\IfFontExistsTF{Source Han Serif SC}{\\setCJKmainfont{Source Han Serif SC}}{\\IfFontExistsTF{FandolSong-Regular.otf}{\\setCJKmainfont{FandolSong-Regular.otf}[BoldFont=FandolSong-Bold.otf]}{}}}",
    "\\definecolor{teacherred}{HTML}{B91C1C}",
    "\\definecolor{cardborder}{HTML}{CBD5E1}",
    "\\setlength{\\headheight}{15pt}",
    "\\setlength{\\parindent}{0pt}",
    "\\setlength{\\parskip}{4pt}",
    "\\linespread{1.34}\\selectfont",
    "\\lineskiplimit=4.5pt",
    "\\lineskip=5.5pt",
    "\\newlength{\\vatraprefixw}",
    "\\newcommand{\\VatraQLine}[2]{\\settowidth{\\vatraprefixw}{#1}\\noindent\\hangindent=\\vatraprefixw\\hangafter=1 #1#2\\par}",
    "\\newcommand{\\VatraSubQ}[2]{\\settowidth{\\vatraprefixw}{#1}\\noindent\\hangindent=\\vatraprefixw\\hangafter=1 #1#2\\par}",
    "\\newsavebox{\\vchA}\\newsavebox{\\vchB}\\newsavebox{\\vchC}\\newsavebox{\\vchD}",
    "\\newdimen\\vchmaxw\\newdimen\\vchht\\newdimen\\vchdp\\newdimen\\vchhtB\\newdimen\\vchdpB",
    "\\newcommand{\\VatraSyncHeight}[2]{\\vchht=\\ht#1\\ifdim\\ht#2>\\vchht\\vchht=\\ht#2\\fi\\vchdp=\\dp#1\\ifdim\\dp#2>\\vchdp\\vchdp=\\dp#2\\fi}",
    "\\newcommand{\\VatraChoiceOne}[2]{\\par\\noindent\\hangindent=1.55em\\hangafter=1\\makebox[1.55em][l]{#1.}#2\\strut\\par}",
    "\\newcommand{\\VatraChoicesFour}[4]{%",
    "  \\sbox\\vchA{A.\\ #1}\\sbox\\vchB{B.\\ #2}\\sbox\\vchC{C.\\ #3}\\sbox\\vchD{D.\\ #4}%",
    "  \\vchmaxw=\\wd\\vchA\\ifdim\\wd\\vchB>\\vchmaxw\\vchmaxw=\\wd\\vchB\\fi\\ifdim\\wd\\vchC>\\vchmaxw\\vchmaxw=\\wd\\vchC\\fi\\ifdim\\wd\\vchD>\\vchmaxw\\vchmaxw=\\wd\\vchD\\fi%",
    "  \\vchht=\\ht\\vchA\\ifdim\\ht\\vchB>\\vchht\\vchht=\\ht\\vchB\\fi\\ifdim\\ht\\vchC>\\vchht\\vchht=\\ht\\vchC\\fi\\ifdim\\ht\\vchD>\\vchht\\vchht=\\ht\\vchD\\fi%",
    "  \\vchdp=\\dp\\vchA\\ifdim\\dp\\vchB>\\vchdp\\vchdp=\\dp\\vchB\\fi\\ifdim\\dp\\vchC>\\vchdp\\vchdp=\\dp\\vchC\\fi\\ifdim\\dp\\vchD>\\vchdp\\vchdp=\\dp\\vchD\\fi%",
    "  \\par\\vspace{3pt}%",
    "  \\ifdim\\vchmaxw<\\dimexpr(\\linewidth-6\\tabcolsep)/4-4pt\\relax",
    "    \\noindent\\begin{tabular}{@{}*{4}{p{\\dimexpr(\\linewidth-6\\tabcolsep)/4-0.2pt\\relax}}@{}}%",
    "    \\rule{0pt}{\\dimexpr\\vchht+3pt\\relax}\\rule[-\\dimexpr\\vchdp+2.5pt\\relax]{0pt}{0pt}A.\\ #1 & B.\\ #2 & C.\\ #3 & D.\\ #4%",
    "    \\end{tabular}%",
    "  \\else\\ifdim\\vchmaxw<\\dimexpr(\\linewidth-2\\tabcolsep)/2-4pt\\relax",
    "    \\VatraSyncHeight{\\vchA}{\\vchB}%",
    "    \\vchhtB=\\ht\\vchC\\ifdim\\ht\\vchD>\\vchhtB\\vchhtB=\\ht\\vchD\\fi%",
    "    \\vchdpB=\\dp\\vchC\\ifdim\\dp\\vchD>\\vchdpB\\vchdpB=\\dp\\vchD\\fi%",
    "    \\noindent\\begin{tabular}{@{}*{2}{p{\\dimexpr(\\linewidth-2\\tabcolsep)/2-0.2pt\\relax}}@{}}%",
    "    \\rule{0pt}{\\dimexpr\\vchht+3pt\\relax}\\rule[-\\dimexpr\\vchdp+3.5pt\\relax]{0pt}{0pt}A.\\ #1 & B.\\ #2 \\\\%",
    "    \\rule{0pt}{\\dimexpr\\vchhtB+3pt\\relax}\\rule[-\\dimexpr\\vchdpB+2.5pt\\relax]{0pt}{0pt}C.\\ #3 & D.\\ #4%",
    "    \\end{tabular}%",
    "  \\else",
    "    \\VatraChoiceOne{A}{#1}\\VatraChoiceOne{B}{#2}\\VatraChoiceOne{C}{#3}\\VatraChoiceOne{D}{#4}%",
    "  \\fi\\fi%",
    "}",
    "\\newcommand{\\VatraChoicesThree}[3]{%",
    "  \\sbox\\vchA{A.\\ #1}\\sbox\\vchB{B.\\ #2}\\sbox\\vchC{C.\\ #3}%",
    "  \\vchmaxw=\\wd\\vchA\\ifdim\\wd\\vchB>\\vchmaxw\\vchmaxw=\\wd\\vchB\\fi\\ifdim\\wd\\vchC>\\vchmaxw\\vchmaxw=\\wd\\vchC\\fi%",
    "  \\vchht=\\ht\\vchA\\ifdim\\ht\\vchB>\\vchht\\vchht=\\ht\\vchB\\fi\\ifdim\\ht\\vchC>\\vchht\\vchht=\\ht\\vchC\\fi%",
    "  \\vchdp=\\dp\\vchA\\ifdim\\dp\\vchB>\\vchdp\\vchdp=\\dp\\vchB\\fi\\ifdim\\dp\\vchC>\\vchdp\\vchdp=\\dp\\vchC\\fi%",
    "  \\par\\vspace{3pt}%",
    "  \\ifdim\\vchmaxw<\\dimexpr(\\linewidth-4\\tabcolsep)/3-4pt\\relax",
    "    \\noindent\\begin{tabular}{@{}*{3}{p{\\dimexpr(\\linewidth-4\\tabcolsep)/3-0.2pt\\relax}}@{}}%",
    "    \\rule{0pt}{\\dimexpr\\vchht+3pt\\relax}\\rule[-\\dimexpr\\vchdp+2.5pt\\relax]{0pt}{0pt}A.\\ #1 & B.\\ #2 & C.\\ #3%",
    "    \\end{tabular}%",
    "  \\else",
    "    \\VatraChoiceOne{A}{#1}\\VatraChoiceOne{B}{#2}\\VatraChoiceOne{C}{#3}%",
    "  \\fi%",
    "}",
    "\\newwrite\\vatrapgfile",
    "\\immediate\\openout\\vatrapgfile=\\jobname.pgmap",
    opts.isTeacher
      ? `\\fancypagestyle{plain}{\\fancyhf{}\\renewcommand{\\headrulewidth}{0pt}\\fancyfoot[C]{\\small 第 \\thepage 页\\quad（对应学生版第 \\VatraStudentPage{\\value{page}} 页）}}\n\\pagestyle{fancy}\n\\fancyhf{}\n\\renewcommand{\\headrulewidth}{0pt}\n\\fancyhead[C]{\\small\\color{gray} ${runningTitle}（${roleLabel}）}\n\\fancyfoot[C]{\\small 第 \\thepage 页\\quad（对应学生版第 \\VatraStudentPage{\\value{page}} 页）}`
      : `\\fancypagestyle{plain}{\\fancyhf{}\\renewcommand{\\headrulewidth}{0pt}\\fancyfoot[C]{\\small 第 \\thepage 页}}\n\\pagestyle{fancy}\n\\fancyhf{}\n\\renewcommand{\\headrulewidth}{0pt}\n\\fancyhead[C]{\\small\\color{gray} ${runningTitle}（${roleLabel}）}\n\\fancyfoot[C]{\\small 第 \\thepage 页}`,
  ].join("\n");
}

function buildOptionsTex(options: string[] | undefined): string {
  if (!options || options.length === 0) return "";
  const labels = ["A", "B", "C", "D", "E", "F"];
  const cleanBodies = options.map((opt) => {
    const clean = opt.replace(/^[A-F]\s*[.．、]\s*/u, "").trim();
    return markdownMathToLatex(clean);
  });
  if (cleanBodies.length === 4) {
    return `\n\\VatraChoicesFour{${cleanBodies[0]}}{${cleanBodies[1]}}{${cleanBodies[2]}}{${cleanBodies[3]}}`;
  }
  if (cleanBodies.length === 3) {
    return `\n\\VatraChoicesThree{${cleanBodies[0]}}{${cleanBodies[1]}}{${cleanBodies[2]}}`;
  }
  const labeled = cleanBodies.map((body, idx) => `\\VatraChoiceOne{${labels[idx] ?? String(idx + 1)}}{${body}}`);
  return `\n\\par\\vspace{3pt}\n${labeled.join("\n")}`;
}

export async function prepareFigureForTex(srcPath: string, outDir: string, tag: string): Promise<string | null> {
  if (!existsSync(srcPath)) return null;
  const lower = srcPath.toLowerCase();
  if (lower.endsWith(".svg")) {
    const siblingPdf = srcPath.replace(/\.svg$/iu, ".pdf");
    const pdfOut = join(outDir, `${tag}.pdf`);
    if (existsSync(siblingPdf)) {
      copyFileSync(siblingPdf, pdfOut);
      return pdfOut;
    }
    const svgText = readFileSync(srcPath, "utf8");
    const res = await runPythonJson<{ ok: boolean; path?: string }>(
      `
import sys, json, re, math
import pymupdf

def expand_dashes(svg_text):
    def parse_dash(tag):
        m = re.search(r'stroke-dasharray="([^"]+)"', tag)
        if not m: return None
        parts = [float(x) for x in re.split(r'[,\\s]+', m.group(1).strip()) if x]
        return (max(parts[0], 0.5), max(parts[1] if len(parts)>1 else parts[0], 0.5))
    def get_attr(tag, name, default=""):
        m = re.search(rf'{name}="([^"]*)"', tag)
        return m.group(1) if m else default
    def dash_poly(pts, on_l, off_l, stroke, sw):
        segs = []
        for i in range(len(pts)-1):
            x1,y1 = pts[i]; x2,y2 = pts[i+1]
            dx,dy = x2-x1, y2-y1; tot = math.hypot(dx,dy)
            if tot < 1e-6: continue
            ux,uy = dx/tot, dy/tot; pos = 0.0
            while pos < tot:
                end = min(tot, pos+on_l)
                if end > pos + 0.2:
                    segs.append(f"M {x1+ux*pos:.2f},{y1+uy*pos:.2f} L {x1+ux*end:.2f},{y1+uy*end:.2f}")
                pos += on_l + off_l
        if not segs:
            return ""
        joined = " ".join(segs)
        return f'<path d="{joined}" fill="none" stroke="{stroke}" stroke-width="{sw}" stroke-linecap="butt"/>'
    def dash_circle(tag):
        dash = parse_dash(tag)
        if not dash:
            return tag
        cx = float(get_attr(tag, "cx", "0"))
        cy = float(get_attr(tag, "cy", "0"))
        r = float(get_attr(tag, "r", "0"))
        stroke = get_attr(tag, "stroke", "#0F172A")
        sw = get_attr(tag, "stroke-width", "1.35")
        if r <= 0:
            return ""
        pts = [(cx + r * math.cos(2 * math.pi * k / 72), cy + r * math.sin(2 * math.pi * k / 72)) for k in range(73)]
        return dash_poly(pts, dash[0], dash[1], stroke, sw)
    out = re.sub(r'<line\b[^>]*stroke-dasharray="[^"]+"[^>]*/>', lambda m: dash_poly([(float(get_attr(m.group(0),"x1","0")), float(get_attr(m.group(0),"y1","0"))), (float(get_attr(m.group(0),"x2","0")), float(get_attr(m.group(0),"y2","0")))], *parse_dash(m.group(0)), get_attr(m.group(0),"stroke","#0F172A"), get_attr(m.group(0),"stroke-width","1.35")), svg_text)
    out = re.sub(r'<path\b[^>]*stroke-dasharray="[^"]+"[^>]*/>', lambda m: (lambda coords: dash_poly([(float(coords[i]), float(coords[i+1])) for i in range(0, len(coords)-1, 2)], *parse_dash(m.group(0)), get_attr(m.group(0),"stroke","#0F172A"), get_attr(m.group(0),"stroke-width","1.35")))(re.findall(r'[-+]?(?:\d*\.\d+|\d+)', get_attr(m.group(0),"d",""))), out)
    out = re.sub(r'<circle\b[^>]*stroke-dasharray="[^"]+"[^>]*/>', lambda m: dash_circle(m.group(0)), out)
    return out

payload = json.load(sys.stdin)
doc = pymupdf.open("svg", expand_dashes(payload["svgText"]).encode("utf-8"))
pdf_bytes = doc.convert_to_pdf()
doc.close()
with open(payload["pdf"], "wb") as f:
    f.write(pdf_bytes)
print(json.dumps({"ok": True, "path": payload["pdf"]}))
      `,
      { svgText, pdf: pdfOut },
    );
    if (res.ok && existsSync(pdfOut)) return pdfOut;
    return null;
  }
  const safeExt = (extname(srcPath).toLowerCase() || ".png").replace(/[^.\da-z]/gu, "") || ".png";
  const staged = join(outDir, `${tag}${safeExt}`);
  if (resolve(srcPath) !== resolve(staged)) {
    copyFileSync(srcPath, staged);
  }
  return staged;
}

export function buildHandoutTexBody(opts: {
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
  lines.push("\\thispagestyle{plain}");

  if (opts.examInfo && opts.examInfo.length > 0) {
    lines.push("\\begin{center}");
    opts.examInfo.slice(0, 3).forEach((row, idx) => {
      const text =
        idx === 0 && !row.includes("教师版") && !row.includes("学生版")
          ? `${row}（${opts.isTeacher ? "教师版" : "学生版"}）`
          : row;
      lines.push(idx === 0 ? `{\\Large\\bfseries ${escapeLatexProse(text)}}\\\\[3pt]` : `{\\normalsize ${escapeLatexProse(text)}}\\\\[2pt]`);
    });
    lines.push("\\end{center}\\vspace{4pt}");
  } else {
    lines.push(`\\begin{center}{\\Large\\bfseries ${escapeLatexProse(opts.title)}（${opts.isTeacher ? "教师版" : "学生版"}）}`);
    if (opts.subtitle) {
      lines.push(`\\\\[4pt]{\\small\\color{gray} ${escapeLatexProse(opts.subtitle)}}`);
    }
    lines.push("\\end{center}\\vspace{4pt}");
  }

  if (opts.isTeacher) {
    const quickItems: string[] = [];
    let qCounter = 0;
    for (const sec of opts.sections) {
      for (const q of sec.questions) {
        qCounter++;
        if (q.type === "single_choice" || q.type === "multi_choice" || q.type === "fill") {
          quickItems.push(`${qCounter}.\\ ${markdownMathToLatex(q.answer)}`);
        }
      }
    }
    if (quickItems.length > 0) {
      const cols = Math.min(5, quickItems.length);
      const rows: string[] = [];
      for (let i = 0; i < quickItems.length; i += cols) {
        const chunk = quickItems.slice(i, i + cols);
        while (chunk.length < cols) chunk.push("");
        rows.push(chunk.join(" & "));
      }
      lines.push(
        `{\\setlength{\\fboxsep}{6pt}\\renewcommand{\\arraystretch}{1.15}\\noindent\\fcolorbox{cardborder}{white}{\\parbox{\\dimexpr\\textwidth-2\\fboxsep-2\\fboxrule\\relax}{\\small\\textcolor{teacherred}{\\textbf{【客观题答案速查】}}\\\\[3pt]\\begin{tabular}{@{}*{${cols}}{p{\\dimexpr(\\linewidth-${(cols - 1) * 2}\\tabcolsep)/${cols}-0.2pt\\relax}}@{}}${rows.join(" \\\\\n")}\\end{tabular}}}}\\par\\vspace{6pt}`,
      );
    }
  }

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
      const stemTex = markdownMathToLatex(q.stem, q.answer, { hangParagraphs: true });
      const optsTex = buildOptionsTex(q.options);
      const figKey = q.figurePath ? opts.figureMap.get(`fig_${qIndex}`) : undefined;

      lines.push("\\par\\penalty0\\noindent\\begin{minipage}{\\linewidth}");
      if (firstInSection) {
        lines.push("\\textbf{" + escapeLatexProse(sec.title) + "}\\par\\vspace{4pt}");
        firstInSection = false;
      }
      lines.push(`\\write\\vatrapgfile{Q:${qIndex}:\\thepage}`);

      if (figKey && (q.type === "solution" || q.type === "fill") && !optsTex && q.stem.length <= 260) {
        lines.push(
          `\\noindent\\begin{minipage}[t]{0.61\\linewidth}\n\\VatraQLine{${qHead}}{${stemTex}}\n\\end{minipage}\\hfill\\begin{minipage}[t]{0.35\\linewidth}\\vspace{0pt}\\centering\\includegraphics[width=\\linewidth,keepaspectratio]{${figKey}}\\end{minipage}`,
        );
      } else {
        lines.push(`\\VatraQLine{${qHead}}{${stemTex}}${optsTex}`);
        if (figKey) {
          lines.push(
            `\n\\begin{center}\\includegraphics[width=0.38\\textwidth,keepaspectratio]{${figKey}}\\end{center}`,
          );
        }
      }
      if (!opts.isTeacher && q.type === "solution") {
        const defaultLines = (q.score ?? 13) >= 16 ? 10 : 8;
        const reserveLines = Math.max(4, Math.min(13, q.answerLines ?? defaultLines));
        lines.push(`\\par\\vspace*{${reserveLines * 17}pt}\\mbox{}`);
      }
      lines.push("\\end{minipage}\\par\\nopagebreak[4]");

      if (opts.isTeacher) {
        lines.push(`\\par\\nopagebreak\\vspace{3pt}`);
        lines.push(
          `\\noindent{\\color{teacherred}\\textbf{【答案】}\\hspace{0.3em}${markdownMathToLatex(q.answer)}}`,
        );
        lines.push(`\\par\\nopagebreak\\vspace{2pt}`);
        const stepSuffix =
          q.stepScores && q.stepScores.length > 0
            ? q.stepScores.map((s) => `\\hfill\\dotfill\\hspace{0.5em}${escapeLatexProse(s)}`).join("\\\\\n")
            : "";
        lines.push(
          `\\noindent{\\color{teacherred}\\textbf{【解析】}\\hspace{0.3em}${markdownMathToLatex(q.analysis, "", { hangParagraphs: true })}${stepSuffix}}`,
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
