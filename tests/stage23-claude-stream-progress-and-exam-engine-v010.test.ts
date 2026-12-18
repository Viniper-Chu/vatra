import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { after, before, test } from "node:test";
import {
  collectExamWarnings,
  validateExamSections,
  type MathHandoutSectionInput,
} from "../src/backend/exam-validation";
import { compileDualHandout } from "../src/backend/math-doc-engine";
import { executeMathGeneratePlot } from "../src/backend/math-plot-engine";
import { normalizeMathTypography } from "../src/backend/math-typography";
import { runPythonJson } from "../src/backend/python-runner";
import { VATRA_APP_VERSION } from "../src/shared/protocol";

import { requireHost } from "./helpers/host-capabilities";
import { scratchPath } from "./helpers/scratch-dir";
const tmpRoot = scratchPath("test-stage23");

before(() => {
  mkdirSync(tmpRoot, { recursive: true });
});

after(() => {
  rmSync(tmpRoot, { recursive: true, force: true });
});

function walkFiles(dir: string, exts: RegExp, out: string[] = []): string[] {
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, ent.name);
    if (ent.isDirectory()) walkFiles(full, exts, out);
    else if (exts.test(ent.name)) out.push(full);
  }
  return out;
}

test("1. 版本一致性、源码行数与零中点门禁", () => {
  const readSrc = (rel: string) => readFileSync(join(process.cwd(), rel), "utf8");
  const pkg = JSON.parse(readSrc("package.json")) as { version: string };
  assert.equal(pkg.version, "0.0.11");
  assert.equal(VATRA_APP_VERSION, "0.0.11");
  assert.ok(readSrc("scripts/prepare-release.mjs").includes('expectedVersion = "0.0.11"'));

  for (const file of walkFiles(join(process.cwd(), "src"), /\.(?:tsx?|css)$/u)) {
    const content = readFileSync(file, "utf8");
    const lines = content.split("\n").length;
    if (file.endsWith(".css")) {
      assert.ok(lines <= 1500, `${file} exceeds 1500 lines (${lines})`);
    } else {
      assert.ok(lines <= 1250, `${file} exceeds 1250 lines (${lines})`);
    }
    if (file.includes("/src/renderer/")) {
      assert.equal(content.includes("\u00b7"), false, `${file} must not contain U+00B7`);
    }
  }
});

test("2. solid_3d 整数下标 faces、非共线投影择优、矢量化虚线与打印字号", { skip: requireHost("sympy") }, async () => {
  const res = await executeMathGeneratePlot({
    workspaceRoot: tmpRoot,
    args: {
      mode: "solid_3d",
      slug: "q18-repro-pyramid",
      points: [
        { name: "A", x: 0, y: 0, z: 0 },
        { name: "B", x: 2, y: 0, z: 0 },
        { name: "C", x: 2, y: 2, z: 0 },
        { name: "D", x: 0, y: 2, z: 0 },
        { name: "P", x: 0, y: 2, z: 2 },
      ],
      faces: [
        [0, 1, 2, 3],
        [0, 1, 4],
        [1, 2, 4],
        [2, 3, 4],
        [3, 0, 4],
      ],
    },
  });
  assert.equal(res.ok, true, res.output);
  assert.ok(res.svgPath && existsSync(res.svgPath));
  assert.ok(res.pdfPath && existsSync(res.pdfPath));
  assert.ok(res.pngPath && existsSync(res.pngPath));

  const svg = res.svgContent ?? readFileSync(res.svgPath, "utf8");
  const edgeMatches = [...svg.matchAll(/<line\b[^>]*x1="([^"]+)"[^>]*y1="([^"]+)"[^>]*x2="([^"]+)"[^>]*y2="([^"]+)"[^>]*>/gu)];
  assert.equal(edgeMatches.length, 8, `四棱锥应精确绘制 8 条棱，实际 ${edgeMatches.length}`);
  assert.equal(svg.includes("border-radius"), false, "SVG 画布不应带圆角边框");
  assert.match(svg, /font-size="16\.5"/);

  // 检查 P, A, B 三点在屏幕坐标系下严格不共线，且虚线在 PNG / PDF 光栅上确有黑白交替
  const dashedLines = [...svg.matchAll(/<line\b[^>]*x1="([^"]+)"[^>]*y1="([^"]+)"[^>]*x2="([^"]+)"[^>]*y2="([^"]+)"[^>]*stroke-dasharray="([^"]+)"[^>]*\/>/gu)];
  assert.ok(dashedLines.length >= 2, "四棱锥应识别出背面虚线棱");
  const probeLine = dashedLines[0]!;

  const pyCheck = await runPythonJson<{
    ok: boolean;
    pngDark: number;
    pngWhite: number;
    pdfDark: number;
    pdfWhite: number;
    pabArea: number;
  }>(
    `
import sys, json, re, pymupdf
payload = json.load(sys.stdin)
svg = payload["svg"]
pts = {}
for m in re.finditer(r'<circle cx="([^"]+)" cy="([^"]+)" r="2\\.0"[^>]*/>\\s*<text[^>]*>([^<]+)</text>', svg):
    pts[m.group(3).strip()] = (float(m.group(1)), float(m.group(2)))
if not all(k in pts for k in ("P", "A", "B")):
    for m in re.finditer(r'<circle cx="([^"]+)" cy="([^"]+)"[^>]*/>', svg):
        pass
p, a, b = pts["P"], pts["A"], pts["B"]
area = abs((a[0]-p[0])*(b[1]-p[1]) - (a[1]-p[1])*(b[0]-p[0])) * 0.5

def sample_line(doc_path, w_view, h_view, x1, y1, x2, y2):
    doc = pymupdf.open(doc_path)
    page = doc[0]
    pix = page.get_pixmap(dpi=200, alpha=False)
    sx, sy = pix.width / w_view, pix.height / h_view
    dark, white = 0, 0
    for k in range(15, 185):
        t = k / 200.0
        px = min(pix.width - 1, max(0, int((x1 + (x2 - x1) * t) * sx)))
        py = min(pix.height - 1, max(0, int((y1 + (y2 - y1) * t) * sy)))
        # check 3x3 neighborhood across perpendicular jitter for antialiased raster accuracy
        vals = []
        for ox in (-1, 0, 1):
            for oy in (-1, 0, 1):
                nx = min(pix.width - 1, max(0, px + ox))
                ny = min(pix.height - 1, max(0, py + oy))
                r, g, bl = pix.pixel(nx, ny)[:3]
                vals.append(0.299*r + 0.587*g + 0.114*bl)
        lum = min(vals)
        if lum < 130: dark += 1
        if min(vals) > 240: white += 1
    doc.close()
    return dark, white

png_dark, png_white = sample_line(payload["png"], 380.0, 270.0, payload["x1"], payload["y1"], payload["x2"], payload["y2"])
pdf_dark, pdf_white = sample_line(payload["pdf"], 380.0, 270.0, payload["x1"], payload["y1"], payload["x2"], payload["y2"])
print(json.dumps({"ok": True, "pngDark": png_dark, "pngWhite": png_white, "pdfDark": pdf_dark, "pdfWhite": pdf_white, "pabArea": area}))
    `,
    {
      svg,
      png: res.pngPath,
      pdf: res.pdfPath,
      x1: Number(probeLine[1]),
      y1: Number(probeLine[2]),
      x2: Number(probeLine[3]),
      y2: Number(probeLine[4]),
    },
  );
  assert.equal(pyCheck.ok, true, pyCheck.error);
  assert.ok(pyCheck.data!.pabArea > 500, `P, A, B 不应共线，当前面积 ${pyCheck.data!.pabArea}`);
  assert.ok(pyCheck.data!.pngDark > 15 && pyCheck.data!.pngWhite > 15, `PNG 虚线应黑白交替 (${JSON.stringify(pyCheck.data)})`);
  assert.ok(pyCheck.data!.pdfDark > 15 && pyCheck.data!.pdfWhite > 15, `矢量 PDF 虚线应黑白交替 (${JSON.stringify(pyCheck.data)})`);
});

test("3. XeLaTeX 编译期实测选项列宽切换、Page1 无重复页眉、boldsymbol 与双版隔离", { skip: requireHost("sympy", "pymupdf", "xelatex") }, async () => {
  const sections: MathHandoutSectionInput[] = [
    {
      title: "一、选择题",
      questions: [
        {
          type: "single_choice",
          score: 5,
          stem: "短选项应排作一行四列（\u3000\u3000）",
          options: ["$1$", "$2$", "$3$", "$4$"],
          answer: "A",
          analysis: "向量 $\\boldsymbol{a}=(1,2)$ 满足模长为 $\\sqrt{5}$.",
        },
        {
          type: "single_choice",
          score: 5,
          stem: "中长区间并集选项应自动切为两行两列，且纵向间距充足（\u3000\u3000）",
          options: [
            "$(-\\infty, -\\dfrac{1}{2})\\cup(\\dfrac{3}{2}, +\\infty)$",
            "$(-\\infty, -\\dfrac{3}{2}]\\cup[\\dfrac{1}{2}, +\\infty)$",
            "$[-\\dfrac{3}{2}, -\\dfrac{1}{2}]\\cup[\\dfrac{1}{2}, \\dfrac{3}{2}]$",
            "$(-\\dfrac{1}{2}, 0)\\cup(\\dfrac{1}{2}, \\dfrac{\\sqrt{5}+1}{2})$",
          ],
          answer: "B",
          analysis: "直接比较分式取值可得.",
        },
        {
          type: "single_choice",
          score: 5,
          stem: "双行放不下的宽选项必须自动切换为一行一个的四行悬挂排法（\u3000\u3000）",
          options: [
            "当参数 $m>1$ 且 $f(x)$ 在区间 $(0,+\\infty)$ 单调递增",
            "函数在 $(0,1)$ 递减且存在唯一极大值点 $x_0\\in(1,2)$",
            "曲线 $y=f(x)$ 在点 $(1,f(1))$ 处的切线平行于直线 $2x-y=0$",
            "不等式 $f(x)\\ge \\ln x + x^2 - 1$ 对任意正实数 $x$ 恒成立",
          ],
          answer: "C",
          analysis: "综合导数性质判定选项 C 正确.",
        },
      ],
    },
    {
      title: "二、解答题",
      questions: Array.from({ length: 4 }, (_, idx) => ({
        type: "solution" as const,
        score: 15,
        stem:
          idx === 0
            ? `如图，四棱锥 $P-ABCD$ 中，已知底面为正方形。(1) 求证：平面 $PAC\\perp$ 平面 $PBD$；(2) 求体积。`
            : `四棱锥 $P-ABCD$ 中，已知底面为正方形。(1) 求证：平面 $PAC\\perp$ 平面 $PBD$；(2) 求第 ${idx + 1} 题体积。`,
        answer: `(1) 见解析；(2) $V=\\dfrac{${idx + 4}}{3}$`,
        analysis: `(1) 由线面垂直判定可得。(2) 依体积公式算得第 ${idx + 1} 题结果为 $\\dfrac{${idx + 4}}{3}$.`,
        ...(idx === 0 ? { figurePath: "plots/q18-repro-pyramid.svg" } : {}),
        answerLines: 9,
      })),
    },
  ];

  const out = await compileDualHandout({
    workspaceRoot: tmpRoot,
    args: {
      slug: "layout-stage23",
      outputDir: "out",
      title: "2026年高三数学模拟卷",
      examInfo: ["2026年高三数学模拟卷", "命题范围：向量与立体几何"],
      sections,
    },
  });
  assert.equal(out.ok, true, out.output);
  assert.ok(out.docBundle?.studentLeakFree);

  const studentPdf = out.docBundle!.editions.find((e) => e.id === "student")!.pdfPath!;
  const teacherPdf = out.docBundle!.editions.find((e) => e.id === "teacher")!.pdfPath!;
  const studentTex = readFileSync(studentPdf.replace(/\.pdf$/u, ".tex"), "utf8");
  const teacherText = await runPythonJson<{
    ok: boolean;
    hasQuickBox: boolean;
    hasMap: boolean;
    sPageCount: number;
    sPage1TopHeader: boolean;
    sPage2TopHeader: boolean;
    q1Rows: number;
    q2Rows: number;
    q3Rows: number;
  }>(
    `
import sys, json, pymupdf
payload = json.load(sys.stdin)
tdoc = pymupdf.open(payload["teacher"])
ttext = "\\n".join(p.get_text("text") for p in tdoc)
tdoc.close()

sdoc = pymupdf.open(payload["student"])
p1 = sdoc[0]
p1_top = p1.get_text("text", clip=pymupdf.Rect(0, 0, p1.rect.width, 46))
p2_top = sdoc[1].get_text("text", clip=pymupdf.Rect(0, 0, sdoc[1].rect.width, 46)) if len(sdoc) > 1 else ""
words = p1.get_text("words")
def distinct_rows(y_min, y_max, labels):
    ys = []
    for w in words:
        txt = w[4].strip()
        if txt in labels and y_min <= w[1] <= y_max:
            y = round(w[1] / 6.0)
            if y not in ys:
                ys.append(y)
    return len(ys)

# Locate Q1, Q2, Q3 stems by vertical anchor
q_y = {}
for w in words:
    if w[4].startswith("1."): q_y.setdefault(1, w[1])
    elif w[4].startswith("2."): q_y.setdefault(2, w[1])
    elif w[4].startswith("3."): q_y.setdefault(3, w[1])
    elif w[4].startswith("4."): q_y.setdefault(4, w[1])

labels = {"A.", "B.", "C.", "D."}
q1_rows = distinct_rows(q_y[1], q_y[2], labels)
q2_rows = distinct_rows(q_y[2], q_y[3], labels)
q3_rows = distinct_rows(q_y[3], q_y[4], labels)
cnt = len(sdoc)
sdoc.close()
print(json.dumps({
    "ok": True,
    "hasQuickBox": "【客观题答案速查】" in ttext,
    "hasMap": "对应学生版第" in ttext,
    "sPageCount": cnt,
    "sPage1TopHeader": "（学生版）" in p1_top,
    "sPage2TopHeader": "（学生版）" in p2_top if cnt > 1 else True,
    "q1Rows": q1_rows,
    "q2Rows": q2_rows,
    "q3Rows": q3_rows,
}))
    `,
    { student: studentPdf, teacher: teacherPdf },
  );
  assert.equal(teacherText.ok, true, teacherText.error);
  const d = teacherText.data!;
  assert.ok(d.hasQuickBox && d.hasMap);
  assert.ok(d.sPageCount >= 2, "4 道 9 行解答题在学生版应跨越至少 2 页");
  assert.equal(d.sPage1TopHeader, false, "第 1 页不应有顶部重复页眉");
  assert.equal(d.sPage2TopHeader, true, "第 2 页起应显示页眉");
  assert.equal(d.q1Rows, 1, `Q1 短选项应为 1 行 4 列，实际 ${d.q1Rows} 行`);
  assert.equal(d.q2Rows, 2, `Q2 中长选项应为 2 行 2 列，实际 ${d.q2Rows} 行`);
  assert.equal(d.q3Rows, 4, `Q3 宽选项双行放不下必须切为 4 行，实际 ${d.q3Rows} 行`);
  assert.ok(studentTex.includes("$P\\text{-}ABCD$"), "几何连字符应自动规范为 P\\text{-}ABCD");
});

test("4. 排版规则与组卷校验：段中句号归一、行内小问号归一、缺问阻断与选项分布提醒", () => {
  const prose = normalizeMathTypography(
    "已知函数 $f(1)=2$。(1) 求导数；(2) 若成立。则 $x=1$。",
    "text",
  );
  assert.equal(prose.text, "已知函数 $f(1)=2$.（1） 求导数；（2） 若成立.则 $x=1$.");

  const unbalancedSections: MathHandoutSectionInput[] = [
    {
      title: "一、单选题",
      questions: Array.from({ length: 8 }, (_, idx) => ({
        type: "single_choice",
        score: 5,
        stem: `题目 ${idx + 1}`,
        options: ["1", "2", "3", "4"],
        answer: "A",
        analysis: "解得 A",
      })),
    },
    {
      title: "二、多选题",
      questions: Array.from({ length: 3 }, (_, idx) => ({
        type: "multi_choice",
        score: 6,
        stem: `多选 ${idx + 1}`,
        options: ["1", "2", "3", "4"],
        answer: "AB",
        analysis: "解得 AB",
      })),
    },
    {
      title: "三、填空题",
      questions: Array.from({ length: 3 }, (_, idx) => ({
        type: "fill",
        score: 5,
        stem: `填空 ${idx + 1} 为 ____.`,
        answer: "1",
        analysis: "解得 1",
      })),
    },
    {
      title: "四、解答题",
      questions: [13, 15, 15, 17, 17].map((score, idx) => ({
        type: "solution",
        score,
        stem: idx === 4 ? "（1）第一问；（2）第二问。" : `解答 ${idx + 1}`,
        answer: idx === 4 ? "仅给了（2）的结果 $1$" : "见解析",
        analysis: "详细解析。",
      })),
    },
  ];
  const issues = validateExamSections(unbalancedSections, true);
  assert.ok(issues.some((x) => x.includes("缺少第（1）问答案")), `应拦截漏小问答案：${issues.join(";")}`);
  const warnings = collectExamWarnings(unbalancedSections, true);
  assert.ok(warnings.some((w) => w.includes("单选题选项分布失衡")), `应提示单选字母分布失衡：${warnings.join(";")}`);

  // 均衡作答 + 补全小问后应零报错零警告
  const balancedLetters = ["A", "B", "C", "D", "B", "C", "D", "A"];
  unbalancedSections[0]!.questions.forEach((q, idx) => {
    q.answer = balancedLetters[idx]!;
  });
  unbalancedSections[3]!.questions[4]!.answer = "（1）证明略；（2）$1$";
  assert.deepEqual(validateExamSections(unbalancedSections, true), []);
  assert.deepEqual(collectExamWarnings(unbalancedSections, true), []);
});

test("5. v0.0.10 Claude 悬浮进度卡与对话流分层渲染静态契约", () => {
  const readSrc = (rel: string) => readFileSync(join(process.cwd(), rel), "utf8");
  const icons = readSrc("src/renderer/components/Icons.tsx");
  const topbar = readSrc("src/renderer/components/TopbarWorkspaceControl.tsx");
  const wb = readSrc("src/renderer/components/WorkbenchPanel.tsx");
  const pane = readSrc("src/renderer/components/workbench/WorkbenchProgressPane.tsx");
  const stream = readSrc("src/renderer/components/chat/InterleavedTurnStream.tsx");
  const msgList = readSrc("src/renderer/components/chat/AssistantMessageItem.tsx");
  const wbCss = readSrc("src/renderer/styles/04-workbench-plan-ocr.css");
  const streamCss = readSrc("src/renderer/styles/06-turn-review-telemetry.css");

  assert.match(icons, /ClaudeProgressListIcon/);
  assert.match(topbar, /ClaudeProgressListIcon/);
  assert.match(topbar, /aria-label="进度"/);
  assert.match(wb, /data-floating-progress=\{isFloatingProgress \? "true" : "false"\}/);
  assert.match(pane, /v-wb-claude-card/);
  assert.match(pane, /v-wb-claude-divider/);
  assert.equal(pane.includes("v-wb-progress-track"), false);
  assert.equal(pane.includes("v-wb-status-pill"), false);
  assert.match(wbCss, /\.v-workbench\[data-floating-progress="true"\]/);
  assert.match(wbCss, /padding-right:\s*332px/);
  assert.match(stream, /v-interleaved-narration/);
  assert.equal(stream.includes("function TimelineIcon"), false);
  assert.match(msgList, /shortenDisplayPath\(fileItem\.path,\s*workspaceDir\)/);
  assert.match(streamCss, /\.v-tl\s*\{[\s\S]*background:\s*transparent/);
  assert.match(streamCss, /\.v-msg-usage-item\s*\{[\s\S]*opacity:\s*0\.35/);
});
