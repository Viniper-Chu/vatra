import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { markdownHasFormula, markdownToSimpleTex } from "../src/backend/office-markdown";
import { executeOfficeDocumentTool } from "../src/backend/office-doc-tools";
import { sanitizeModelTexMath } from "../src/backend/tex-escape";
import { PY_SVG_EXPAND_DASHES } from "../src/backend/svg-dash-py";

test("R3-6: markdownHasFormula 与 markdownToSimpleTex 正确处理 \\[..\\]、\\(..\\)、代码与货币金额", () => {
  assert.equal(markdownHasFormula("普通正文，价格从 $100 降到 $80。"), false);
  assert.equal(markdownHasFormula("代码示例 `f(x) = $a + b$`\n```latex\n$$x^2$$\n```"), false);
  assert.equal(markdownHasFormula("行内公式 \\(a+b=c\\)"), true);
  assert.equal(markdownHasFormula("块级公式 \\[\\int_0^1 x\\,dx\\]"), true);
  assert.equal(markdownHasFormula("行内 $x^2 + 1 = 0$"), true);

  const tex = markdownToSimpleTex(
    "行内 \\(x+1\\) 与\n\\[\n\\frac{a}{b}\n\\]",
    "标题",
    "",
    "Vatra",
  );
  assert.ok(tex.includes("$x+1$"));
  assert.ok(tex.includes("\\frac{a}{b}"));
  assert.ok(tex.includes("\\IfFontExistsTF{Songti SC}{\\setCJKmainfont{Songti SC}}{}"));

  // 裸 # 转义为 \#，已有 \# 保持不重复转义
  assert.equal(sanitizeModelTexMath("a # b \\# c % comment"), "a \\# b \\# c \\% comment");

  // SVG 虚线展开正则支持科学计数法
  assert.ok(PY_SVG_EXPAND_DASHES.includes("[eE][-+]?\\d+"));
});

test("R3-6: render_pdf_pages 遇到残缺页码区间如 '1-' 不抛出 ValueError", async () => {
  const dir = mkdtempSync(join(tmpdir(), "vatra-r3-6-"));
  try {
    const pdfPath = join(dir, "sample.pdf");
    const created = await executeOfficeDocumentTool({
      workspaceRoot: dir,
      args: { action: "create_pdf", title: "页码边界测试", content: "测试内容", outputPath: "sample.pdf" },
      signal: new AbortController().signal,
    });
    assert.equal(created.ok, true);
    writeFileSync(join(dir, "dummy.txt"), "ok");
    const rendered = await executeOfficeDocumentTool({
      workspaceRoot: dir,
      args: { action: "render_pdf_pages", filePath: pdfPath, pages: "1-,-2,abc,1" },
      signal: new AbortController().signal,
    });
    assert.equal(rendered.ok, true, rendered.output);
    assert.equal(rendered.docBundle?.editions[0]?.pagePreviews?.length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
