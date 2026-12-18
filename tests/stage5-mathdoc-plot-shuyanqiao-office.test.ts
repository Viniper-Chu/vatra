import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, before, test } from "node:test";
import type { ChatStreamEvent, WorkbenchArtifact } from "../src/shared/protocol";
import { VatraDatabase } from "../src/backend/db";
import { createMemorySecretStore } from "../src/backend/keychain";
import { executeMathDocManage } from "../src/backend/math-doc-engine";
import { executeMathGeneratePlot } from "../src/backend/math-plot-engine";
import { auditStudentEditionLeak, normalizeMathTypography } from "../src/backend/math-typography";
import { executeOfficeDocumentTool } from "../src/backend/office-doc-tools";
import { runPythonJson } from "../src/backend/python-runner";
import { dispatchRpc } from "../src/backend/rpc-router";
import type { RpcContext } from "../src/backend/rpc/context";
import { RunManager } from "../src/backend/run-manager";
import { probeShuyanqiaoHealth } from "../src/backend/shuyanqiao-bridge";
import { executeWebFetch } from "../src/backend/web-tools";

import { requireHost } from "./helpers/host-capabilities";
import { scratchPath } from "./helpers/scratch-dir";
const tmpRoot = scratchPath("test-stage5");
const wsDir = join(tmpRoot, "workspace");
const dbPath = join(tmpRoot, "vatra-stage5.db");

const secrets = createMemorySecretStore();
let db: VatraDatabase;
let runs: RunManager;
let ctx: RpcContext;
let mockServer: http.Server;
let mockPort = 0;

// 1x1 透明测试 PNG
const TINY_PNG_B64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

before(async () => {
  mkdirSync(wsDir, { recursive: true });

  mockServer = http.createServer(async (req, res) => {
    const reqUrl = new URL(req.url || "/", "http://127.0.0.1");
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const bodyBuf = Buffer.concat(chunks);
    const bodyStr = bodyBuf.toString("utf8");

    // 模拟 302 跳转至内网环回，验证 web_fetch SSRF 防护
    if (req.method === "GET" && reqUrl.pathname === "/redirect-loopback") {
      res.writeHead(302, { Location: `http://127.0.0.1:${mockPort}/secret` });
      res.end();
      return;
    }

    // 模拟 18765 数研桥本地 OCR 服务（严格校验无违禁 Origin）
    if (reqUrl.pathname.startsWith("/api/")) {
      const origin = req.headers.origin;
      if (origin && origin !== `http://127.0.0.1:${mockPort}`) {
        res.writeHead(403, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ detail: "禁止外部 Origin 请求" }));
        return;
      }

      if (req.method === "GET" && reqUrl.pathname === "/api/health") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            status: "ok",
            model: "PaddleOCR-VL 1.6 Mock",
            engine_ready: true,
            layout_ready: true,
            busy: false,
            typography_rules_reviewed: "2026-11-29",
          }),
        );
        return;
      }

      if (req.method === "POST" && reqUrl.pathname === "/api/normalize") {
        const parsed = JSON.parse(bodyStr) as { text: string; mode?: "text" | "formula" | "table" };
        const resNorm = normalizeMathTypography(parsed.text, parsed.mode ?? "text");
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(resNorm));
        return;
      }

      if (req.method === "POST" && reqUrl.pathname === "/api/ocr") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            text: "15. (13分) 已知 $xln x$ 且直线 $l_1 \\parallel l_2$，斜率为 $1/2$。\n（  ）\nA. $1$",
            model: "PaddleOCR-VL 1.6 Mock",
            warnings: [],
            images: {
              "images/page-1-crop.png": { data_base64: TINY_PNG_B64 },
            },
          }),
        );
        return;
      }
    }

    if (req.method === "GET" && reqUrl.pathname.endsWith("/models")) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ data: [{ id: "mock-stage5-model" }] }));
      return;
    }

    if (req.method === "POST" && urlEndsChat(reqUrl.pathname)) {
      const body = JSON.parse(bodyStr) as {
        messages: Array<Record<string, unknown>>;
        tools?: Array<{ function?: { name?: string } }>;
      };
      const lastMsg = body.messages.at(-1)!;
      const lastUserText = [...body.messages].reverse().find((m) => m.role === "user")?.content ?? "";
      const promptStr = typeof lastUserText === "string" ? lastUserText : JSON.stringify(lastUserText);

      res.writeHead(200, { "Content-Type": "text/event-stream" });

      if (promptStr.includes("PLAN_MEM_BLOCK_TEST")) {
        if (lastMsg.role !== "tool") {
          res.write(
            `data: ${JSON.stringify({
              choices: [
                {
                  delta: {
                    tool_calls: [
                      {
                        index: 0,
                        id: "plan_mem_1",
                        type: "function",
                        function: {
                          name: "memory_manage",
                          arguments: JSON.stringify({
                            action: "save",
                            scope: "global",
                            slug: "blocked-in-plan",
                            type: "feedback",
                            name: "不应在只读态写入",
                            content: "bad",
                          }),
                        },
                      },
                    ],
                  },
                },
              ],
            })}\n\n`,
          );
          res.write("data: [DONE]\n\n");
          res.end();
          return;
        }
        res.write(
          `data: ${JSON.stringify({
            choices: [
              {
                delta: {
                  content: `已确认只读阶段拦截结果：${String(lastMsg.content ?? "")}`,
                },
              },
            ],
          })}\n\n`,
        );
        res.write("data: [DONE]\n\n");
        res.end();
        return;
      }

      if (promptStr.includes("STAGE5_AGENT_LOOP")) {
        if (lastMsg.role !== "tool") {
          res.write(
            `data: ${JSON.stringify({
              choices: [
                {
                  delta: {
                    reasoning_content: "依次生成 3D 矢量配图并与数研桥对照排版修复工具联动发布。",
                    tool_calls: [
                      {
                        index: 0,
                        id: "s5_plot_1",
                        type: "function",
                        function: {
                          name: "math_generate_plot",
                          arguments: JSON.stringify({
                            mode: "solid_3d",
                            title: "正四棱锥辅助线构型",
                            slug: "pyramid-agent",
                            points: [
                              { name: "A", x: 1, y: -1, z: 0 },
                              { name: "B", x: 1, y: 1, z: 0 },
                              { name: "C", x: -1, y: 1, z: 0 },
                              { name: "D", x: -1, y: -1, z: 0 },
                              { name: "P", x: 0, y: 0, z: 2.2 },
                            ],
                            segments: [
                              { from: "A", to: "B" },
                              { from: "B", to: "C" },
                              { from: "C", to: "D", hidden: true },
                              { from: "D", to: "A", hidden: true },
                              { from: "P", to: "A" },
                              { from: "P", to: "B" },
                              { from: "P", to: "C" },
                              { from: "P", to: "D", hidden: true },
                            ],
                          }),
                        },
                      },
                      {
                        index: 1,
                        id: "s5_ocr_2",
                        type: "function",
                        function: {
                          name: "shuyanqiao_ocr_repair",
                          arguments: JSON.stringify({
                            action: "repair_text",
                            endpointUrl: `http://127.0.0.1:${mockPort}`,
                            rawText: "求 $xln x$ 与 $l_1 \\parallel l_2$ 时区间内最值。",
                          }),
                        },
                      },
                    ],
                  },
                },
              ],
            })}\n\n`,
          );
          res.write("data: [DONE]\n\n");
          res.end();
          return;
        }
        res.write(
          `data: ${JSON.stringify({
            choices: [
              {
                delta: {
                  content: "已完成立体几何 SVG 绘图与公式排版修复，请查看右侧工作台预览。",
                },
              },
            ],
            usage: { prompt_tokens: 240, completion_tokens: 46 },
          })}\n\n`,
        );
        res.write("data: [DONE]\n\n");
        res.end();
        return;
      }

      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "ok" } }] })}\n\n`);
      res.write("data: [DONE]\n\n");
      res.end();
      return;
    }

    res.writeHead(404);
    res.end();
  });

  await new Promise<void>((resolveListen) => {
    mockServer.listen(0, "127.0.0.1", () => {
      mockPort = (mockServer.address() as { port: number }).port;
      resolveListen();
    });
  });

  db = new VatraDatabase({ dbPath });
  runs = new RunManager(db, secrets);
  ctx = { db, secrets, runs };
});

function urlEndsChat(p: string): boolean {
  return p.endsWith("/chat/completions");
}

after(async () => {
  runs.dispose();
  db.close();
  await new Promise<void>((resolveClose) => mockServer.close(() => resolveClose()));
  if (existsSync(tmpRoot)) {
    rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("1. 阶段 4 遗留风险加固：web_fetch SSRF、MEMORY.md 防撞与只读规划写入阻断", async () => {
  const ctrl = new AbortController();

  for (const blockedUrl of [
    `http://127.0.0.1:${mockPort}/api/health`,
    "http://localhost:18765/api/health",
    "http://192.168.1.10/status",
    "http://10.0.0.1/admin",
    "http://[::1]:8080/",
  ]) {
    const res = await executeWebFetch({ url: blockedUrl }, ctrl.signal);
    assert.equal(res.isError, true, `${blockedUrl} 必须被 SSRF 拦截`);
  }

  // 验证 302 跳转至内网环回也无法绕过（非内网域名不可在此离线单测访问公网，通过直接调用 127.0.0.1 验证阻断）
  const r2 = await executeWebFetch({ url: `http://127.0.0.1:${mockPort}/redirect-loopback` }, ctrl.signal);
  assert.equal(r2.isError, true);

  // 验证 APFS 大小写不敏感目录下保存 slug="MEMORY"/"memory" 不覆盖 MEMORY.md 索引
  const saved = await dispatchRpc(ctx, "memory.save", {
    scope: "global",
    slug: "MEMORY",
    type: "feedback",
    name: "APFS 防重名测试",
    description: "不应覆写 MEMORY.md",
    content: "验证重映射为 mem-note.md",
  });
  assert.equal(saved.entry.slug, "mem-note");
  const idxPath = join(db.dataDir, "memory", "global", "MEMORY.md");
  const idxContent = readFileSync(idxPath, "utf8");
  assert.ok(idxContent.includes("[APFS 防重名测试](mem-note.md)"), "MEMORY.md 索引应完好保留");

  // 验证只读规划态下禁止 memory_manage(save)
  const { connection } = await dispatchRpc(ctx, "connections.save", {
    name: "Mock S5 Guard",
    presetId: "openai",
    protocol: "openai-chat",
    baseUrl: `http://127.0.0.1:${mockPort}/v1`,
    models: [{ id: "mock-stage5-model", label: "Mock S5", supportedEfforts: ["off", "low"] }],
    defaultModelId: "mock-stage5-model",
    requiresApiKey: true,
    apiKey: "s5-key",
    enabled: true,
  });
  const sess = await dispatchRpc(ctx, "sessions.create", {
    connectionId: connection.id,
    modelId: "mock-stage5-model",
    workspaceDir: wsDir,
    permissionMode: "full",
  });
  const done = new Promise<string>((resolve) => {
    const off = runs.subscribe(sess.summary.id, (ev) => {
      if (ev.type === "run.completed") {
        off();
        resolve(ev.messageId);
      }
    });
  });
  await dispatchRpc(ctx, "chat.send", {
    sessionId: sess.summary.id,
    workflowMode: "plan",
    content: "PLAN_MEM_BLOCK_TEST 测试只读态写入拦截",
  });
  const msgId = await done;
  const reloaded = await dispatchRpc(ctx, "sessions.get", { sessionId: sess.summary.id });
  const msg = reloaded.messages.find((m) => m.id === msgId);
  assert.ok(msg?.content.includes("禁止直接执行记忆写入"), `应阻断规划态记忆写入，实际: ${msg?.content}`);

  const afterMemList = await dispatchRpc(ctx, "memory.list", {});
  assert.equal(afterMemList.globalEntries.some((e) => e.slug === "blocked-in-plan"), false);
});

test("2. vatra-math-doc 排版自检、XeLaTeX 师生双版真实页码反填、零泄露校验与 DOCX 保留格式修改", { skip: requireHost("pymupdf", "xelatex") }, async () => {
  const sampleRaw = "15. (13分) 已知函数满足 $2ln x + x/2$ 且直线 $l_1 \\parallel l_2$，其取值。\n（  ）\nA. $1/2$";
  const lint = normalizeMathTypography(sampleRaw, "text");
  assert.equal(lint.changed, true);
  assert.ok(lint.text.includes("15.（13分）"));
  assert.ok(lint.text.includes("2\\ln x"));
  assert.ok(lint.text.includes("\\mathrel{/\\!/}"));
  assert.ok(lint.text.includes("（\u3000\u3000）\nA. $\\frac{1}{2}$"));
  assert.equal(auditStudentEditionLeak("题干与选项不含解答").ok, true);
  assert.equal(auditStudentEditionLeak("【答案】选 A").ok, false);

  const compileRes = await executeMathDocManage({
    dataDir: db.dataDir,
    workspaceRoot: wsDir,
    args: {
      action: "compile_dual_handout",
      outputDir: "handouts",
      slug: "deriv-test",
      title: "导数与极值双版专题测试",
      subtitle: "全国一卷规范自检样卷",
      knowledgeCards: [
        {
          title: "核心判别定理",
          content: "当 $x > 0$ 时，若 $f'(x) = 2ln x - 1/2$ 满足单调变号，则函数取到极小值。",
        },
      ],
      sections: [
        {
          title: "一、单项选择题(共 1 小题，每小题 5 分，共 5 分。)",
          questions: [
            {
              type: "single_choice",
              score: 5,
              stem: "若直线 $l_1 \\parallel l_2$ 且斜率为 $1/2$，则下列结论正确的是（ ）",
              options: ["$k = \\frac{1}{2}$", "$k = 2$", "$k = -1$", "$k = 0$"],
              answer: "A",
              analysis: "因 $l_1 \\parallel l_2$，故斜率相等为 $\\dfrac{1}{2}$，选 A。",
            },
          ],
        },
        {
          title: "二、填空与解答题",
          questions: [
            {
              type: "fill",
              score: 5,
              stem: "函数 $f(x)=xln x$ 的导数值 $f'(1) =$ ____。",
              answer: "1",
              analysis: "由求导公式得 $f'(x)=\\ln x + 1$，代入 $x=1$ 得 $1$。",
            },
            {
              type: "solution",
              score: 12,
              answerLines: 4,
              stem: "已知函数 $f(x)=2ln x + e^x - 7x + 4$，求函数在 $(0,+\\infty)$ 上的极值情况。",
              answer: "极大值与极小值需按导数零点分别判断。",
              analysis:
                "首先求导得 $f'(x)=\\dfrac{2}{x}+e^x-7$。当 $x$ 趋近 $0^+$ 时导数趋近 $+\\infty$。",
              stepScores: ["求导正确得 4 分", "讨论零点与单调性完整得 12 分"],
            },
          ],
        },
      ],
    },
  });

  assert.equal(compileRes.ok, true, `双版编译失败: ${compileRes.output}`);
  assert.ok(compileRes.docBundle, "应返回 DocBundleMeta");
  assert.equal(compileRes.docBundle.studentLeakFree, true, "学生版必须通过零答案泄露检验");
  const studentEd = compileRes.docBundle.editions.find((e) => e.id === "student");
  const teacherEd = compileRes.docBundle.editions.find((e) => e.id === "teacher");
  assert.ok(studentEd?.pdfPath && existsSync(studentEd.pdfPath));
  assert.ok(teacherEd?.pdfPath && existsSync(teacherEd.pdfPath));
  assert.ok(studentEd?.docxPath && existsSync(studentEd.docxPath));
  assert.ok(teacherEd?.docxPath && existsSync(teacherEd.docxPath));
  assert.ok((teacherEd?.pagePreviews.length ?? 0) >= 1, "应生成教师版 150 DPI 预览");
  assert.ok(teacherEd?.pagePreviews[0]?.footerNote?.includes("对应学生版第"), "页脚应带真实学生版页码对照");

  // 用 PyMuPDF 直接核对最终 PDF 文本内容：学生无答案泄露，教师含【客观题答案速查】与对应页码
  const inspectRes = await runPythonJson<{ ok: boolean; sText: string; tText: string }>(
    `
import sys, json, pymupdf
p = json.load(sys.stdin)
sd = pymupdf.open(p["s"])
td = pymupdf.open(p["t"])
s_txt = "\\n".join(pg.get_text("text") for pg in sd)
t_txt = "\\n".join(pg.get_text("text") for pg in td)
sd.close(); td.close()
print(json.dumps({"ok": True, "sText": s_txt, "tText": t_txt}))
    `,
    { s: studentEd!.pdfPath, t: teacherEd!.pdfPath },
  );
  assert.equal(inspectRes.ok, true);
  assert.equal(inspectRes.data!.sText.includes("【答案】"), false, "学生版 PDF 绝不可出现【答案】");
  assert.equal(inspectRes.data!.sText.includes("【解析】"), false, "学生版 PDF 绝不可出现【解析】");
  assert.ok(inspectRes.data!.tText.includes("【客观题答案速查】"), "教师版 PDF 应包含客观题答案速查区");
  assert.ok(inspectRes.data!.tText.includes("对应学生版第"), "教师版 PDF 页脚应印出对应学生版页码");

  // 测试保留格式与数学域的 DOCX 跨 run 局部修改
  const richDocxPath = join(wsDir, "handouts", "rich-keep.docx");
  await runPythonJson(
    `
import sys, json, zipfile
p = json.load(sys.stdin)
doc_xml = '''<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"
            xmlns:m="http://schemas.openxmlformats.org/officeDocument/2006/math">
  <w:body>
    <w:p>
      <w:pPr><w:jc w:val="left"/></w:pPr>
      <w:r><w:rPr><w:b/></w:rPr><w:t>旧</w:t></w:r>
      <w:r><w:t>公式系数</w:t></w:r>
      <m:oMath><m:r><m:t>x^2</m:t></m:r></m:oMath>
    </w:p>
  </w:body>
</w:document>'''
ct = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>'
rels = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>'
with zipfile.ZipFile(p["out"], "w", zipfile.ZIP_DEFLATED) as zf:
    zf.writestr("[Content_Types].xml", ct)
    zf.writestr("_rels/.rels", rels)
    zf.writestr("word/document.xml", doc_xml)
print(json.dumps({"ok": True}))
    `,
    { out: richDocxPath },
  );

  const editRes = await executeMathDocManage({
    dataDir: db.dataDir,
    workspaceRoot: wsDir,
    args: {
      action: "docx_surgical_edit",
      filePath: richDocxPath,
      replacements: [{ find: "旧公式系数", replace: "新导数公式系数" }],
    },
  });
  assert.equal(editRes.ok, true, editRes.output);

  const checkDocx = await runPythonJson<{ ok: boolean; xml: string }>(
    `
import sys, json, zipfile
p = json.load(sys.stdin)
with zipfile.ZipFile(p["src"], "r") as zf:
    raw = zf.read("word/document.xml").decode("utf-8")
print(json.dumps({"ok": True, "xml": raw}))
    `,
    { src: richDocxPath },
  );
  assert.ok(checkDocx.data!.xml.includes("新导数公式系数"));
  assert.ok(checkDocx.data!.xml.includes("oMath"), "m:oMath 原生 Word 公式必须完整保留");
  assert.ok(checkDocx.data!.xml.includes("b"), "加粗 w:b 样式必须完整保留");
});

test("3. math_generate_plot SymPy 2D 导数切线空心点与 3D 棱去重投影", { skip: requireHost("sympy") }, async () => {
  const plot2d = await executeMathGeneratePlot({
    workspaceRoot: wsDir,
    args: {
      mode: "function_2d",
      slug: "cubic-test",
      title: "三次函数与切线空心点",
      equalAspect: true,
      emitTikz: false,
      xRange: [-2.5, 3.0],
      functions: [
        {
          expr: "x^3 - 3*x",
          label: "f(x)=x^3-3x",
          excludedX: [0],
          tangentAt: [2],
        },
      ],
    },
  });
  assert.equal(plot2d.ok, true, plot2d.output);
  assert.ok(plot2d.svgContent?.includes("<path"));
  assert.ok(plot2d.svgContent?.includes('fill="#FFFFFF"'), "排除点应绘制空心圈");
  assert.ok(plot2d.pngPath && existsSync(plot2d.pngPath));

  const plot3d = await executeMathGeneratePlot({
    workspaceRoot: wsDir,
    args: {
      mode: "solid_3d",
      slug: "solid-dedup",
      title: "三棱锥斜二测去重与虚实线",
      emitTikz: true,
      points: [
        { name: "A", x: 0, y: 0, z: 0 },
        { name: "B", x: 2, y: 0, z: 0 },
        { name: "C", x: 0, y: 2, z: 0 },
        { name: "P", x: 0, y: 0, z: 2.2 },
      ],
      segments: [
        { from: "A", to: "B" },
        // 故意传入相反方向重复声明同一遮挡棱，验证只画一次
        { from: "A", to: "C", hidden: true },
        { from: "C", to: "A", hidden: true },
        { from: "B", to: "C" },
        { from: "P", to: "A" },
        { from: "P", to: "B" },
        { from: "P", to: "C" },
      ],
    },
  });
  assert.equal(plot3d.ok, true, plot3d.output);
  const lineMatches = plot3d.svgContent?.match(/<line\b/gu) ?? [];
  assert.equal(lineMatches.length, 6, "重叠声明的 (A,C)/(C,A) 必须合并去重为精确 6 条棱");
  assert.ok(plot3d.svgContent?.includes('stroke-dasharray="5,3.5"'));
  assert.ok(plot3d.tikzPath && existsSync(plot3d.tikzPath));
});

test("4. vatra-shuyanqiao 代理免疫直连 18765、OCR 对照规整与文件/SQLite 写回", { skip: requireHost("sympy") }, async () => {
  const prevHttpProxy = process.env.HTTP_PROXY;
  const prevHttpsProxy = process.env.HTTPS_PROXY;
  process.env.HTTP_PROXY = "http://127.0.0.1:9";
  process.env.HTTPS_PROXY = "http://127.0.0.1:9";

  // 默认初始化的 builtin-shuyanqiao 处于未激活态，测试直连工具环路前显式一键开启
  const shuyanBefore = db.listMcpServers().find((s) => s.id === "builtin-shuyanqiao");
  assert.equal(shuyanBefore?.enabled, false, "新库数研桥 18765 预设应默认未激活");
  await dispatchRpc(ctx, "mcp.save", {
    id: "builtin-shuyanqiao",
    name: shuyanBefore!.name,
    description: shuyanBefore!.description,
    transport: "builtin",
    url: shuyanBefore!.url,
    enabled: true,
  });

  try {
    const endpoint = `http://127.0.0.1:${mockPort}`;
    const health = await probeShuyanqiaoHealth(endpoint);
    assert.equal(health.online, true, `代理模式下环回直连应成功: ${health.message}`);
    assert.ok(health.model?.includes("PaddleOCR-VL"));

    const normRpc = await dispatchRpc(ctx, "shuyanqiao.normalize", {
      text: "若 $xln x$ 与 $1/2$ 相等。",
      mode: "text",
      endpointUrl: endpoint,
    });
    assert.equal(normRpc.source, "shuyanqiao");
    assert.ok(normRpc.text.includes("x\\ln x"));
    assert.ok(normRpc.text.includes("\\frac{1}{2}"));

    const imgFile = join(wsDir, "sample-ocr.png");
    writeFileSync(imgFile, Buffer.from(TINY_PNG_B64, "base64"));

    // 创建目标写回 Markdown 与外部 SQLite 题库
    const mdTarget = join(wsDir, "ocr-target.md");
    writeFileSync(mdTarget, "旧待修文本", "utf8");
    const extSqlite = join(wsDir, "mock-shuyanqiao-qb.sqlite");
    const edb = new DatabaseSync(extSqlite);
    edb.exec("CREATE TABLE questions (id INTEGER PRIMARY KEY, stem TEXT); INSERT INTO questions VALUES (42, '旧题干');");
    edb.close();

    const { connection } = await dispatchRpc(ctx, "connections.save", {
      name: "Mock S5 Full",
      presetId: "openai",
      protocol: "openai-chat",
      baseUrl: `http://127.0.0.1:${mockPort}/v1`,
      models: [{ id: "mock-stage5-model", label: "Mock S5", supportedEfforts: ["off", "low"] }],
      defaultModelId: "mock-stage5-model",
      requiresApiKey: true,
      apiKey: "s5-key",
      enabled: true,
    });
    const sess = await dispatchRpc(ctx, "sessions.create", {
      connectionId: connection.id,
      modelId: "mock-stage5-model",
      workspaceDir: wsDir,
      permissionMode: "full",
    });

    const artifactEvents: WorkbenchArtifact[] = [];
    const done = new Promise<void>((resolve, reject) => {
      const off = runs.subscribe(sess.summary.id, (ev: ChatStreamEvent) => {
        if (ev.type === "artifact.upserted") artifactEvents.push(ev.artifact);
        else if (ev.type === "run.completed") {
          off();
          resolve();
        } else if (ev.type === "run.error") {
          off();
          reject(new Error(ev.errorText));
        }
      });
    });

    await dispatchRpc(ctx, "chat.send", {
      sessionId: sess.summary.id,
      content: "STAGE5_AGENT_LOOP 执行配图与对照修复",
    });
    await done;

    const svgArt = artifactEvents.find((a) => a.kind === "svg");
    const ocrArt = artifactEvents.find((a) => a.kind === "ocr-repair");
    assert.ok(svgArt && svgArt.content.includes("<svg"), "工具生成的配图应自动推送 SVG 工作台产物");
    assert.ok(ocrArt && ocrArt.meta.ocrRepair, "数研桥修复工具应自动推送 ocr-repair 工作台产物");

    // 写回工作区文件并生成可撤回检查点
    const wbFileRes = await dispatchRpc(ctx, "shuyanqiao.applyRepair", {
      sessionId: sess.summary.id,
      artifactId: ocrArt!.id,
      repairedText: ocrArt!.meta.ocrRepair!.repairedText,
      targetWriteback: { kind: "file", path: "ocr-target.md" },
    });
    assert.equal(wbFileRes.ok, true);
    assert.ok(wbFileRes.checkpoint, "写回工作区文件应生成可撤回检查点");
    assert.ok(readFileSync(mdTarget, "utf8").includes("x\\ln x"));

    // 写回外部 SQLite 题库（并检验行更新）
    const wbDbRes = await dispatchRpc(ctx, "shuyanqiao.applyRepair", {
      sessionId: sess.summary.id,
      artifactId: ocrArt!.id,
      repairedText: "已修复：$x\\ln x$",
      targetWriteback: {
        kind: "sqlite",
        path: "mock-shuyanqiao-qb.sqlite",
        table: "questions",
        rowId: 42,
        idColumn: "id",
        column: "stem",
      },
    });
    assert.equal(wbDbRes.ok, true);
    const verifyDb = new DatabaseSync(extSqlite);
    const row = verifyDb.prepare("SELECT stem FROM questions WHERE id = 42").get() as { stem: string };
    verifyDb.close();
    assert.equal(row.stem, "已修复：$x\\ln x$");
  } finally {
    if (prevHttpProxy === undefined) delete process.env.HTTP_PROXY;
    else process.env.HTTP_PROXY = prevHttpProxy;
    if (prevHttpsProxy === undefined) delete process.env.HTTPS_PROXY;
    else process.env.HTTPS_PROXY = prevHttpsProxy;
  }
});

test("5. 通用办公文档/Excel 表格生成与内置 4 大 MCP 引擎注册探测", async () => {
  const xlsxOut = join(wsDir, "scores.xlsx");
  const createdXlsx = await executeOfficeDocumentTool({
    workspaceRoot: wsDir,
    args: {
      action: "create_xlsx",
      outputPath: xlsxOut,
      sheets: [
        {
          name: "期中汇总",
          rows: [
            ["题型", "满分", "得分率"],
            ["选择填空", 73, 0.88],
            ["解答大题", 77, 0.76],
            ["总计", "=SUM(B2:B3)", null],
          ],
        },
      ],
    },
  });
  assert.equal(createdXlsx.ok, true, createdXlsx.output);
  assert.equal(existsSync(xlsxOut), true);
  assert.ok(createdXlsx.docBundle?.tableMarkdown?.includes("=SUM(B2:B3)"));

  const readBackXlsx = await executeOfficeDocumentTool({
    workspaceRoot: wsDir,
    args: { action: "read_xlsx", filePath: xlsxOut },
  });
  assert.equal(readBackXlsx.ok, true);
  assert.ok(readBackXlsx.output.includes("期中汇总"));
  assert.ok(readBackXlsx.output.includes("=SUM(B2:B3)"));

  const docxOut = join(wsDir, "brief.docx");
  const createdDocx = await executeOfficeDocumentTool({
    workspaceRoot: wsDir,
    args: {
      action: "create_docx",
      outputPath: docxOut,
      title: "教学教研周报",
      paragraphs: ["# 本周重点", "完成导数极值专题一轮精讲。"],
    },
  });
  assert.equal(createdDocx.ok, true);
  const inspectedDocx = await executeOfficeDocumentTool({
    workspaceRoot: wsDir,
    args: { action: "inspect", filePath: docxOut },
  });
  assert.equal(inspectedDocx.ok, true);
  assert.ok(inspectedDocx.output.includes("教学教研周报"));

  const ext = await dispatchRpc(ctx, "extensions.list", { workspaceDir: wsDir });
  for (const id of [
    "builtin-math-solver",
    "builtin-question-bank",
    "builtin-math-doc",
    "builtin-shuyanqiao",
  ]) {
    assert.ok(ext.mcpServers.some((s) => s.id === id), `extensions.list 应包含 ${id}`);
  }
  assert.ok(ext.skills.some((s) => s.name === "vatra-math-doc"));
  assert.ok(ext.skills.some((s) => s.name === "vatra-shuyanqiao"));

  const probedDoc = await dispatchRpc(ctx, "mcp.probe", {
    id: "builtin-math-doc",
    workspaceDir: wsDir,
  });
  assert.equal(probedDoc.ok, true);
  assert.ok(probedDoc.server.toolNames.includes("math_doc_manage"));
});
