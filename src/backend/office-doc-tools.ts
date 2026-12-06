import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { basename, dirname, extname, resolve } from "node:path";
import type { DocBundleMeta } from "../shared/protocol";
import type { ToolSchemaDef } from "./providers/types";
import { runPythonJson } from "./python-runner";

export const OFFICE_DOCUMENT_TOOL_DEF: ToolSchemaDef = {
  name: "office_document_tool",
  description:
    "通用办公文档与电子表格生成、解析与版式渲染工具：1) inspect 检视 PDF/DOCX/XLSX/PPTX/CSV 结构与正文；2) create_docx 生成结构化 Word 文档；3) create_xlsx / read_xlsx 创建或读取多工作表 Excel 表格（含 SUM 等公式）；4) render_pdf_pages 将 PDF 渲染为 150 DPI 页面图片推送工作台视觉审校。",
  inputSchema: {
    type: "object",
    properties: {
      action: {
        type: "string",
        enum: ["inspect", "create_docx", "create_xlsx", "read_xlsx", "render_pdf_pages"],
      },
      filePath: { type: "string", description: "输入文件路径（inspect / read_xlsx / render_pdf_pages）" },
      outputPath: { type: "string", description: "输出文件路径（create_docx / create_xlsx）" },
      title: { type: "string", description: "DOCX 标题" },
      paragraphs: { type: "array", items: { type: "string" }, description: "DOCX 段落数组（支持 # 标题、- 列表）" },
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
      pages: { type: "string", description: "render_pdf_pages 页码范围如 '1-4'（默认前 6 页）" },
    },
    required: ["action"],
  },
};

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
    const absPath = resolve(workspaceRoot, fp);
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

  if (action === "create_docx") {
    const outRel = String(args.outputPath ?? "document.docx").trim();
    const absOut = resolve(workspaceRoot, outRel);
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
    const absOut = resolve(workspaceRoot, outRel);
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
    const absPdf = resolve(workspaceRoot, fp);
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
