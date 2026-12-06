import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, extname, join, resolve } from "node:path";
import type { DocBundleMeta } from "../shared/protocol";
import type { ToolSchemaDef } from "./providers/types";
import { resolveXelatexBinary, runPythonJson, runXelatex } from "./python-runner";
import { resolveWorkspaceTarget } from "./workspace-tools";

export const OFFICE_DOCUMENT_TOOL_DEF: ToolSchemaDef = {
  name: "office_document_tool",
  description:
    "通用办公文档与电子表格生成、解析与版式渲染工具：1) inspect 检视 PDF/DOCX/XLSX/PPTX/CSV 结构与正文；2) create_pdf 生成支持中文、Markdown、表格、代码块与 LaTeX 公式的 PDF 文档并推送工作台审校；3) create_docx 生成结构化 Word 文档；4) create_xlsx / read_xlsx 创建或读取多工作表 Excel 表格（含 SUM 等公式）；5) create_pptx 生成 16:9 PowerPoint 演示文稿；6) render_pdf_pages 将 PDF 渲染为 150 DPI 页面图片推送工作台视觉审校。",
  inputSchema: {
    type: "object",
    properties: {
      action: {
        type: "string",
        enum: [
          "inspect",
          "create_pdf",
          "create_docx",
          "create_xlsx",
          "create_pptx",
          "read_xlsx",
          "render_pdf_pages",
        ],
      },
      filePath: { type: "string", description: "输入文件路径（inspect / read_xlsx / render_pdf_pages）" },
      outputPath: { type: "string", description: "输出文件路径（create_pdf / create_docx / create_xlsx / create_pptx）" },
      title: { type: "string", description: "文档标题（create_pdf / create_docx）" },
      subtitle: { type: "string", description: "create_pdf 可选副标题" },
      author: { type: "string", description: "create_pdf 可选作者署名" },
      markdown: {
        type: "string",
        description: "create_pdf 正文 Markdown（支持 # 标题、列表、表格、代码块及 $...$/$$...$$ 公式）",
      },
      paragraphs: { type: "array", items: { type: "string" }, description: "DOCX 段落数组（也可作 create_pdf 段落兼容输入）" },
      sheets: {
        type: "array",
        description: "create_xlsx 的工作表数组",
        items: {
          type: "object",
          properties: {
            name: { type: "string" },
            rows: {
              type: "array",
              items: {
                type: "array",
                items: { type: ["string", "number", "boolean", "null"] },
              },
            },
          },
          required: ["name", "rows"],
        },
      },
      slides: {
        type: "array",
        description: "create_pptx 幻灯片列表",
        items: {
          type: "object",
          properties: {
            title: { type: "string" },
            bullets: { type: "array", items: { type: "string" } },
            notes: { type: "string" },
          },
          required: ["title"],
        },
      },
      pages: { type: "string", description: "render_pdf_pages 页码范围如 '1-4'（默认前 6 页）" },
    },
    required: ["action"],
  },
};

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

function markdownToPdfHtml(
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

function escapeTexText(raw: string): string {
  const parts = raw.split(/(\$\$[\s\S]+?\$\$|\$[^$\n]+?\$)/gu);
  return parts
    .map((part) => {
      if ((part.startsWith("$$") && part.endsWith("$$")) || (part.startsWith("$") && part.endsWith("$"))) {
        return part;
      }
      return part
        .replace(/\\/gu, "\\textbackslash{}")
        .replace(/([&%$#_{}])/gu, "\\$1")
        .replace(/~/gu, "\\textasciitilde{}")
        .replace(/\^/gu, "\\textasciicircum{}");
    })
    .join("");
}

function formatTexInline(raw: string): string {
  const parts = raw.split(/(\$\$[\s\S]+?\$\$|\$[^$\n]+?\$|`[^`\n]+`|\*\*[^*\n]+\*\*|\*[^*\n]+\*)/gu);
  return parts
    .map((part) => {
      if ((part.startsWith("$$") && part.endsWith("$$")) || (part.startsWith("$") && part.endsWith("$"))) {
        return part;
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

function markdownToSimpleTex(markdown: string, title: string, subtitle: string, author: string): string {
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
    if (trimmed.startsWith("```")) {
      out.push("\\begin{verbatim}");
      i += 1;
      while (i < lines.length && !lines[i]!.trim().startsWith("```")) {
        out.push(lines[i]!);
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
    "\\setCJKmainfont{PingFang SC}",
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

export interface OfficeToolResult {
  ok: boolean;
  output: string;
  docBundle?: DocBundleMeta;
  bundleTitle?: string;
}

export async function executeOfficeDocumentTool(params: {
  workspaceRoot: string;
  args: Record<string, unknown>;
  signal?: AbortSignal;
}): Promise<OfficeToolResult> {
  const { workspaceRoot, args, signal } = params;
  const action = String(params.args.action ?? "inspect");

  if (action === "inspect" || action === "read_xlsx") {
    const fp = String(args.filePath ?? "").trim();
    if (!fp) return { ok: false, output: "缺少 filePath。" };
    const absPath = resolveWorkspaceTarget(workspaceRoot, fp).absPath;
    if (!existsSync(absPath)) return { ok: false, output: `文件不存在：${absPath}` };

    const ext = extname(absPath).toLowerCase();
    if (ext === ".csv" && action === "inspect") {
      const txt = readFileSync(absPath, "utf8");
      const lines = txt.split(/\r?\n/u).slice(0, 60);
      return { ok: true, output: `CSV (${basename(absPath)}) 预览：\n\n${lines.join("\n")}` };
    }

    const py = await runPythonJson<{
      ok: boolean;
      summary: string;
      tableMarkdown?: string;
      pageCount?: number;
      previews?: Array<{ page: number; dataUrl: string }>;
    }>(
      `
import sys, json, zipfile, base64
import xml.etree.ElementTree as ET

payload = json.load(sys.stdin)
path = payload["path"]
ext = payload["ext"]

if ext == ".pdf":
    import pymupdf
    doc = pymupdf.open(path)
    texts = []
    previews = []
    for i, page in enumerate(doc):
        if i < 6:
            texts.append(f"### 第 {i+1} 页\\n" + page.get_text("text")[:1600])
            pix = page.get_pixmap(dpi=130, alpha=False)
            b64 = base64.b64encode(pix.tobytes("png")).decode("ascii")
            previews.append({"page": i + 1, "dataUrl": f"data:image/png;base64,{b64}"})
    cnt = len(doc)
    doc.close()
    print(json.dumps({"ok": True, "pageCount": cnt, "summary": f"PDF 共 {cnt} 页：\\n\\n" + "\\n\\n".join(texts), "previews": previews}))
elif ext == ".docx":
    W = "{http://schemas.openxmlformats.org/wordprocessingml/2006/main}"
    paras = []
    tables = 0
    with zipfile.ZipFile(path, "r") as zf:
        root = ET.fromstring(zf.read("word/document.xml"))
        for p in root.iter(W + "p"):
            txt = "".join(t.text or "" for t in p.iter(W + "t")).strip()
            if txt:
                paras.append(txt)
        tables = len(list(root.iter(W + "tbl")))
    print(json.dumps({"ok": True, "pageCount": 1, "summary": f"DOCX 共 {len(paras)} 段文字、{tables} 张表格：\\n\\n" + "\\n".join(paras[:60])}))
elif ext == ".pptx":
    A = "{http://schemas.openxmlformats.org/drawingml/2006/main}"
    slides = []
    with zipfile.ZipFile(path, "r") as zf:
        names = sorted(n for n in zf.namelist() if n.startswith("ppt/slides/slide") and n.endswith(".xml"))
        for idx, name in enumerate(names[:20]):
            root = ET.fromstring(zf.read(name))
            texts = [t.text.strip() for t in root.iter(A + "t") if t.text and t.text.strip()]
            slides.append(f"### 幻灯片 {idx+1}\\n" + " ".join(texts))
    print(json.dumps({"ok": True, "pageCount": len(slides), "summary": f"PPTX 共 {len(slides)} 页：\\n\\n" + "\\n\\n".join(slides)}))
elif ext == ".xlsx":
    S = "{http://schemas.openxmlformats.org/spreadsheetml/2006/main}"
    R = "{http://schemas.openxmlformats.org/officeDocument/2006/relationships}"
    with zipfile.ZipFile(path, "r") as zf:
        shared = []
        if "xl/sharedStrings.xml" in zf.namelist():
            sr = ET.fromstring(zf.read("xl/sharedStrings.xml"))
            for si in sr.iter(S + "si"):
                shared.append("".join(t.text or "" for t in si.iter(S + "t")))
        wb = ET.fromstring(zf.read("xl/workbook.xml"))
        sheet_names = [sh.get("name") or f"Sheet{i+1}" for i, sh in enumerate(wb.iter(S + "sheet"))]
        ws_paths = sorted(n for n in zf.namelist() if n.startswith("xl/worksheets/sheet") and n.endswith(".xml"))
        md_blocks = []
        for idx, ws_path in enumerate(ws_paths):
            sname = sheet_names[idx] if idx < len(sheet_names) else f"Sheet{idx+1}"
            ws = ET.fromstring(zf.read(ws_path))
            rows = []
            for row_el in ws.iter(S + "row"):
                cur_row = []
                for c in row_el.iter(S + "c"):
                    ctype = c.get("t", "")
                    val = ""
                    if ctype == "s":
                        v = c.find(S + "v")
                        if v is not None and v.text is not None and int(v.text) < len(shared):
                            val = shared[int(v.text)]
                    elif ctype == "inlineStr":
                        is_el = c.find(S + "is")
                        if is_el is not None:
                            val = "".join(t.text or "" for t in is_el.iter(S + "t"))
                    else:
                        f_el = c.find(S + "f")
                        v_el = c.find(S + "v")
                        has_f = f_el is not None and bool(f_el.text)
                        has_v = v_el is not None and bool(v_el.text)
                        if has_f and has_v:
                            val = f"={f_el.text} ({v_el.text})"
                        elif has_f:
                            val = f"={f_el.text}"
                        elif has_v:
                            val = str(v_el.text)
                        else:
                            val = ""
                    cur_row.append(val)
                if cur_row:
                    rows.append(cur_row)
            block = [f"### 工作表 {sname}"]
            if rows:
                width = max(len(r) for r in rows)
                pad_rows = [r + [""] * (width - len(r)) for r in rows[:40]]
                block.append("| " + " | ".join(pad_rows[0]) + " |")
                block.append("| " + " | ".join("---" for _ in range(width)) + " |")
                for r in pad_rows[1:]:
                    block.append("| " + " | ".join(r) + " |")
            md_blocks.append("\\n".join(block))
        md_all = "\\n\\n".join(md_blocks)
    print(json.dumps({"ok": True, "pageCount": len(ws_paths), "summary": f"XLSX 共 {len(ws_paths)} 张工作表：\\n\\n{md_all}", "tableMarkdown": md_all}))
else:
    print(json.dumps({"ok": False, "error": f"暂不支持的文档扩展名：{ext}"}))
      `,
      { path: absPath, ext },
      20000,
      signal,
    );

    if (!py.ok || !py.data) {
      return { ok: false, output: py.error || "文档解析失败。" };
    }
    if (ext === ".pdf" && py.data.previews && py.data.previews.length > 0) {
      return {
        ok: true,
        output: py.data.summary,
        bundleTitle: basename(absPath),
        docBundle: {
          editions: [
            {
              id: "single",
              label: "PDF 审校",
              pdfPath: absPath,
              pageCount: py.data.pageCount ?? py.data.previews.length,
              pagePreviews: py.data.previews,
            },
          ],
        },
      };
    }
    if (ext === ".xlsx" && py.data.tableMarkdown) {
      return {
        ok: true,
        output: py.data.summary,
        bundleTitle: basename(absPath),
        docBundle: {
          editions: [
            {
              id: "single",
              label: "表格预览",
              xlsxPath: absPath,
              pageCount: py.data.pageCount ?? 1,
              pagePreviews: [],
            },
          ],
          tableMarkdown: py.data.tableMarkdown,
        },
      };
    }
    return { ok: true, output: py.data.summary };
  }

  if (action === "create_pdf") {
    const outRel = String(args.outputPath ?? "document.pdf").trim() || "document.pdf";
    const absOut = resolveWorkspaceTarget(workspaceRoot, outRel).absPath;
    mkdirSync(dirname(absOut), { recursive: true });
    const title = String(args.title ?? "文档").trim() || "文档";
    const subtitle = String(args.subtitle ?? "").trim();
    const author = String(args.author ?? "").trim();
    const rawMd =
      typeof args.markdown === "string" && args.markdown.trim()
        ? args.markdown
        : Array.isArray(args.paragraphs) && args.paragraphs.length > 0
          ? args.paragraphs.map(String).join("\n\n")
          : typeof args.content === "string" && args.content.trim()
            ? args.content
            : title;

    let compiledByTex = false;
    const texSource = markdownToSimpleTex(rawMd, title, subtitle, author);
    if (args.keepTex) {
      writeFileSync(absOut.replace(/\.pdf$/iu, ".tex"), texSource, "utf8");
    }
    const hasFormula = /\$[^$\n]+\$|\$\$[\s\S]+?\$\$|\\(?:frac|dfrac|int|sum|sqrt|begin\{)/u.test(rawMd);
    if (hasFormula && resolveXelatexBinary()) {
      const tmpBuildDir = mkdtempSync(join(tmpdir(), "vatre-pdf-"));
      try {
        const texFile = join(tmpBuildDir, "doc.tex");
        writeFileSync(texFile, texSource, "utf8");
        const texRes = await runXelatex(texFile, tmpBuildDir, 25000, signal);
        const builtPdf = join(tmpBuildDir, "doc.pdf");
        if (texRes.ok && existsSync(builtPdf)) {
          copyFileSync(builtPdf, absOut);
          compiledByTex = true;
        }
      } finally {
        rmSync(tmpBuildDir, { recursive: true, force: true });
      }
    }

    if (!compiledByTex) {
      const html = markdownToPdfHtml(rawMd, title, subtitle, author);
      const pyWrite = await runPythonJson<{ ok: boolean }>(
        `
import sys, json, pymupdf
payload = json.load(sys.stdin)
mediabox = pymupdf.paper_rect("a4")
where = mediabox + (52, 52, -52, -52)
story = pymupdf.Story(html=payload["html"])
writer = pymupdf.DocumentWriter(payload["out"])
more = 1
pages = 0
while more and pages < 80:
    device = writer.begin_page(mediabox)
    more, _ = story.place(where)
    story.draw(device)
    writer.end_page()
    pages += 1
writer.close()
print(json.dumps({"ok": True}))
        `,
        { html, out: absOut },
        20000,
        signal,
      );
      if (!pyWrite.ok) return { ok: false, output: pyWrite.error || "PDF 生成失败。" };
    }

    const pyPreview = await runPythonJson<{
      ok: boolean;
      pageCount: number;
      previews: Array<{ page: number; dataUrl: string }>;
    }>(
      `
import sys, json, base64, pymupdf
payload = json.load(sys.stdin)
doc = pymupdf.open(payload["pdf"])
total = len(doc)
previews = []
for i in range(min(total, 6)):
    pix = doc[i].get_pixmap(dpi=150, alpha=False)
    previews.append({"page": i + 1, "dataUrl": "data:image/png;base64," + base64.b64encode(pix.tobytes("png")).decode("ascii")})
doc.close()
print(json.dumps({"ok": True, "pageCount": total, "previews": previews}))
      `,
      { pdf: absOut },
      15000,
      signal,
    );
    const pageCount = pyPreview.ok && pyPreview.data ? pyPreview.data.pageCount : 1;
    const previews = pyPreview.ok && pyPreview.data ? pyPreview.data.previews : [];
    return {
      ok: true,
      output: `已生成 PDF 文档 [${basename(absOut)}](${absOut})（${compiledByTex ? "XeLaTeX 公式精排" : "中文矢量排版"}，共 ${pageCount} 页，已推送右侧工作台预览）。`,
      bundleTitle: basename(absOut),
      docBundle: {
        editions: [
          {
            id: "single",
            label: "PDF 预览",
            pdfPath: absOut,
            pageCount,
            pagePreviews: previews,
          },
        ],
      },
    };
  }

  if (action === "create_pptx") {
    const outRel = String(args.outputPath ?? "presentation.pptx").trim() || "presentation.pptx";
    const absOut = resolveWorkspaceTarget(workspaceRoot, outRel).absPath;
    mkdirSync(dirname(absOut), { recursive: true });
    const rawSlides = Array.isArray(args.slides) ? (args.slides as Array<Record<string, unknown>>) : [];
    if (rawSlides.length === 0) return { ok: false, output: "create_pptx 至少需要一张幻灯片（slides 数组）。" };
    const slides = rawSlides.map((s, idx) => ({
      title: String(s?.title ?? `第 ${idx + 1} 页`).trim() || `第 ${idx + 1} 页`,
      bullets: Array.isArray(s?.bullets) ? s.bullets.map(String) : [],
      notes: typeof s?.notes === "string" ? s.notes.trim() : "",
    }));

    const py = await runPythonJson<{ ok: boolean; outlineMarkdown: string }>(
      `
import sys, json, zipfile
from xml.sax.saxutils import escape

P = "http://schemas.openxmlformats.org/presentationml/2006/main"
A = "http://schemas.openxmlformats.org/drawingml/2006/main"
R = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"
PKG_R = "http://schemas.openxmlformats.org/package/2006/relationships"

def make_slide_xml(title, bullets):
    bullet_paras = []
    for b in bullets[:12]:
        bullet_paras.append(
            f'<a:p><a:pPr lvl="0"><a:buChar char="•"/></a:pPr>'
            f'<a:r><a:rPr lang="zh-CN" sz="2000"/><a:t>{escape(b)}</a:t></a:r></a:p>'
        )
    if not bullet_paras:
        bullet_paras.append('<a:p><a:endParaRPr lang="zh-CN" sz="2000"/></a:p>')
    return (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        f'<p:sld xmlns:a="{A}" xmlns:r="{R}" xmlns:p="{P}">'
        '<p:cSld><p:spTree>'
        '<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>'
        '<p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr>'
        '<p:sp><p:nvSpPr><p:cNvPr id="2" name="Title"/><p:cNvSpPr><a:spLocks noGrp="1"/></p:cNvSpPr><p:nvPr/></p:nvSpPr>'
        '<p:spPr><a:xfrm><a:off x="685800" y="457200"/><a:ext cx="10820400" cy="1143000"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr>'
        f'<p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:rPr lang="zh-CN" sz="3200" b="1"/><a:t>{escape(title)}</a:t></a:r></a:p></p:txBody></p:sp>'
        '<p:sp><p:nvSpPr><p:cNvPr id="3" name="Content"/><p:cNvSpPr><a:spLocks noGrp="1"/></p:cNvSpPr><p:nvPr/></p:nvSpPr>'
        '<p:spPr><a:xfrm><a:off x="685800" y="1752600"/><a:ext cx="10820400" cy="4419600"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr>'
        f'<p:txBody><a:bodyPr/><a:lstStyle/>{"".join(bullet_paras)}</p:txBody></p:sp>'
        '</p:spTree></p:cSld></p:sld>'
    )

payload = json.load(sys.stdin)
slides = payload["slides"]
ct_overrides = [
    '<Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/>',
    '<Override PartName="/ppt/slideMasters/slideMaster1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideMaster+xml"/>',
    '<Override PartName="/ppt/slideLayouts/slideLayout1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideLayout+xml"/>',
]
pres_rels = [
    f'<Relationship Id="rIdMaster" Type="{R}/slideMaster" Target="slideMasters/slideMaster1.xml"/>'
]
sld_ids = []
outline = []

with zipfile.ZipFile(payload["out"], "w", zipfile.ZIP_DEFLATED) as zf:
    for idx, s in enumerate(slides, start=1):
        ct_overrides.append(f'<Override PartName="/ppt/slides/slide{idx}.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/>')
        pres_rels.append(f'<Relationship Id="rIdSlide{idx}" Type="{R}/slide" Target="slides/slide{idx}.xml"/>')
        sld_ids.append(f'<p:sldId id="{255 + idx}" r:id="rIdSlide{idx}"/>')
        zf.writestr(f"ppt/slides/slide{idx}.xml", make_slide_xml(s["title"], s["bullets"]))
        zf.writestr(f"ppt/slides/_rels/slide{idx}.xml.rels", f'<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="{PKG_R}"><Relationship Id="rId1" Type="{R}/slideLayout" Target="../slideLayouts/slideLayout1.xml"/></Relationships>')
        blk = [f"### 幻灯片 {idx}：{s['title']}"] + [f"- {b}" for b in s["bullets"]]
        outline.append("\\n".join(blk))

    zf.writestr("[Content_Types].xml", f'<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>{"".join(ct_overrides)}</Types>')
    zf.writestr("_rels/.rels", f'<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="{PKG_R}"><Relationship Id="rId1" Type="{R}/officeDocument" Target="ppt/presentation.xml"/></Relationships>')
    zf.writestr("ppt/presentation.xml", f'<?xml version="1.0" encoding="UTF-8" standalone="yes"?><p:presentation xmlns:a="{A}" xmlns:r="{R}" xmlns:p="{P}"><p:sldMasterIdLst><p:sldMasterId id="2147483648" r:id="rIdMaster"/></p:sldMasterIdLst><p:sldIdLst>{"".join(sld_ids)}</p:sldIdLst><p:sldSz cx="12192000" cy="6858000" type="screen16x9"/><p:notesSz cx="6858000" cy="9144000"/></p:presentation>')
    zf.writestr("ppt/_rels/presentation.xml.rels", f'<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="{PKG_R}">{"".join(pres_rels)}</Relationships>')
    zf.writestr("ppt/slideMasters/slideMaster1.xml", f'<?xml version="1.0" encoding="UTF-8" standalone="yes"?><p:sldMaster xmlns:a="{A}" xmlns:r="{R}" xmlns:p="{P}"><p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/></p:spTree></p:cSld><p:clrMap bg1="lt1" tx1="dk1" bg2="lt2" tx2="dk2" accent1="accent1" accent2="accent2" accent3="accent3" accent4="accent4" accent5="accent5" accent6="accent6" hlink="hlink" folHlink="folHlink"/><p:sldLayoutIdLst><p:sldLayoutId id="2147483649" r:id="rIdLayout1"/></p:sldLayoutIdLst></p:sldMaster>')
    zf.writestr("ppt/slideMasters/_rels/slideMaster1.xml.rels", f'<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="{PKG_R}"><Relationship Id="rIdLayout1" Type="{R}/slideLayout" Target="../slideLayouts/slideLayout1.xml"/></Relationships>')
    zf.writestr("ppt/slideLayouts/slideLayout1.xml", f'<?xml version="1.0" encoding="UTF-8" standalone="yes"?><p:sldLayout xmlns:a="{A}" xmlns:r="{R}" xmlns:p="{P}" type="blank"><p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/></p:spTree></p:cSld></p:sldLayout>')
    zf.writestr("ppt/slideLayouts/_rels/slideLayout1.xml.rels", f'<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="{PKG_R}"><Relationship Id="rId1" Type="{R}/slideMaster" Target="../slideMasters/slideMaster1.xml"/></Relationships>')

print(json.dumps({"ok": True, "outlineMarkdown": "\\n\\n".join(outline)}))
      `,
      { out: absOut, slides },
      15000,
      signal,
    );
    if (!py.ok || !py.data) return { ok: false, output: py.error || "PPTX 生成失败。" };
    return {
      ok: true,
      output: `已生成 PowerPoint 演示文稿 [${basename(absOut)}](${absOut})（共 ${slides.length} 页）。`,
      bundleTitle: basename(absOut),
      docBundle: {
        editions: [
          {
            id: "single",
            label: "幻灯片大纲",
            pageCount: slides.length,
            pagePreviews: [],
          },
        ],
        tableMarkdown: py.data.outlineMarkdown,
      },
    };
  }

  if (action === "create_docx") {
    const outRel = String(args.outputPath ?? "document.docx").trim();
    const absOut = resolveWorkspaceTarget(workspaceRoot, outRel).absPath;
    mkdirSync(dirname(absOut), { recursive: true });
    const title = String(args.title ?? "文档文稿").trim();
    const paragraphs = Array.isArray(args.paragraphs) ? args.paragraphs.map(String) : [];
    const py = await runPythonJson<{ ok: boolean }>(
      `
import sys, json, zipfile
import xml.etree.ElementTree as ET
W = "http://schemas.openxmlformats.org/wordprocessingml/2006/main"
XML_NS = "http://www.w3.org/XML/1998/namespace"
ET.register_namespace("w", W)
def wt(n): return f"{{{W}}}{n}"
def add_p(body, text, bold=False, sz=22, align=None):
    p = ET.SubElement(body, wt("p"))
    pPr = ET.SubElement(p, wt("pPr"))
    if align:
        ET.SubElement(pPr, wt("jc")).set(wt("val"), align)
    sp = ET.SubElement(pPr, wt("spacing"))
    sp.set(wt("after"), "120"); sp.set(wt("line"), "340"); sp.set(wt("lineRule"), "auto")
    r = ET.SubElement(p, wt("r"))
    rPr = ET.SubElement(r, wt("rPr"))
    rf = ET.SubElement(rPr, wt("rFonts"))
    rf.set(wt("ascii"), "Times New Roman"); rf.set(wt("eastAsia"), "Source Han Serif SC")
    ET.SubElement(rPr, wt("sz")).set(wt("val"), str(sz))
    if bold: ET.SubElement(rPr, wt("b"))
    t = ET.SubElement(r, wt("t"))
    t.set(f"{{{XML_NS}}}space", "preserve")
    t.text = text

payload = json.load(sys.stdin)
doc = ET.Element(wt("document"))
body = ET.SubElement(doc, wt("body"))
add_p(body, payload["title"], bold=True, sz=32, align="center")
for raw in payload["paragraphs"]:
    s = raw.strip()
    if s.startswith("#"):
        add_p(body, s.lstrip("# "), bold=True, sz=26)
    else:
        add_p(body, raw, bold=False, sz=22)
sect = ET.SubElement(body, wt("sectPr"))
ET.SubElement(sect, wt("pgSz")).set(wt("w"), "11906")
sect.find(wt("pgSz")).set(wt("h"), "16838")
mar = ET.SubElement(sect, wt("pgMar"))
for k in ("top", "right", "bottom", "left"): mar.set(wt(k), "1134")

with zipfile.ZipFile(payload["out"], "w", zipfile.ZIP_DEFLATED) as zf:
    zf.writestr("[Content_Types].xml", '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>')
    zf.writestr("_rels/.rels", '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>')
    zf.writestr("word/document.xml", ET.tostring(doc, encoding="utf-8", xml_declaration=True))
print(json.dumps({"ok": True}))
      `,
      { out: absOut, title, paragraphs },
      15000,
      signal,
    );
    if (!py.ok) return { ok: false, output: py.error || "DOCX 生成失败。" };
    return {
      ok: true,
      output: `已生成 Word 文档 [${basename(absOut)}](${absOut})（${paragraphs.length} 个正文段落）。`,
    };
  }

  if (action === "create_xlsx") {
    const outRel = String(args.outputPath ?? "workbook.xlsx").trim();
    const absOut = resolveWorkspaceTarget(workspaceRoot, outRel).absPath;
    mkdirSync(dirname(absOut), { recursive: true });
    const sheets = Array.isArray(args.sheets) ? (args.sheets as Array<{ name: string; rows: unknown[][] }>) : [];
    if (sheets.length === 0) return { ok: false, output: "create_xlsx 至少需要一张工作表。" };

    const py = await runPythonJson<{ ok: boolean; tableMarkdown: string }>(
      `
import sys, json, zipfile
import xml.etree.ElementTree as ET

S = "http://schemas.openxmlformats.org/spreadsheetml/2006/main"
R = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"
PKG_R = "http://schemas.openxmlformats.org/package/2006/relationships"
ET.register_namespace("", S)
ET.register_namespace("r", R)

def col_letter(idx):
    res = ""
    n = idx + 1
    while n > 0:
        n, rem = divmod(n - 1, 26)
        res = chr(65 + rem) + res
    return res

def escape_xml(s):
    return s.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;")

def build_sheet_xml(rows):
    parts = ['<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
             f'<worksheet xmlns="{S}"><sheetData>']
    for r_idx, row in enumerate(rows, start=1):
        parts.append(f'<row r="{r_idx}">')
        for c_idx, val in enumerate(row):
            ref = f"{col_letter(c_idx)}{r_idx}"
            if val is None:
                continue
            if isinstance(val, (int, float)) and not isinstance(val, bool):
                parts.append(f'<c r="{ref}"><v>{val}</v></c>')
            elif isinstance(val, str) and val.startswith("="):
                parts.append(f'<c r="{ref}"><f>{escape_xml(val[1:])}</f></c>')
            else:
                parts.append(f'<c r="{ref}" t="inlineStr"><is><t xml:space="preserve">{escape_xml(str(val))}</t></is></c>')
        parts.append("</row>")
    parts.append("</sheetData></worksheet>")
    return "".join(parts)

payload = json.load(sys.stdin)
sheets = payload["sheets"]

wb_sheets = []
wb_rels = []
ct_overrides = [
    '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>',
    '<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>'
]
md_blocks = []
with zipfile.ZipFile(payload["out"], "w", zipfile.ZIP_DEFLATED) as zf:
    for idx, sh in enumerate(sheets, start=1):
        name = str(sh.get("name") or f"Sheet{idx}")[:31]
        rows = sh.get("rows") or []
        wb_sheets.append(f'<sheet name="{escape_xml(name)}" sheetId="{idx}" r:id="rId{idx}"/>')
        wb_rels.append(f'<Relationship Id="rId{idx}" Type="{R}/worksheet" Target="worksheets/sheet{idx}.xml"/>')
        ct_overrides.append(f'<Override PartName="/xl/worksheets/sheet{idx}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>')
        zf.writestr(f"xl/worksheets/sheet{idx}.xml", build_sheet_xml(rows))
        if rows:
            width = max(len(r) for r in rows)
            pad = [[("" if v is None else str(v)) for v in r] + [""] * (width - len(r)) for r in rows[:30]]
            blk = [f"### {name}", "| " + " | ".join(pad[0]) + " |", "| " + " | ".join("---" for _ in range(width)) + " |"]
            blk.extend("| " + " | ".join(r) + " |" for r in pad[1:])
            md_blocks.append("\\n".join(blk))

    zf.writestr("[Content_Types].xml", f'<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>{"".join(ct_overrides)}</Types>')
    zf.writestr("_rels/.rels", f'<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="{PKG_R}"><Relationship Id="rId1" Type="{R}/officeDocument" Target="xl/workbook.xml"/></Relationships>')
    zf.writestr("xl/workbook.xml", f'<?xml version="1.0" encoding="UTF-8" standalone="yes"?><workbook xmlns="{S}" xmlns:r="{R}"><sheets>{"".join(wb_sheets)}</sheets></workbook>')
    zf.writestr("xl/_rels/workbook.xml.rels", f'<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="{PKG_R}">{"".join(wb_rels)}<Relationship Id="rIdStyles" Type="{R}/styles" Target="styles.xml"/></Relationships>')
    zf.writestr("xl/styles.xml", f'<?xml version="1.0" encoding="UTF-8" standalone="yes"?><styleSheet xmlns="{S}"><fonts count="1"><font><sz val="11"/><name val="Arial"/></font></fonts><fills count="1"><fill><patternFill patternType="none"/></fill></fills><borders count="1"><border/></borders><cellStyleXfs count="1"><xf/></cellStyleXfs><cellXfs count="1"><xf xfId="0"/></cellXfs></styleSheet>')

print(json.dumps({"ok": True, "tableMarkdown": "\\n\\n".join(md_blocks)}))
      `,
      { out: absOut, sheets },
      15000,
      signal,
    );
    if (!py.ok || !py.data) return { ok: false, output: py.error || "XLSX 创建失败。" };
    return {
      ok: true,
      output: `已生成 Excel 工作簿 [${basename(absOut)}](${absOut})（共 ${sheets.length} 张工作表）。`,
      bundleTitle: basename(absOut),
      docBundle: {
        editions: [
          {
            id: "single",
            label: "工作簿预览",
            xlsxPath: absOut,
            pageCount: sheets.length,
            pagePreviews: [],
          },
        ],
        tableMarkdown: py.data.tableMarkdown,
      },
    };
  }

  if (action === "render_pdf_pages") {
    const fp = String(args.filePath ?? "").trim();
    if (!fp) return { ok: false, output: "缺少 filePath。" };
    const absPdf = resolveWorkspaceTarget(workspaceRoot, fp).absPath;
    if (!existsSync(absPdf)) return { ok: false, output: `PDF 不存在：${absPdf}` };
    const outDir = resolve(workspaceRoot, "pdf-renders");
    mkdirSync(outDir, { recursive: true });
    const py = await runPythonJson<{
      ok: boolean;
      pageCount: number;
      renderedPaths: string[];
      previews: Array<{ page: number; dataUrl: string }>;
    }>(
      `
import sys, json, base64
from pathlib import Path
import pymupdf

payload = json.load(sys.stdin)
doc = pymupdf.open(payload["pdf"])
total = len(doc)
sel = []
raw_pages = payload.get("pages", "").strip()
if not raw_pages:
    sel = list(range(1, min(total, 6) + 1))
else:
    for part in raw_pages.split(","):
        p = part.strip()
        if "-" in p:
            a, b = [int(x) for x in p.split("-", 1)]
            sel.extend(range(max(1, a), min(total, b) + 1))
        elif p.isdigit():
            n = int(p)
            if 1 <= n <= total: sel.append(n)
sel = list(dict.fromkeys(sel))[:8]
out_dir = Path(payload["outDir"])
stem = Path(payload["pdf"]).stem
rendered = []
previews = []
for pno in sel:
    pix = doc[pno - 1].get_pixmap(dpi=150, alpha=False)
    png_path = str(out_dir / f"{stem}-page-{pno}.png")
    pix.save(png_path)
    rendered.append(png_path)
    previews.append({"page": pno, "dataUrl": "data:image/png;base64," + base64.b64encode(pix.tobytes("png")).decode("ascii")})
doc.close()
print(json.dumps({"ok": True, "pageCount": total, "renderedPaths": rendered, "previews": previews}))
      `,
      { pdf: absPdf, outDir, pages: String(args.pages ?? "") },
      20000,
      signal,
    );
    if (!py.ok || !py.data) return { ok: false, output: py.error || "PDF 渲染失败。" };
    return {
      ok: true,
      output: `已将 [${basename(absPdf)}](${absPdf})（共 ${py.data.pageCount} 页）渲染 ${py.data.renderedPaths.length} 页预览：\n${py.data.renderedPaths.map((p) => `- [${basename(p)}](${p})`).join("\n")}`,
      bundleTitle: `${basename(absPdf)} 版式审校`,
      docBundle: {
        editions: [
          {
            id: "single",
            label: "PDF 审校",
            pdfPath: absPdf,
            pageCount: py.data.pageCount,
            pagePreviews: py.data.previews,
          },
        ],
      },
    };
  }

  return { ok: false, output: `不支持的 office_document_tool action: ${action}` };
}
