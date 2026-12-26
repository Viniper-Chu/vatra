/**
 * 最小合法 OOXML DOCX 写入器（math-doc-engine 与 office-doc-tools 共用）。
 * 暴露 wtag(name)、make_para(...) 与 write_docx(out_path, paragraphs)。
 */
export const PY_MINIMAL_DOCX_WRITER = String.raw`
import zipfile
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
`;
