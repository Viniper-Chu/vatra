import { escapeTexSpecialChars, sanitizeModelTexMath } from "./tex-escape";

/**
 * 办公文档 PDF 排版的 Markdown 转换（纯函数）：转 HTML（中文矢量排版路径）与转简易 LaTeX（XeLaTeX 公式精排路径）。
 */
function escapeHtml(raw: string): string {
  return raw
    .replace(/&/gu, "&amp;")
    .replace(/</gu, "&lt;")
    .replace(/>/gu, "&gt;")
    .replace(/"/gu, "&quot;");
}

function renderInlineMarkdownHtml(raw: string): string {
  let out = escapeHtml(raw);
  out = out.replace(/`([^`\n]+)`/gu, "<code>$1</code>");
  out = out.replace(/\*\*([^*\n]+)\*\*/gu, "<strong>$1</strong>");
  out = out.replace(/\*([^*\n]+)\*/gu, "<em>$1</em>");
  out = out.replace(/\[([^\]]+)\]\(([^)]+)\)/gu, "$1 ($2)");
  return out;
}

export function markdownToPdfHtml(
  markdown: string,
  title: string,
  subtitle: string,
  author: string,
): string {
  const lines = markdown.replace(/\r\n/gu, "\n").split("\n");
  const chunks: string[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i]!;
    const trimmed = line.trim();
    if (!trimmed) {
      i += 1;
      continue;
    }

    if (trimmed.startsWith("```")) {
      const codeLines: string[] = [];
      i += 1;
      while (i < lines.length && !lines[i]!.trim().startsWith("```")) {
        codeLines.push(escapeHtml(lines[i]!));
        i += 1;
      }
      if (i < lines.length) i += 1;
      chunks.push(`<pre><code>${codeLines.join("\n")}</code></pre>`);
      continue;
    }

    const headingMatch = /^(#{1,4})\s+(.+)$/u.exec(trimmed);
    if (headingMatch) {
      const level = Math.min(4, headingMatch[1]!.length);
      chunks.push(`<h${level}>${renderInlineMarkdownHtml(headingMatch[2]!)}</h${level}>`);
      i += 1;
      continue;
    }

    if (/^([-*_]){3,}$/u.test(trimmed)) {
      chunks.push("<hr/>");
      i += 1;
      continue;
    }

    if (
      trimmed.startsWith("|") &&
      i + 1 < lines.length &&
      /^\s*\|?[\s:-]+\|/u.test(lines[i + 1]!)
    ) {
      const parseCells = (rowStr: string) =>
        rowStr
          .trim()
          .replace(/^\|/u, "")
          .replace(/\|$/u, "")
          .split("|")
          .map((c) => renderInlineMarkdownHtml(c.trim()));
      const headers = parseCells(trimmed);
      i += 2;
      const bodyRows: string[][] = [];
      while (i < lines.length && lines[i]!.trim().startsWith("|")) {
        bodyRows.push(parseCells(lines[i]!));
        i += 1;
      }
      chunks.push(
        `<table><thead><tr>${headers.map((h) => `<th>${h}</th>`).join("")}</tr></thead><tbody>${bodyRows
          .map((r) => `<tr>${r.map((c) => `<td>${c}</td>`).join("")}</tr>`)
          .join("")}</tbody></table>`,
      );
      continue;
    }

    if (/^[-*+]\s+/u.test(trimmed)) {
      const items: string[] = [];
      while (i < lines.length && /^\s*[-*+]\s+/u.test(lines[i]!)) {
        items.push(`<li>${renderInlineMarkdownHtml(lines[i]!.replace(/^\s*[-*+]\s+/u, ""))}</li>`);
        i += 1;
      }
      chunks.push(`<ul>${items.join("")}</ul>`);
      continue;
    }

    if (/^\d+[.)]\s+/u.test(trimmed)) {
      const items: string[] = [];
      while (i < lines.length && /^\s*\d+[.)]\s+/u.test(lines[i]!)) {
        items.push(`<li>${renderInlineMarkdownHtml(lines[i]!.replace(/^\s*\d+[.)]\s+/u, ""))}</li>`);
        i += 1;
      }
      chunks.push(`<ol>${items.join("")}</ol>`);
      continue;
    }

    if (trimmed.startsWith(">")) {
      const quotes: string[] = [];
      while (i < lines.length && lines[i]!.trim().startsWith(">")) {
        quotes.push(renderInlineMarkdownHtml(lines[i]!.trim().replace(/^>\s?/u, "")));
        i += 1;
      }
      chunks.push(`<blockquote>${quotes.join("<br/>")}</blockquote>`);
      continue;
    }

    const paraLines: string[] = [];
    while (
      i < lines.length &&
      lines[i]!.trim() !== "" &&
      !/^(?:#{1,4}\s+|```|[-*+]\s+|\d+[.)]\s+|>\s?|([-*_]){3,}$)/u.test(lines[i]!.trim()) &&
      !lines[i]!.trim().startsWith("|")
    ) {
      paraLines.push(renderInlineMarkdownHtml(lines[i]!.trim()));
      i += 1;
    }
    if (paraLines.length > 0) {
      chunks.push(`<p>${paraLines.join(" ")}</p>`);
    } else {
      i += 1;
    }
  }

  const metaBits = [subtitle ? escapeHtml(subtitle) : "", author ? escapeHtml(author) : ""].filter(Boolean);
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<style>
  body {
    font-family: "PingFang SC", "Hiragino Sans GB", "Songti SC", "Helvetica Neue", sans-serif;
    font-size: 10.5pt;
    line-height: 1.65;
    color: #0f172a;
  }
  .doc-title {
    font-size: 18pt;
    font-weight: bold;
    color: #162b4d;
    margin: 0 0 4pt 0;
  }
  .doc-meta {
    font-size: 9.5pt;
    color: #526075;
    margin: 0 0 12pt 0;
    padding-bottom: 8pt;
    border-bottom: 1pt solid #cbd5e1;
  }
  h1 { font-size: 15pt; color: #162b4d; margin: 14pt 0 6pt 0; }
  h2 { font-size: 12.5pt; color: #254b85; margin: 12pt 0 5pt 0; }
  h3, h4 { font-size: 11pt; color: #1e293b; margin: 10pt 0 4pt 0; }
  p { margin: 0 0 7pt 0; }
  ul, ol { margin: 0 0 8pt 16pt; padding: 0; }
  li { margin: 2pt 0; }
  blockquote {
    margin: 6pt 0 8pt 0;
    padding: 5pt 9pt;
    border-left: 2.5pt solid #254b85;
    background-color: #f8fafc;
    color: #334155;
  }
  pre {
    background-color: #f1f5f9;
    padding: 7pt 9pt;
    margin: 6pt 0 9pt 0;
    font-family: "Menlo", "Courier New", monospace;
    font-size: 8.8pt;
    line-height: 1.45;
  }
  code {
    font-family: "Menlo", "Courier New", monospace;
    font-size: 9pt;
    background-color: #f1f5f9;
    padding: 1pt 3pt;
  }
  table {
    width: 100%;
    border-collapse: collapse;
    margin: 7pt 0 10pt 0;
    font-size: 9.5pt;
  }
  th, td {
    border: 0.6pt solid #cbd5e1;
    padding: 4.5pt 7pt;
    text-align: left;
  }
  th {
    background-color: #f1f5f9;
    font-weight: bold;
    color: #0f172a;
  }
  hr { border: none; border-top: 0.75pt solid #cbd5e1; margin: 10pt 0; }
</style>
</head>
<body>
  <div class="doc-title">${escapeHtml(title)}</div>
  ${metaBits.length > 0 ? `<div class="doc-meta">${metaBits.join(" | ")}</div>` : ""}
  ${chunks.join("\n")}
</body>
</html>`;
}

/** 检测 Markdown 正文是否含真实数学公式（剥离代码块与行内代码，忽略纯货币金额对）。 */
export function markdownHasFormula(raw: string): boolean {
  const stripped = raw
    .replace(/```[\s\S]*?```/gu, " ")
    .replace(/`[^`\n]+`/gu, " ");
  if (/\$\$[\s\S]+?\$\$|\\\[[\s\S]+?\\\]|\\\([\s\S]+?\\\)|\\(?:frac|dfrac|int|sum|sqrt|begin\{)/u.test(stripped)) {
    return true;
  }
  const dollarPairs = stripped.matchAll(/\$([^$\n]+?)\$/gu);
  for (const m of dollarPairs) {
    const inner = (m[1] ?? "").trim();
    if (!inner) continue;
    // 纯数字金额跨句误配（例如 "$100 降到 $80"、"$50 and $5"）
    if (/^\d+(?:[.,]\d+)?\s*(?:[\u4e00-\u9fff]|and\b|or\b|to\b|for\b|per\b|$)/iu.test(inner)) continue;
    // 无数学特征字符的纯中文长句忽略
    if (/[\u4e00-\u9fff]/u.test(inner) && !/[\\=+\-*/^_<>()[\]{}]/u.test(inner)) continue;
    return true;
  }
  return false;
}

const MATH_DELIMITER_SPLIT_RE = /(\$\$[\s\S]+?\$\$|\\\[[\s\S]+?\\\]|\\\([\s\S]+?\\\)|\$[^$\n]+?\$)/gu;

function normalizeMathDelimiter(part: string): string {
  if (part.startsWith("\\[") && part.endsWith("\\]")) {
    return sanitizeModelTexMath(`$$${part.slice(2, -2)}$$`);
  }
  if (part.startsWith("\\(") && part.endsWith("\\)")) {
    return sanitizeModelTexMath(`$${part.slice(2, -2)}$`);
  }
  return sanitizeModelTexMath(part);
}

function isMathSegment(part: string): boolean {
  return (
    (part.startsWith("$$") && part.endsWith("$$")) ||
    (part.startsWith("\\[") && part.endsWith("\\]")) ||
    (part.startsWith("\\(") && part.endsWith("\\)")) ||
    (part.startsWith("$") && part.endsWith("$"))
  );
}

function escapeTexText(raw: string): string {
  const parts = raw.split(MATH_DELIMITER_SPLIT_RE);
  return parts
    .map((part) => (isMathSegment(part) ? normalizeMathDelimiter(part) : escapeTexSpecialChars(part)))
    .join("");
}

function formatTexInline(raw: string): string {
  const parts = raw.split(/(\$\$[\s\S]+?\$\$|\\\[[\s\S]+?\\\]|\\\([\s\S]+?\\\)|\$[^$\n]+?\$|`[^`\n]+`|\*\*[^*\n]+\*\*|\*[^*\n]+\*)/gu);
  return parts
    .map((part) => {
      if (isMathSegment(part)) {
        return normalizeMathDelimiter(part);
      }
      if (part.startsWith("`") && part.endsWith("`") && part.length >= 2) {
        const codeInner = part.slice(1, -1);
        return `\\texttt{${escapeTexText(codeInner)}}`;
      }
      if (part.startsWith("**") && part.endsWith("**") && part.length > 4) {
        return `\\textbf{${formatTexInline(part.slice(2, -2))}}`;
      }
      if (part.startsWith("*") && part.endsWith("*") && part.length > 2) {
        return `\\textit{${formatTexInline(part.slice(1, -1))}}`;
      }
      return escapeTexText(part);
    })
    .join("");
}

export function markdownToSimpleTex(markdown: string, title: string, subtitle: string, author: string): string {
  const lines = markdown.replace(/\r\n/gu, "\n").split("\n");
  const out: string[] = [];
  let i = 0;

  while (i < lines.length) {
    const trimmed = lines[i]!.trim();
    if (!trimmed) {
      out.push("");
      i += 1;
      continue;
    }
    // 多行独立公式（$$ 或 \[...\]）作为一个片段交给同一白名单，避免逐行转义为源码。
    if (trimmed === "$$") {
      let end = i + 1;
      while (end < lines.length && lines[end]!.trim() !== "$$" && !lines[end]!.trim().startsWith("```")) end++;
      if (end > i + 1 && lines[end]?.trim() === "$$") {
        out.push(sanitizeModelTexMath(lines.slice(i, end + 1).join("\n")));
        i = end + 1;
        continue;
      }
    }
    if (trimmed === "\\[") {
      let end = i + 1;
      while (end < lines.length && lines[end]!.trim() !== "\\]" && !lines[end]!.trim().startsWith("```")) end++;
      if (end > i + 1 && lines[end]?.trim() === "\\]") {
        out.push(sanitizeModelTexMath(`$$\n${lines.slice(i + 1, end).join("\n")}\n$$`));
        i = end + 1;
        continue;
      }
    }
    if (trimmed.startsWith("```")) {
      out.push("\\begin{verbatim}");
      i += 1;
      while (i < lines.length && !lines[i]!.trim().startsWith("```")) {
        // 代码行中的 \end{verbatim} 会提前结束逐字环境、让后续内容按 TeX 执行
        out.push(lines[i]!.replace(/\\end\s*\{verbatim\}/gu, "\\end {verbatim}"));
        i += 1;
      }
      if (i < lines.length) i += 1;
      out.push("\\end{verbatim}");
      continue;
    }
    if (/^(-{3,}|\*{3,}|_{3,})$/u.test(trimmed)) {
      out.push("\\par\\medskip\\noindent\\rule{\\linewidth}{0.4pt}\\par\\medskip");
      i += 1;
      continue;
    }
    const h = /^(#{1,4})\s+(.+)$/u.exec(trimmed);
    if (h) {
      const cmd =
        h[1]!.length === 1 ? "section*" : h[1]!.length === 2 ? "subsection*" : "subsubsection*";
      out.push(`\\${cmd}{${formatTexInline(h[2]!)}}`);
      i += 1;
      continue;
    }
    if (
      trimmed.startsWith("|") &&
      i + 1 < lines.length &&
      /^\s*\|[\s:|-]+\|\s*$/u.test(lines[i + 1]!)
    ) {
      const splitCells = (rowLine: string) =>
        rowLine
          .trim()
          .replace(/^\|/u, "")
          .replace(/\|$/u, "")
          .split("|")
          .map((c) => formatTexInline(c.trim()));
      const header = splitCells(trimmed);
      i += 2;
      const bodyRows: string[][] = [];
      while (i < lines.length && lines[i]!.trim().startsWith("|")) {
        bodyRows.push(splitCells(lines[i]!));
        i += 1;
      }
      const cols = Math.max(1, header.length);
      out.push("\\begin{center}");
      out.push(`\\begin{tabular}{${"l".repeat(cols)}}`);
      out.push("\\hline");
      out.push(`${header.map((c) => `\\textbf{${c}}`).join(" & ")} \\\\`);
      out.push("\\hline");
      for (const r of bodyRows) {
        const padded = r.slice(0, cols);
        while (padded.length < cols) padded.push("");
        out.push(`${padded.join(" & ")} \\\\`);
      }
      out.push("\\hline");
      out.push("\\end{tabular}");
      out.push("\\end{center}");
      continue;
    }
    if (/^[-*+]\s+/u.test(trimmed)) {
      out.push("\\begin{itemize}");
      while (i < lines.length && /^\s*[-*+]\s+/u.test(lines[i]!)) {
        out.push(`\\item ${formatTexInline(lines[i]!.replace(/^\s*[-*+]\s+/u, ""))}`);
        i += 1;
      }
      out.push("\\end{itemize}");
      continue;
    }
    if (/^\d+[.)]\s+/u.test(trimmed)) {
      out.push("\\begin{enumerate}");
      while (i < lines.length && /^\s*\d+[.)]\s+/u.test(lines[i]!)) {
        out.push(`\\item ${formatTexInline(lines[i]!.replace(/^\s*\d+[.)]\s+/u, ""))}`);
        i += 1;
      }
      out.push("\\end{enumerate}");
      continue;
    }
    if (trimmed.startsWith(">")) {
      out.push("\\begin{quote}");
      while (i < lines.length && lines[i]!.trim().startsWith(">")) {
        out.push(formatTexInline(lines[i]!.trim().replace(/^>\s?/u, "")));
        i += 1;
      }
      out.push("\\end{quote}");
      continue;
    }
    out.push(formatTexInline(lines[i]!));
    i += 1;
  }

  return [
    "\\documentclass[11pt,a4paper]{article}",
    "\\usepackage[margin=2.2cm]{geometry}",
    "\\usepackage{amsmath,amssymb}",
    "\\usepackage{fontspec}",
    "\\usepackage{xeCJK}",
    // 部分 macOS 的系统字体仅供原生界面使用，XeTeX 无法按字体名加载。
    "\\IfFontExistsTF{PingFang SC}{\\setCJKmainfont{PingFang SC}}{\\IfFontExistsTF{FandolSong-Regular.otf}{\\setCJKmainfont{FandolSong-Regular.otf}[BoldFont=FandolSong-Bold.otf]}{\\IfFontExistsTF{Songti SC}{\\setCJKmainfont{Songti SC}}{}}}",
    "\\linespread{1.35}",
    `\\title{${escapeTexText(title)}${subtitle ? `\\\\\\large ${escapeTexText(subtitle)}` : ""}}`,
    `\\author{${escapeTexText(author)}}`,
    "\\date{}",
    "\\begin{document}",
    "\\maketitle",
    out.join("\n"),
    "\\end{document}",
  ].join("\n");
}
