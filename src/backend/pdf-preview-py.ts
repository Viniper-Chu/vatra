/**
 * PDF 页面预览图的唯一渲染规则（Python 源码，嵌入各 pymupdf 工作脚本）：不透明白底 PNG，编码为 data URL。
 * 各脚本只决定渲染哪些页、用什么 dpi，以及是否另存文件。
 */
export const PY_PDF_PAGE_PREVIEW = `
import base64 as _preview_b64

def pixmap_data_url(pix):
    return "data:image/png;base64," + _preview_b64.b64encode(pix.tobytes("png")).decode("ascii")

def render_page_pixmap(page, dpi=150):
    return page.get_pixmap(dpi=dpi, alpha=False)

def page_preview_data_url(page, dpi=150):
    return pixmap_data_url(render_page_pixmap(page, dpi))
`;
