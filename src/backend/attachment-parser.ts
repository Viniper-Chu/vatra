import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, extname, join } from "node:path";
import type { AttachmentKind, ChatAttachment } from "../shared/protocol";
import { runPythonJson } from "./python-runner";

const MAX_ATTACHMENT_BYTES = 15 * 1024 * 1024;

function sanitizeFileName(raw: string): string {
  const base = basename(raw || "attachment")
    .replace(/[^\w.\-\u4e00-\u9fff]+/gu, "_")
    .replace(/^_+/u, "");
  return base.slice(0, 80) || "attachment";
}

function classifyAttachmentKind(name: string, mimeType: string): AttachmentKind {
  const ext = extname(name).toLowerCase();
  const lowerMime = mimeType.toLowerCase();
  if (lowerMime.startsWith("image/") || [".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp"].includes(ext)) {
    return "image";
  }
  if (lowerMime === "application/pdf" || ext === ".pdf") {
    return "pdf";
  }
  if (
    lowerMime.includes("wordprocessingml") ||
    ext === ".docx"
  ) {
    return "docx";
  }
  return "text";
}

const IMAGE_NORMALIZE_SCRIPT = String.raw`
import base64, io, json, sys
from PIL import Image

raw = json.load(sys.stdin)
path = raw["filePath"]
mime = raw.get("mimeType") or "image/png"
try:
    with Image.open(path) as img:
        if img.mode not in ("RGB", "RGBA"):
            img = img.convert("RGB")
        w, h = img.size
        max_dim = max(w, h)
        if max_dim > 1440:
            ratio = 1440.0 / max_dim
            img = img.resize((max(1, int(w * ratio)), max(1, int(h * ratio))), Image.Resampling.LANCZOS)
        buf = io.BytesIO()
        fmt = "PNG" if img.mode == "RGBA" or "png" in mime.lower() else "JPEG"
        if fmt == "JPEG":
            img = img.convert("RGB")
            img.save(buf, format="JPEG", quality=88)
            out_mime = "image/jpeg"
        else:
            img.save(buf, format="PNG")
            out_mime = "image/png"
        b64 = base64.b64encode(buf.getvalue()).decode("ascii")
        print(json.dumps({
            "ok": True,
            "width": w,
            "height": h,
            "mimeType": out_mime,
            "previewDataUrl": f"data:{out_mime};base64,{b64}",
        }))
except Exception as exc:
    print(json.dumps({"ok": False, "error": str(exc)}))
`;

const PDF_PARSE_SCRIPT = String.raw`
import base64, json, sys

raw = json.load(sys.stdin)
path = raw["filePath"]
try:
    import pymupdf
    doc = pymupdf.open(path)
    page_count = len(doc)
    texts = []
    for idx in range(min(page_count, 20)):
        t = doc[idx].get_text("text").strip()
        if t:
            texts.append(f"[第 {idx + 1} 页]\n{t}")
    joined = "\n\n".join(texts)
    preview_url = None
    preview_pages = []
    always_preview = bool(raw.get("alwaysPreviewPage1"))
    render_limit = int(raw.get("renderMaxPages") or (6 if always_preview else 1))
    # 若前两页文本过少（扫描件/配图页）或预览请求要求页面缩略图，渲染可视化页图
    if page_count > 0 and (always_preview or len(joined.replace("\n", "").strip()) < 80):
        max_render = min(page_count, max(1, render_limit))
        for p_idx in range(max_render):
            pix = doc[p_idx].get_pixmap(dpi=150)
            b64 = base64.b64encode(pix.tobytes("png")).decode("ascii")
            url = f"data:image/png;base64,{b64}"
            if p_idx == 0:
                preview_url = url
            preview_pages.append({"page": p_idx + 1, "dataUrl": url})
    doc.close()
    print(json.dumps({
        "ok": True,
        "pageCount": page_count,
        "extractedText": joined[:24000],
        "previewDataUrl": preview_url,
        "previewPages": preview_pages,
    }, ensure_ascii=False))
except Exception as exc:
    try:
        from pypdf import PdfReader
        reader = PdfReader(path)
        page_count = len(reader.pages)
        texts = []
        for idx, page in enumerate(reader.pages[:20]):
            t = (page.extract_text() or "").strip()
            if t:
                texts.append(f"[第 {idx + 1} 页]\n{t}")
        print(json.dumps({
            "ok": True,
            "pageCount": page_count,
            "extractedText": "\n\n".join(texts)[:24000],
        }, ensure_ascii=False))
    except Exception as exc2:
        print(json.dumps({"ok": False, "error": f"PDF 解析失败: {exc} / {exc2}"}, ensure_ascii=False))
`;

const DOCX_PARSE_SCRIPT = String.raw`
import json, sys, zipfile
import xml.etree.ElementTree as ET

raw = json.load(sys.stdin)
path = raw["filePath"]

M_NS = "http://schemas.openxmlformats.org/officeDocument/2006/math"
W_NS = "http://schemas.openxmlformats.org/wordprocessingml/2006/main"

def local_tag(tag: str) -> str:
    return tag.split("}", 1)[-1] if "}" in tag else tag

def omath_to_tex(node) -> str:
    tag = local_tag(node.tag)
    if tag in ("t",):
        return (node.text or "")
    if tag == "f":
        num_el = node.find(f"{{{M_NS}}}num")
        den_el = node.find(f"{{{M_NS}}}den")
        num_s = "".join(omath_to_tex(c) for c in (num_el or []))
        den_s = "".join(omath_to_tex(c) for c in (den_el or []))
        return f"\\frac{{{num_s}}}{{{den_s}}}"
    if tag == "sSup":
        e_el = node.find(f"{{{M_NS}}}e")
        sup_el = node.find(f"{{{M_NS}}}sup")
        e_s = "".join(omath_to_tex(c) for c in (e_el or []))
        sup_s = "".join(omath_to_tex(c) for c in (sup_el or []))
        return f"{e_s}^{{{sup_s}}}"
    if tag == "sSub":
        e_el = node.find(f"{{{M_NS}}}e")
        sub_el = node.find(f"{{{M_NS}}}sub")
        e_s = "".join(omath_to_tex(c) for c in (e_el or []))
        sub_s = "".join(omath_to_tex(c) for c in (sub_el or []))
        return f"{e_s}_{{{sub_s}}}"
    if tag == "sSubSup":
        e_el = node.find(f"{{{M_NS}}}e")
        sub_el = node.find(f"{{{M_NS}}}sub")
        sup_el = node.find(f"{{{M_NS}}}sup")
        e_s = "".join(omath_to_tex(c) for c in (e_el or []))
        sub_s = "".join(omath_to_tex(c) for c in (sub_el or []))
        sup_s = "".join(omath_to_tex(c) for c in (sup_el or []))
        return f"{e_s}_{{{sub_s}}}^{{{sup_s}}}"
    if tag == "rad":
        deg_el = node.find(f"{{{M_NS}}}deg")
        e_el = node.find(f"{{{M_NS}}}e")
        deg_s = "".join(omath_to_tex(c) for c in (deg_el or [])).strip()
        e_s = "".join(omath_to_tex(c) for c in (e_el or []))
        return f"\\sqrt[{deg_s}]{{{e_s}}}" if deg_s else f"\\sqrt{{{e_s}}}"
    if tag == "d":
        e_el = node.find(f"{{{M_NS}}}e")
        inner = "".join(omath_to_tex(c) for c in (e_el or []))
        return f"\\left({inner}\\right)"
    return "".join(omath_to_tex(c) for c in node)

try:
    with zipfile.ZipFile(path, "r") as zf:
        xml_bytes = zf.read("word/document.xml")
        media_count = sum(1 for n in zf.namelist() if n.startswith("word/media/"))
    root = ET.fromstring(xml_bytes)
    paragraphs = []
    formula_count = 0
    for p in root.iter(f"{{{W_NS}}}p"):
        parts = []
        for child in p:
            ctag = local_tag(child.tag)
            if ctag == "oMath":
                formula_count += 1
                tex = omath_to_tex(child).strip()
                if tex:
                    parts.append("$" + tex + "$")
            elif ctag == "oMathPara":
                for om in child.findall(f"{{{M_NS}}}oMath"):
                    formula_count += 1
                    tex = omath_to_tex(om).strip()
                    if tex:
                        parts.append("$$" + tex + "$$")
            else:
                for node in child.iter():
                    if local_tag(node.tag) == "t" and node.text:
                        parts.append(node.text)
        line = "".join(parts).strip()
        if line:
            paragraphs.append(line)

    out_text = "\n".join(paragraphs)
    if media_count > 0:
        out_text += f"\n\n[注：DOCX 文档另含 {media_count} 张内嵌图片，如需精确看图可导出关键截图或 PDF 附上]"
    print(json.dumps({
        "ok": True,
        "extractedText": out_text[:24000],
        "formulaCount": formula_count,
    }, ensure_ascii=False))
except Exception as exc:
    print(json.dumps({"ok": False, "error": f"DOCX 解析失败: {exc}"}, ensure_ascii=False))
`;

export async function ingestAttachment(
  dataDir: string,
  input: { name: string; mimeType: string; base64Data: string },
): Promise<ChatAttachment> {
  const cleanB64 = input.base64Data.includes(",")
    ? input.base64Data.slice(input.base64Data.indexOf(",") + 1)
    : input.base64Data;
  const buf = Buffer.from(cleanB64, "base64");
  if (buf.length === 0) {
    throw new Error("附件内容为空。");
  }
  if (buf.length > MAX_ATTACHMENT_BYTES) {
    throw new Error("单个附件体积超过 15 MB 上限。");
  }

  const id = `att_${randomUUID().slice(0, 10)}`;
  const safeName = sanitizeFileName(input.name);
  const kind = classifyAttachmentKind(safeName, input.mimeType || "application/octet-stream");
  const attachDir = join(dataDir, "attachments");
  mkdirSync(attachDir, { recursive: true });
  const storagePath = join(attachDir, `${id}_${safeName}`);
  writeFileSync(storagePath, buf);

  if (kind === "image") {
    const imgRes = await runPythonJson<{
      mimeType?: string;
      previewDataUrl?: string;
    }>(IMAGE_NORMALIZE_SCRIPT, {
      filePath: storagePath,
      mimeType: input.mimeType || "image/png",
    });

    const fallbackMime = input.mimeType?.startsWith("image/") ? input.mimeType : "image/png";
    const previewDataUrl =
      imgRes.ok && imgRes.data?.previewDataUrl
        ? imgRes.data.previewDataUrl
        : `data:${fallbackMime};base64,${buf.toString("base64")}`;

    return {
      id,
      name: safeName,
      mimeType: imgRes.data?.mimeType || fallbackMime,
      kind,
      sizeBytes: buf.length,
      storagePath,
      previewDataUrl,
    };
  }

  if (kind === "pdf") {
    const pdfRes = await runPythonJson<{
      pageCount?: number;
      extractedText?: string;
      previewDataUrl?: string | null;
    }>(PDF_PARSE_SCRIPT, { filePath: storagePath });

    return {
      id,
      name: safeName,
      mimeType: "application/pdf",
      kind,
      sizeBytes: buf.length,
      storagePath,
      ...(pdfRes.data?.pageCount ? { pageCount: pdfRes.data.pageCount } : {}),
      ...(pdfRes.data?.previewDataUrl ? { previewDataUrl: pdfRes.data.previewDataUrl } : {}),
      extractedText:
        pdfRes.ok && pdfRes.data?.extractedText
          ? pdfRes.data.extractedText
          : pdfRes.error || "PDF 未提取到可选中文本。",
    };
  }

  if (kind === "docx") {
    const docxRes = await runPythonJson<{
      extractedText?: string;
      formulaCount?: number;
    }>(DOCX_PARSE_SCRIPT, { filePath: storagePath });

    return {
      id,
      name: safeName,
      mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      kind,
      sizeBytes: buf.length,
      storagePath,
      ...(typeof docxRes.data?.formulaCount === "number"
        ? { formulaCount: docxRes.data.formulaCount }
        : {}),
      extractedText:
        docxRes.ok && docxRes.data?.extractedText
          ? docxRes.data.extractedText
          : docxRes.error || "DOCX 未提取到文本内容。",
    };
  }

  const textBody = buf.toString("utf8").replace(/\u0000/gu, "").slice(0, 24000);
  return {
    id,
    name: safeName,
    mimeType: input.mimeType || "text/plain",
    kind: "text",
    sizeBytes: buf.length,
    storagePath,
    extractedText: textBody,
  };
}

export async function previewWorkspaceOrLocalFile(absPath: string): Promise<{
  name: string;
  ext: string;
  sizeBytes: number;
  fileKind: "image" | "svg" | "markdown" | "latex" | "code" | "pdf" | "docx" | "binary";
  previewDataUrl?: string;
  previewPages?: Array<{ page: number; dataUrl: string }>;
  textContent?: string;
  pageCount?: number;
}> {
  const st = statSync(absPath);
  const name = basename(absPath);
  const ext = extname(name).toLowerCase();

  if (ext === ".svg") {
    const svgText = readFileSync(absPath, "utf8").slice(0, 240000);
    return {
      name,
      ext,
      sizeBytes: st.size,
      fileKind: "svg",
      textContent: svgText,
      previewDataUrl: `data:image/svg+xml;base64,${Buffer.from(svgText, "utf8").toString("base64")}`,
    };
  }

  if ([".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp"].includes(ext)) {
    if (st.size > MAX_ATTACHMENT_BYTES) {
      throw new Error("图片文件超过 15 MB 预览上限。");
    }
    const mime =
      ext === ".jpg" || ext === ".jpeg"
        ? "image/jpeg"
        : ext === ".webp"
          ? "image/webp"
          : ext === ".gif"
            ? "image/gif"
            : ext === ".bmp"
              ? "image/bmp"
              : "image/png";
    if (st.size > 1_600_000) {
      const imgRes = await runPythonJson<{ previewDataUrl?: string }>(IMAGE_NORMALIZE_SCRIPT, {
        filePath: absPath,
        mimeType: mime,
      });
      if (imgRes.ok && imgRes.data?.previewDataUrl) {
        return {
          name,
          ext,
          sizeBytes: st.size,
          fileKind: "image",
          previewDataUrl: imgRes.data.previewDataUrl,
        };
      }
    }
    const raw = readFileSync(absPath);
    return {
      name,
      ext,
      sizeBytes: st.size,
      fileKind: "image",
      previewDataUrl: `data:${mime};base64,${raw.toString("base64")}`,
    };
  }

  if (ext === ".pdf") {
    const pdfRes = await runPythonJson<{
      pageCount?: number;
      extractedText?: string;
      previewDataUrl?: string | null;
      previewPages?: Array<{ page: number; dataUrl: string }>;
    }>(PDF_PARSE_SCRIPT, { filePath: absPath, alwaysPreviewPage1: true, renderMaxPages: 6 });
    return {
      name,
      ext,
      sizeBytes: st.size,
      fileKind: "pdf",
      ...(pdfRes.data?.pageCount ? { pageCount: pdfRes.data.pageCount } : {}),
      ...(pdfRes.data?.previewDataUrl ? { previewDataUrl: pdfRes.data.previewDataUrl } : {}),
      ...(Array.isArray(pdfRes.data?.previewPages) && pdfRes.data.previewPages.length > 0
        ? { previewPages: pdfRes.data.previewPages }
        : {}),
      textContent:
        pdfRes.ok && pdfRes.data?.extractedText
          ? pdfRes.data.extractedText
          : pdfRes.error || "PDF 未提取到可选中文本。",
    };
  }

  if (ext === ".docx") {
    const docxRes = await runPythonJson<{ extractedText?: string }>(DOCX_PARSE_SCRIPT, {
      filePath: absPath,
    });
    return {
      name,
      ext,
      sizeBytes: st.size,
      fileKind: "docx",
      textContent:
        docxRes.ok && docxRes.data?.extractedText
          ? docxRes.data.extractedText
          : docxRes.error || "DOCX 未提取到文本内容。",
    };
  }

  const textExts = new Set([
    ".md",
    ".markdown",
    ".tex",
    ".latex",
    ".txt",
    ".json",
    ".jsonl",
    ".ts",
    ".tsx",
    ".js",
    ".jsx",
    ".mjs",
    ".cjs",
    ".py",
    ".css",
    ".scss",
    ".html",
    ".xml",
    ".yaml",
    ".yml",
    ".toml",
    ".csv",
    ".tsv",
    ".sh",
    ".zsh",
    ".sql",
    ".rs",
    ".go",
    ".java",
    ".c",
    ".cpp",
    ".h",
    ".hpp",
  ]);
  if (textExts.has(ext) || ext === "") {
    const buf = readFileSync(absPath);
    if (buf.subarray(0, 4096).includes(0)) {
      return { name, ext, sizeBytes: st.size, fileKind: "binary" };
    }
    const textContent = buf.subarray(0, 200_000).toString("utf8");
    const fileKind =
      ext === ".md" || ext === ".markdown"
        ? "markdown"
        : ext === ".tex" || ext === ".latex"
          ? "latex"
          : "code";
    return {
      name,
      ext,
      sizeBytes: st.size,
      fileKind,
      textContent,
    };
  }

  return { name, ext, sizeBytes: st.size, fileKind: "binary" };
}
