import assert from "node:assert/strict";
import test from "node:test";
import { sanitizeModelTexMath } from "../src/backend/tex-escape";
import { markdownToSimpleTex } from "../src/backend/office-markdown";
import { markdownMathToLatex } from "../src/backend/math-handout-tex";

test("模型数学片段白名单：常用数学命令原样保留", () => {
  for (const m of [
    "$\\frac{1}{2}+\\sqrt{x^2+1}\\le\\dfrac{\\pi}{3}$",
    "$$\\begin{cases} x+y=1 \\\\ x-y=0 \\end{cases}$$",
    "$\\overrightarrow{AB}\\cdot\\overrightarrow{AC}=0,\\ \\angle A=90^\\circ$",
    "$\\left(\\mathbb{R}\\setminus\\{0\\}\\right)\\,\\text{且}\\; f'(x)>0$",
    "\\(a_n\\)",
  ]) {
    assert.equal(sanitizeModelTexMath(m), m, m);
  }
});

test("模型数学片段白名单：文件嵌入原语与间接拼名一律降级为可见文本（第二十七次审计载荷）", () => {
  for (const payload of [
    '$\\hbox{\\XeTeXpdffile "/Users/u/Documents/tax.pdf" page 1}$',
    '$\\XeTeXpicfile "/Users/u/Desktop/s.png"$',
    "$\\input{/Users/u/.ssh/id_rsa}$",
    "$\\special{pdf:image /etc/x}$",
    "$\\csname XeTeXpicfile\\endcsname$",
    "$\\begin{XeTeXpicfile}\\end{XeTeXpicfile}$",
    "$\\scantokens{x}\\UseName{x}\\catcode`\\@=11$",
    "$^^5cinput$",
  ]) {
    const out = sanitizeModelTexMath(payload);
    assert.doesNotMatch(out, /\\(?:XeTeX\w+|input|special|csname|scantokens|UseName|catcode)\b|\\begin\{XeTeX/u, out);
    assert.doesNotMatch(out, /\^\^/u, out);
  }
});

test("create_pdf 与讲义的公式都经白名单；代码块不能提前结束 verbatim", () => {
  const tex = markdownToSimpleTex("见 $\\XeTeXpdffile \"/a.pdf\"$\n\n```\n\\end{verbatim}\n\\input{/etc/passwd}\n```", "t", "", "");
  assert.doesNotMatch(tex, /\\XeTeXpdffile/u);
  assert.equal((tex.match(/\\end\{verbatim\}/gu) ?? []).length, 1);
  const handout = markdownMathToLatex("求 $\\XeTeXpicfile \"/b.png\"$ 与 $$\\input{/c}$$");
  assert.doesNotMatch(handout, /\\XeTeXpicfile|\\input\{/u);
});

test("定界符与注释边界：任何拼法都只产生已转义正文或白名单命令", () => {
  const danger = /\\(?:XeTeX\w+|input|special|openin|csname|scantokens|UseName|font|catcode|read|immediate|write)\b/u;
  const payloads = [
    "$a\\$ \\XeTeXpdffile \"/x.pdf\"$",
    "$a % $ \\XeTeXpicfile \"/x.png\"",
    "$\\text{$} \\input{/etc/passwd} {$}$",
    "$\\begin{array}{>{\\XeTeXpicfile \"/x\"}c} 1 \\end{array}$",
    "$\\operatorname{XeTeXpdffile}\\hspace{\\XeTeXpicfile}\\mbox{\\input{/x}}$",
    "$$ \\\\ $$ \\special{x}",
    "# 标题 $\\input{/a}$\n- 列表 $\\XeTeXpdffile \"/b\"$\n> 引用 \\input{/c}\n| $\\special{d}$ | x |",
  ];
  for (const md of payloads) {
    const tex = markdownToSimpleTex(md, "\\input{/t}", "\\XeTeXpicfile", "$\\special{a}$");
    const body = tex; // 含导言区：标题 / 副标题 / 作者同样不得注入
    assert.doesNotMatch(body, danger, `${md}\n---\n${body}`);
    const handout = markdownMathToLatex(md);
    assert.doesNotMatch(handout, danger, `${md}\n---\n${handout}`);
  }
  assert.equal(sanitizeModelTexMath("$50\\%$"), "$50\\%$");
  assert.equal(sanitizeModelTexMath("$50%$"), "$50\\%$");
});
