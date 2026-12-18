import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, before, test } from "node:test";
import type { ChatAttachment, ChatMessage, ChatStreamEvent } from "../src/shared/protocol";
import { VatraDatabase } from "../src/backend/db";
import { createMemorySecretStore } from "../src/backend/keychain";
import { executeMathSympySolve } from "../src/backend/math-solver";
import { extractMultimodalPayload } from "../src/backend/providers/types";
import { resolvePythonBinary } from "../src/backend/python-runner";
import { dispatchRpc } from "../src/backend/rpc-router";
import type { RpcContext } from "../src/backend/rpc/context";
import { RunManager } from "../src/backend/run-manager";

import { requireHost } from "./helpers/host-capabilities";
import { scratchPath } from "./helpers/scratch-dir";
const tmpRoot = scratchPath("test-stage4");
const wsDir = join(tmpRoot, "workspace");
const qbDir = join(tmpRoot, "question-bank");
const dbPath = join(tmpRoot, "vatra-stage4.db");

const secrets = createMemorySecretStore();
let db: VatraDatabase;
let runs: RunManager;
let ctx: RpcContext;
let mockServer: http.Server;
let mockPort = 0;

interface RecordedReq {
  path: string;
  system: string;
  toolNames: string[];
  messages: Array<Record<string, unknown>>;
}
const recordedReqs: RecordedReq[] = [];

before(async () => {
  mkdirSync(wsDir, { recursive: true });
  mkdirSync(qbDir, { recursive: true });

  mockServer = http.createServer(async (req, res) => {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const bodyStr = Buffer.concat(chunks).toString("utf8");

    if (req.method === "GET" && url.pathname.endsWith("/models")) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ data: [{ id: "mock-stage4-model" }] }));
      return;
    }

    // 模拟 HTTP MCP JSON-RPC 服务端点
    if (req.method === "POST" && url.pathname === "/mcp") {
      const rpcReq = JSON.parse(bodyStr) as { id?: number; method: string; params?: Record<string, unknown> };
      res.writeHead(200, { "Content-Type": "application/json" });
      if (rpcReq.method === "initialize") {
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: rpcReq.id,
            result: { protocolVersion: "2024-11-05", serverInfo: { name: "mock-http-mcp", version: "1.0" } },
          }),
        );
        return;
      }
      if (rpcReq.method === "tools/list") {
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: rpcReq.id,
            result: { tools: [{ name: "echo_math", description: "回显数学公式测试工具" }] },
          }),
        );
        return;
      }
      if (rpcReq.method === "tools/call") {
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: rpcReq.id,
            result: { content: [{ type: "text", text: `HTTP_MCP_OK:${JSON.stringify(rpcReq.params?.arguments ?? {})}` }] },
          }),
        );
        return;
      }
      res.end(JSON.stringify({ jsonrpc: "2.0", id: rpcReq.id, result: {} }));
      return;
    }

    if (req.method === "POST" && url.pathname.endsWith("/chat/completions")) {
      const body = JSON.parse(bodyStr) as {
        messages: Array<Record<string, unknown>>;
        tools?: Array<{ function?: { name?: string } }>;
      };
      const system = body.messages
        .filter((m) => m.role === "system")
        .map((m) => String(m.content ?? ""))
        .join("\n");
      const toolNames = (body.tools ?? []).map((t) => String(t?.function?.name ?? ""));
      recordedReqs.push({ path: url.pathname, system, toolNames, messages: body.messages });

      res.writeHead(200, { "Content-Type": "text/event-stream" });

      const lastMsg = body.messages.at(-1)!;
      const lastUserText = [...body.messages]
        .reverse()
        .find((m) => m.role === "user")
        ?.content;
      const lastUserStr = typeof lastUserText === "string" ? lastUserText : JSON.stringify(lastUserText ?? "");

      if (system.includes("[独立盲算复核]")) {
        if (lastUserStr.includes("EQUIV_CHECK") && lastMsg.role !== "tool") {
          res.write(
            `data: ${JSON.stringify({
              choices: [
                {
                  delta: {
                    content: "经过独立求导，导函数等于 $2x^{-1}$。",
                  },
                },
              ],
            })}\n\n`,
          );
          res.write("data: [DONE]\n\n");
          res.end();
          return;
        }
        if (lastMsg.role !== "tool") {
          res.write(
            `data: ${JSON.stringify({
              choices: [
                {
                  delta: {
                    reasoning_content: "先忽略原解答，用 SymPy 独立算 x^3 - 3x 的极值。",
                    tool_calls: [
                      {
                        index: 0,
                        id: "blind_sym_1",
                        type: "function",
                        function: {
                          name: "math_sympy_solve",
                          arguments: JSON.stringify({
                            operation: "extrema",
                            expression: "x^3 - 3*x",
                            variable: "x",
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
                  content: "独立盲算与 SymPy 验算表明，极小值点为 $x=1$，极大值为 $\\boxed{2}$。",
                },
              },
            ],
          })}\n\n`,
        );
        res.write("data: [DONE]\n\n");
        res.end();
        return;
      }

      if (lastUserStr.includes("EQUIV_CHECK")) {
        res.write(
          `data: ${JSON.stringify({
            choices: [{ delta: { content: "经化简导数为 $\\boxed{\\frac{2}{x}}$。" } }],
          })}\n\n`,
        );
        res.write("data: [DONE]\n\n");
        res.end();
        return;
      }

      if (system.includes("[上下文压缩助手]")) {
        res.write(
          `data: ${JSON.stringify({
            choices: [
              {
                delta: {
                  content: "【阶段摘要】已完成无绑定工作区桌面文件写入与权限链路核验，后续可继续记忆读写。",
                },
              },
            ],
            usage: { prompt_tokens: 90, completion_tokens: 26 },
          })}\n\n`,
        );
        res.write("data: [DONE]\n\n");
        res.end();
        return;
      }

      if (lastUserStr.includes("UNBOUND_GENERAL_AGENT_CHECK")) {
        if (lastMsg.role !== "tool") {
          res.write(
            `data: ${JSON.stringify({
              choices: [
                {
                  delta: {
                    reasoning_content: "未绑定工作区时，工作区工具会自动落位到默认代理沙盒目录 agent-workspace。",
                    tool_calls: [
                      {
                        index: 0,
                        id: "unbound_write_1",
                        type: "function",
                        function: {
                          name: "write_file",
                          arguments: JSON.stringify({
                            path: "general-task.txt",
                            content: "Vatra general desktop agent ok\n",
                          }),
                        },
                      },
                      {
                        index: 1,
                        id: "unbound_cmd_2",
                        type: "function",
                        function: {
                          name: "run_command",
                          arguments: JSON.stringify({
                            command: "cat general-task.txt",
                          }),
                        },
                      },
                    ],
                  },
                },
              ],
              usage: { prompt_tokens: 150, completion_tokens: 38 },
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
                  content: "通用桌面任务已完成，输出内容已写入 [general-task.txt](general-task.txt)。",
                },
              },
            ],
            usage: { prompt_tokens: 190, completion_tokens: 34 },
          })}\n\n`,
        );
        res.write("data: [DONE]\n\n");
        res.end();
        return;
      }

      if (lastUserStr.includes("COMPACT_CHECK")) {
        res.write(
          `data: ${JSON.stringify({
            choices: [
              {
                delta: {
                  content: "已收到多轮上下文确认信息。",
                },
              },
            ],
            usage: { prompt_tokens: 110, completion_tokens: 18 },
          })}\n\n`,
        );
        res.write("data: [DONE]\n\n");
        res.end();
        return;
      }

      if (lastUserStr.includes("ADAPTIVE_STEPS_CHECK")) {
        if (lastMsg.role !== "tool") {
          res.write(
            `data: ${JSON.stringify({
              choices: [
                {
                  delta: {
                    reasoning_content: "任务包含多步，主动调用 update_steps 汇报实时规划进度。",
                    tool_calls: [
                      {
                        index: 0,
                        id: "step_call_1",
                        type: "function",
                        function: {
                          name: "update_steps",
                          arguments: JSON.stringify({
                            steps: [
                              { title: "解析函数定义域与导数零点", status: "done" },
                              { title: "绘制单调区间并生成配图", status: "in_progress" },
                            ],
                          }),
                        },
                      },
                    ],
                  },
                },
              ],
              usage: { prompt_tokens: 180, completion_tokens: 42 },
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
                  content: "已完成分步求解！请看配图 ![导数示意图](plot-demo.png) 与讲义 [导数讲义.md](notes-demo.md)。",
                },
              },
            ],
            usage: { prompt_tokens: 220, completion_tokens: 48 },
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
                reasoning_content: "直接心算给出草率结果。",
                content: "粗算得到该函数的极大值为 $\\boxed{18}$。",
              },
            },
          ],
          usage: { prompt_tokens: 120, completion_tokens: 32 },
        })}\n\n`,
      );
      res.write("data: [DONE]\n\n");
      res.end();
      return;
    }

    res.writeHead(404);
    res.end();
  });

  await new Promise<void>((resolve) => {
    mockServer.listen(0, "127.0.0.1", () => {
      mockPort = (mockServer.address() as { port: number }).port;
      resolve();
    });
  });

  db = new VatraDatabase({ dbPath });
  runs = new RunManager(db, secrets);
  ctx = { db, secrets, runs };
});

after(async () => {
  runs.dispose();
  db.close();
  await new Promise<void>((resolve) => mockServer.close(() => resolve()));
  if (existsSync(tmpRoot)) {
    rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("1. Skills 启停、工作区规则读写与内置/HTTP MCP 探测", { skip: requireHost("pymupdf") }, async () => {
  const extInit = await dispatchRpc(ctx, "extensions.list", { workspaceDir: wsDir });
  assert.ok(extInit.skills.some((s) => s.name === "apple-design"));
  assert.ok(extInit.mcpServers.some((m) => m.id === "builtin-math-solver" && m.enabled));
  assert.ok(extInit.mcpServers.some((m) => m.id === "builtin-question-bank" && m.enabled));

  // 创建工作区自定义技能与项目 AGENT.md
  const savedRule = await dispatchRpc(ctx, "extensions.saveRuleOrSkill", {
    targetKind: "rule",
    workspaceDir: wsDir,
    content: "# 数学讲义工作区规范\n- 所有分数统一 \\dfrac",
  });
  assert.ok(savedRule.filePath.endsWith("AGENT.md"));

  const readBack = await dispatchRpc(ctx, "extensions.readRule", { workspaceDir: wsDir });
  assert.equal(readBack.exists, true);
  assert.ok(readBack.content.includes("\\dfrac"));

  const savedSkill = await dispatchRpc(ctx, "extensions.saveRuleOrSkill", {
    targetKind: "skill",
    workspaceDir: wsDir,
    name: "custom-derivative-style",
    description: "导数压轴题分步验算规范",
    content: "优先调用 math_sympy_solve 验证极值点与单调区间。",
  });
  const wsSkill = savedSkill.skills.find((s) => s.name === "custom-derivative-style");
  assert.ok(wsSkill && wsSkill.enabled === true);

  // 停用再启用技能并验证持久化
  const disabledRes = await dispatchRpc(ctx, "extensions.toggleSkill", {
    skillPath: wsSkill.filePath,
    enabled: false,
    workspaceDir: wsDir,
  });
  assert.equal(
    disabledRes.skills.find((s) => s.name === "custom-derivative-style")?.enabled,
    false,
  );
  await dispatchRpc(ctx, "extensions.toggleSkill", {
    skillPath: wsSkill.filePath,
    enabled: true,
    workspaceDir: wsDir,
  });

  // 探测内置 SymPy MCP
  const mathProbe = await dispatchRpc(ctx, "mcp.probe", {
    id: "builtin-math-solver",
    workspaceDir: wsDir,
  });
  assert.equal(mathProbe.ok, true);
  assert.equal(mathProbe.server.lastStatus, "ready");
  assert.ok(mathProbe.server.toolNames.includes("math_sympy_solve"));

  // 保存 + 探测 + 删除自定义 HTTP MCP
  const savedMcp = await dispatchRpc(ctx, "mcp.save", {
    name: "Mock Math HTTP MCP",
    transport: "http",
    url: `http://127.0.0.1:${mockPort}/mcp`,
    enabled: true,
  });
  const probedHttp = await dispatchRpc(ctx, "mcp.probe", { id: savedMcp.server.id });
  assert.equal(probedHttp.ok, true);
  assert.deepEqual(probedHttp.server.toolNames, ["echo_math"]);

  await dispatchRpc(ctx, "mcp.delete", { id: savedMcp.server.id });
  await assert.rejects(
    () => dispatchRpc(ctx, "mcp.delete", { id: "builtin-math-solver" }),
    /无法删除内置/,
  );
});

test("2. vatra-math-solver (Python 3.14 + SymPy 1.14) 符号运算与安全沙箱", { skip: requireHost("sympy") }, async () => {
  const deriv = await executeMathSympySolve({
    operation: "derivative",
    expression: "2*ln(x) + exp(x) - 7*x + 4",
    variable: "x",
  });
  assert.equal(deriv.isError, undefined);
  assert.ok(String(deriv.data?.result).includes("exp(x)"));
  assert.ok(String(deriv.data?.result).includes("2/x"));

  const ext = await executeMathSympySolve({
    operation: "extrema",
    expression: "x^3 - 3*x",
    variable: "x",
  });
  assert.equal(ext.isError, undefined);
  const cps = (ext.data?.criticalPoints ?? []) as Array<{ xApprox?: number; valueApprox?: number }>;
  assert.ok(cps.some((p) => p.xApprox === -1 && p.valueApprox === 2));
  assert.ok(cps.some((p) => p.xApprox === 1 && p.valueApprox === -2));

  const integ = await executeMathSympySolve({
    operation: "integral",
    expression: "x^2",
    variable: "x",
    lower: "0",
    upper: "3",
  });
  assert.equal(integ.data?.result, "9");

  const eqTrue = await executeMathSympySolve({
    operation: "check_equivalence",
    expression: "\\frac{2}{x}",
    targetExpression: "2*x^(-1)",
  });
  assert.equal(eqTrue.data?.equivalent, true);

  const blocked = await executeMathSympySolve({
    operation: "simplify",
    expression: "__import__('os').system('id')",
  });
  assert.equal(blocked.isError, true);
});

test("3. 多模态附件解析 (PNG / PDF / DOCX-OfficeMath) 与三大协议载荷序列化", { skip: requireHost("pymupdf") }, async () => {
  const pyBin = resolvePythonBinary();
  const sampleOut = execFileSync(
    pyBin,
    [
      "-c",
      `
import base64, io, json, zipfile
from PIL import Image
import pymupdf

# 1. PNG image
img = Image.new("RGB", (24, 24), (37, 75, 133))
buf = io.BytesIO()
img.save(buf, format="PNG")
png_b64 = base64.b64encode(buf.getvalue()).decode("ascii")

# 2. PDF with text
doc = pymupdf.open()
page = doc.new_page()
page.insert_text((72, 72), "Math Exam Q1: f(x) = 2 ln x + exp(x) - 7x + 4")
pdf_b64 = base64.b64encode(doc.tobytes()).decode("ascii")
doc.close()

# 3. DOCX with OfficeMath fraction 2/x
docx_buf = io.BytesIO()
doc_xml = '''<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"
            xmlns:m="http://schemas.openxmlformats.org/officeDocument/2006/math">
  <w:body>
    <w:p>
      <w:r><w:t>求导数结果 </w:t></w:r>
      <m:oMath>
        <m:f>
          <m:num><m:r><m:t>2</m:t></m:r></m:num>
          <m:den><m:r><m:t>x</m:t></m:r></m:den>
        </m:f>
      </m:oMath>
    </w:p>
  </w:body>
</w:document>'''
with zipfile.ZipFile(docx_buf, "w") as zf:
    zf.writestr("word/document.xml", doc_xml)
docx_b64 = base64.b64encode(docx_buf.getvalue()).decode("ascii")

print(json.dumps({"png": png_b64, "pdf": pdf_b64, "docx": docx_b64}))
`,
    ],
    { encoding: "utf8" },
  );
  const fixtures = JSON.parse(sampleOut) as { png: string; pdf: string; docx: string };

  const imgAtt = await dispatchRpc(ctx, "attachments.ingest", {
    name: "graph.png",
    mimeType: "image/png",
    base64Data: fixtures.png,
  });
  assert.equal(imgAtt.kind, "image");
  assert.ok(imgAtt.previewDataUrl?.startsWith("data:image/png;base64,"));

  const pdfAtt = await dispatchRpc(ctx, "attachments.ingest", {
    name: "exam.pdf",
    mimeType: "application/pdf",
    base64Data: fixtures.pdf,
  });
  assert.equal(pdfAtt.kind, "pdf");
  assert.equal(pdfAtt.pageCount, 1);
  assert.ok(pdfAtt.extractedText?.includes("Math Exam Q1"));

  const docxAtt = await dispatchRpc(ctx, "attachments.ingest", {
    name: "handout.docx",
    mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    base64Data: fixtures.docx,
  });
  assert.equal(docxAtt.kind, "docx");
  assert.equal(docxAtt.formulaCount, 1);
  assert.ok(docxAtt.extractedText?.includes("\\frac{2}{x}"));

  // 验证多模态载荷抽取：支持视觉模型提取图片，非视觉模型降级为文本提示
  const sampleMsg: ChatMessage = {
    id: "m1",
    sessionId: "s1",
    parentId: null,
    role: "user",
    content: "请核对图片与文档中的公式",
    attachments: [imgAtt, docxAtt],
    thinkingSegments: [],
    toolCalls: [],
    status: "completed",
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
  const visionPayload = extractMultimodalPayload(sampleMsg, true);
  assert.equal(visionPayload.images.length, 1);
  assert.ok(visionPayload.text.includes("\\frac{2}{x}"));

  const textOnlyPayload = extractMultimodalPayload(sampleMsg, false);
  assert.equal(textOnlyPayload.images.length, 0);
  assert.ok(textOnlyPayload.text.includes("未开启原生视觉接口"));
});

test("4. 本机数学题库 CPU 查重检索（SQLite + TeX visual 标记 + 相似度排序）", async () => {
  const sqliteFile = join(qbDir, "math_bank.db");
  const qbDb = new DatabaseSync(sqliteFile);
  qbDb.exec(
    "CREATE TABLE problems (id TEXT PRIMARY KEY, stem TEXT, answer TEXT);",
  );
  qbDb
    .prepare("INSERT INTO problems (id, stem, answer) VALUES (?, ?, ?)")
    .run(
      "Q2025_01",
      "已知函数 f(x) = 2*ln(x) + exp(x) - 7*x + 4，求其单调区间与极大值点。",
      "导数为 2/x + exp(x) - 7，极小值点在正区间。",
    );
  qbDb
    .prepare("INSERT INTO problems (id, stem, answer) VALUES (?, ?, ?)")
    .run("Q2025_02", "已知等差数列 a_n 的前 n 项和 S_n = n^2 + 2n。", "a_n = 2n + 1。");
  qbDb.close();

  writeFileSync(
    join(qbDir, "geometry_visual.tex"),
    "\\item 如图所示，抛物线 C: y^2 = 4x 过焦点 F，\\includegraphics{fig1.png} 求直线与 2*ln(x) + exp(x) 交点。\n",
    "utf8",
  );

  await dispatchRpc(ctx, "settings.update", { questionBankDirs: [qbDir] });
  const searchRes = await dispatchRpc(ctx, "questionBank.search", {
    query: "已知函数 f(x) = 2*ln(x) + exp(x) - 7*x + 4 求单调区间",
    limit: 5,
  });

  assert.ok(searchRes.searchedDirs.includes(qbDir));
  assert.ok(searchRes.hits.length >= 2);
  assert.equal(searchRes.hits[0]?.locator, "problems.id=Q2025_01");
  assert.ok(searchRes.hits[0]!.similarity > searchRes.hits[1]!.similarity);
  const texHit = searchRes.hits.find((h) => h.format === "tex");
  assert.equal(texHit?.visual, true);
});

test("5. 运行时注入能力清单与单会话零上下文一键独立盲算复核 (diverged & matched)", { skip: requireHost("sympy") }, async () => {
  const { connection } = await dispatchRpc(ctx, "connections.save", {
    name: "Mock Stage4",
    presetId: "openai",
    protocol: "openai-chat",
    baseUrl: `http://127.0.0.1:${mockPort}/v1`,
    models: [{ id: "mock-stage4-model", label: "Mock Stage4", supportedEfforts: ["off", "low", "high"] }],
    defaultModelId: "mock-stage4-model",
    requiresApiKey: true,
    apiKey: "test-key",
    enabled: true,
  });

  const detail = await dispatchRpc(ctx, "sessions.create", {
    connectionId: connection.id,
    modelId: "mock-stage4-model",
    reasoningEffort: "low",
    workspaceDir: wsDir,
  });
  const sid = detail.summary.id;

  const blindEvents: ChatStreamEvent[] = [];
  const unsub = runs.subscribe(sid, (ev) => {
    if (ev.type === "blind.updated") blindEvents.push(ev);
  });

  // 场景 A：粗心原答案得出 18 -> 盲算通过 SymPy 得到 2 -> 判定 diverged
  const runDone = new Promise<string>((resolve) => {
    const off = runs.subscribe(sid, (ev) => {
      if (ev.type === "run.completed") {
        off();
        resolve(ev.messageId);
      }
    });
  });

  await dispatchRpc(ctx, "chat.send", {
    sessionId: sid,
    content: "求函数 x^3 - 3x 的极大值",
  });
  const msgId1 = await runDone;

  // 校验运行时向模型注入了工作区 Skill 与阶段 4 工具
  const firstReq = recordedReqs.at(-1)!;
  assert.ok(firstReq.system.includes("custom-derivative-style"));
  assert.ok(firstReq.toolNames.includes("math_sympy_solve"));
  assert.ok(firstReq.toolNames.includes("search_question_bank"));

  const countBeforeBlind = recordedReqs.length;
  const bv1 = await dispatchRpc(ctx, "chat.blindVerify", {
    sessionId: sid,
    assistantMessageId: msgId1,
  });

  // 断言传给盲算模型的历史中绝不包含原错误回答（18）！
  const blindReqs = recordedReqs.slice(countBeforeBlind);
  assert.ok(blindReqs.length >= 2, "盲算应执行 SymPy 工具后再归纳结论");
  for (const r of blindReqs) {
    assert.ok(r.system.includes("[独立盲算复核]"));
    assert.equal(
      JSON.stringify(r.messages).includes("18"),
      false,
      "零上下文盲算绝不可向模型暴露原答案",
    );
  }
  assert.equal(bv1.status, "diverged");
  assert.ok(bv1.comparisonSummary.includes("分歧"));
  assert.ok(bv1.sympySummary?.includes("2"));

  // 验证重启后可从 SQLite 恢复盲算复核记录
  const reloaded = await dispatchRpc(ctx, "sessions.get", { sessionId: sid });
  const reloadedMsg = reloaded.messages.find((m) => m.id === msgId1);
  assert.equal(reloadedMsg?.blindVerifications?.[0]?.status, "diverged");
  assert.ok(blindEvents.length >= 2);

  // 场景 B：不同形式但数学等价表达式 (\frac{2}{x} vs 2x^{-1}) -> SymPy check_equivalence 判定 matched
  const runDone2 = new Promise<string>((resolve) => {
    const off = runs.subscribe(sid, (ev) => {
      if (ev.type === "run.completed") {
        off();
        resolve(ev.messageId);
      }
    });
  });
  await dispatchRpc(ctx, "chat.send", {
    sessionId: sid,
    content: "EQUIV_CHECK 求 2*ln(x) 的导数",
  });
  const msgId2 = await runDone2;
  const bv2 = await dispatchRpc(ctx, "chat.blindVerify", {
    sessionId: sid,
    assistantMessageId: msgId2,
  });
  assert.equal(bv2.status, "matched");

  unsub();
});

test("6. 默认模式自适应 update_steps 实时规划与 workspace.fileAction 文件图片预览", async () => {
  const pngBuf = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
    "base64",
  );
  writeFileSync(join(wsDir, "plot-demo.png"), pngBuf);
  writeFileSync(join(wsDir, "notes-demo.md"), "# 导数单调性讲义\n\n当 $x > 0$ 时，$f'(x) > 0$。\n", "utf8");
  writeFileSync(join(wsDir, ".env"), "SECRET_TOKEN=demo\n", "utf8");
  writeFileSync(join(tmpRoot, "outside.txt"), "outside\n", "utf8");

  const { connection } = await dispatchRpc(ctx, "connections.save", {
    name: "Mock Stage4 Adaptive",
    presetId: "openai",
    protocol: "openai-chat",
    baseUrl: `http://127.0.0.1:${mockPort}/v1`,
    models: [{ id: "mock-stage4-model", label: "Mock Stage4", supportedEfforts: ["off", "low", "high"] }],
    defaultModelId: "mock-stage4-model",
    requiresApiKey: true,
    apiKey: "test-key",
    enabled: true,
  });

  const detail = await dispatchRpc(ctx, "sessions.create", {
    connectionId: connection.id,
    modelId: "mock-stage4-model",
    reasoningEffort: "low",
    workspaceDir: wsDir,
  });
  const sid = detail.summary.id;
  assert.equal(detail.summary.workflowMode, "default");

  const stepEvents: Array<Extract<ChatStreamEvent, { type: "steps.updated" }>> = [];
  const offSteps = runs.subscribe(sid, (ev) => {
    if (ev.type === "steps.updated") stepEvents.push(ev);
  });

  const runDone = new Promise<string>((resolve, reject) => {
    const off = runs.subscribe(sid, (ev) => {
      if (ev.type === "run.completed") {
        off();
        resolve(ev.messageId);
      } else if (ev.type === "run.error") {
        off();
        reject(new Error(ev.errorText));
      }
    });
  });

  const reqStartIdx = recordedReqs.length;
  await dispatchRpc(ctx, "chat.send", {
    sessionId: sid,
    content: "ADAPTIVE_STEPS_CHECK 请分步求解并生成配图",
  });
  const msgId = await runDone;
  offSteps();

  const defaultReq = recordedReqs[reqStartIdx];
  assert.ok(defaultReq, "应向模型发出至少一次默认模式请求");
  assert.ok(defaultReq.toolNames.includes("update_steps"), "默认模式常驻工具集应包含 update_steps");
  assert.ok(stepEvents.length >= 2, `期望至少两次 steps.updated 事件，实际 ${stepEvents.length}`);
  assert.equal(stepEvents[0]?.steps[1]?.status, "in_progress");
  assert.equal(stepEvents.at(-1)?.steps[0]?.status, "done");
  assert.equal(stepEvents.at(-1)?.steps[1]?.status, "done");

  const reloaded = await dispatchRpc(ctx, "sessions.get", { sessionId: sid });
  const reloadedMsg = reloaded.messages.find((m) => m.id === msgId);
  assert.equal(reloadedMsg?.taskSteps?.length, 2);
  assert.deepEqual(
    reloadedMsg?.taskSteps?.map((s) => s.status),
    ["done", "done"],
  );

  const imgPreview = await dispatchRpc(ctx, "workspace.fileAction", {
    sessionId: sid,
    filePath: "plot-demo.png",
    action: "preview",
  });
  assert.equal(imgPreview.ok, true);
  assert.equal(imgPreview.fileKind, "image");
  assert.ok(imgPreview.previewDataUrl?.startsWith("data:image/png;base64,"));

  const mdPreview = await dispatchRpc(ctx, "workspace.fileAction", {
    sessionId: sid,
    filePath: "notes-demo.md",
    action: "preview",
  });
  assert.equal(mdPreview.ok, true);
  assert.equal(mdPreview.fileKind, "markdown");
  assert.ok(mdPreview.textContent?.includes("导数单调性讲义"));

  await assert.rejects(
    () =>
      dispatchRpc(ctx, "workspace.fileAction", {
        sessionId: sid,
        filePath: "../outside.txt",
        action: "preview",
      }),
    /工作区|目录|越界|拒绝|禁止|不允许|权限|访问/u,
  );

  await assert.rejects(
    () =>
      dispatchRpc(ctx, "workspace.fileAction", {
        sessionId: sid,
        filePath: ".env",
        action: "preview",
      }),
    /敏感|拒绝|禁止|受限|不允许|保护/u,
  );

  // 左侧栏拖拽宽度设置读写与边界裁剪 [204, 380]
  const resized = await dispatchRpc(ctx, "settings.update", { sidebarWidth: 312 });
  assert.equal(resized.sidebarWidth, 312);
  const clampedMax = await dispatchRpc(ctx, "settings.update", { sidebarWidth: 900 });
  assert.equal(clampedMax.sidebarWidth, 380);
  const clampedMin = await dispatchRpc(ctx, "settings.update", { sidebarWidth: 90 });
  assert.equal(clampedMin.sidebarWidth, 204);
  await dispatchRpc(ctx, "settings.update", { sidebarWidth: 316 });
  const bootAfterResize = await dispatchRpc(ctx, "bootstrap.load", {});
  assert.equal(bootAfterResize.settings.sidebarWidth, 316);
});

test("7. 通用无绑定工作区 Agent 工具闭环、Claude 式层级记忆与上下文压缩", async () => {
  const { connection } = await dispatchRpc(ctx, "connections.save", {
    name: "Mock General Memory",
    presetId: "openai",
    protocol: "openai-chat",
    baseUrl: `http://127.0.0.1:${mockPort}/v1`,
    models: [{ id: "mock-stage4-model", label: "Mock Stage4", supportedEfforts: ["off", "low", "high"] }],
    defaultModelId: "mock-stage4-model",
    requiresApiKey: true,
    apiKey: "test-key",
    enabled: true,
  });

  // 场景 A：无绑定工作区 (workspaceDir: null) + full 权限，仍可调用通用读写、终端、联网与记忆工具
  const unbound = await dispatchRpc(ctx, "sessions.create", {
    connectionId: connection.id,
    modelId: "mock-stage4-model",
    reasoningEffort: "low",
    workspaceDir: null,
    permissionMode: "full",
  });
  const unboundSid = unbound.summary.id;
  assert.equal(unbound.summary.workspaceDir, null);

  const waitDone = (sessionId: string) =>
    new Promise<string>((resolve, reject) => {
      const off = runs.subscribe(sessionId, (ev) => {
        if (ev.type === "run.completed") {
          off();
          resolve(ev.messageId);
        } else if (ev.type === "run.error") {
          off();
          reject(new Error(ev.errorText));
        }
      });
    });

  const reqIdxBefore = recordedReqs.length;
  const done1 = waitDone(unboundSid);
  await dispatchRpc(ctx, "chat.send", {
    sessionId: unboundSid,
    content: "UNBOUND_GENERAL_AGENT_CHECK 请在默认工作区写入测试文件并读取确认",
  });
  await done1;

  const unboundReq = recordedReqs[reqIdxBefore];
  assert.ok(unboundReq, "无绑定会话应向模型发送请求");
  for (const requiredTool of [
    "write_file",
    "run_command",
    "read_file",
    "web_search",
    "web_fetch",
    "memory_manage",
    "update_steps",
  ]) {
    assert.ok(
      unboundReq.toolNames.includes(requiredTool),
      `无绑定默认模式常驻工具集应包含 ${requiredTool}`,
    );
  }

  const defaultWsFile = join(db.dataDir, "agent-workspace", "general-task.txt");
  assert.equal(existsSync(defaultWsFile), true, "无绑定会话应将文件写入 dataDir/agent-workspace");

  const previewGeneral = await dispatchRpc(ctx, "workspace.fileAction", {
    sessionId: unboundSid,
    filePath: "general-task.txt",
    action: "preview",
  });
  assert.equal(previewGeneral.ok, true);
  assert.ok(previewGeneral.textContent?.includes("Vatra general desktop agent ok"));

  // 场景 B：AGENT.md 层级规则 + 全局/项目 MEMORY.md 与主题文件保存/注入/删除（确认不加载 CLAUDE.md）
  const memWsDir = join(tmpRoot, "memory-workspace");
  mkdirSync(memWsDir, { recursive: true });
  writeFileSync(join(memWsDir, "AGENT.md"), "# 团队规范\n项目专属准则：优先使用原生工具链。\n", "utf8");
  writeFileSync(join(memWsDir, "CLAUDE.md"), "LEGACY_CLAUDE_MD_MUST_NOT_LOAD\n", "utf8");

  await dispatchRpc(ctx, "sessions.updateAccess", {
    sessionId: unboundSid,
    workspaceDir: memWsDir,
    permissionMode: "full",
  });

  await dispatchRpc(ctx, "memory.save", {
    scope: "global",
    workspaceDir: memWsDir,
    slug: "feedback-concise",
    type: "feedback",
    name: "回答精炼且附文件链接",
    description: "全局协作反馈偏好",
    content: "每次回答先给直接结论，并附 clickable 文件路径。",
  });
  await dispatchRpc(ctx, "memory.save", {
    scope: "project",
    workspaceDir: memWsDir,
    slug: "proj-toolchain",
    type: "project",
    name: "导数项目架构约定",
    description: "项目架构长期记忆",
    content: "优先走 SymPy 符号校验并同步检查前后端契约。",
  });

  const listed = await dispatchRpc(ctx, "memory.list", { workspaceDir: memWsDir });
  assert.ok(listed.globalEntries.some((e) => e.slug === "feedback-concise"));
  assert.ok(listed.projectEntries.some((e) => e.slug === "proj-toolchain"));
  assert.ok(listed.ruleFiles.some((r) => r.label === "AGENT.md"));
  assert.ok(!listed.ruleFiles.some((r) => r.label.includes("CLAUDE")), "不应扫描 CLAUDE.md");

  // 再发送 2 轮对话验证记忆注入与上下文压缩前置轮次
  const memReqIdx = recordedReqs.length;
  const done2 = waitDone(unboundSid);
  await dispatchRpc(ctx, "chat.send", {
    sessionId: unboundSid,
    content: "COMPACT_CHECK 第一轮记忆与规则核对",
  });
  await done2;

  const memReq = recordedReqs[memReqIdx];
  assert.ok(memReq?.system.includes("[全局长期记忆索引 (global)]"), "system prompt 应注入全局记忆索引");
  assert.ok(memReq?.system.includes("[当前项目记忆索引 (project)]"), "system prompt 应注入项目记忆索引");
  assert.ok(memReq?.system.includes("项目专属准则：优先使用原生工具链"), "system prompt 应注入工作区 AGENT.md");
  assert.ok(!memReq?.system.includes("LEGACY_CLAUDE_MD_MUST_NOT_LOAD"), "system prompt 不应注入 CLAUDE.md");

  const done3 = waitDone(unboundSid);
  await dispatchRpc(ctx, "chat.send", {
    sessionId: unboundSid,
    content: "COMPACT_CHECK 第二轮上下文扩充",
  });
  await done3;

  // 场景 C：手动触发 chat.compact 浓缩上下文并持久化恢复
  const compactRes = await dispatchRpc(ctx, "chat.compact", {
    sessionId: unboundSid,
    focusHint: "保留测试写入路径",
  });
  assert.equal(compactRes.ok, true);
  assert.ok(compactRes.summaryText.includes("【阶段摘要】"));
  assert.ok(compactRes.compactedCount >= 1);
  assert.equal(compactRes.session.summary.hasContextSummary, true);
  assert.equal(compactRes.session.contextSummary, compactRes.summaryText);

  const reloadedAfterCompact = await dispatchRpc(ctx, "sessions.get", { sessionId: unboundSid });
  assert.equal(reloadedAfterCompact.summary.hasContextSummary, true);
  assert.equal(reloadedAfterCompact.contextSummary, compactRes.summaryText);

  // 验证 memory.delete 清理记忆条目
  const afterDelGlobal = await dispatchRpc(ctx, "memory.delete", {
    scope: "global",
    slug: "feedback-concise",
    workspaceDir: memWsDir,
  });
  assert.equal(afterDelGlobal.globalEntries.some((e) => e.slug === "feedback-concise"), false);
  const afterDelProj = await dispatchRpc(ctx, "memory.delete", {
    scope: "project",
    slug: "proj-toolchain",
    workspaceDir: memWsDir,
  });
  assert.equal(afterDelProj.projectEntries.some((e) => e.slug === "proj-toolchain"), false);
});
