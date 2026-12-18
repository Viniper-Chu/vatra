import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { test } from "node:test";
import { VatraDatabase } from "../src/backend/db";
import { validateExamSections, type MathHandoutSectionInput } from "../src/backend/exam-validation";
import { createMemorySecretStore } from "../src/backend/keychain";
import { compileDualHandout } from "../src/backend/math-doc-engine";
import { dispatchRpc } from "../src/backend/rpc-router";
import { RunManager } from "../src/backend/run-manager";
import { ExamCheckpoint, ExamWorkflow, isExamTurn } from "../src/backend/runtime/exam-workflow";
import { executeWebSearch, parseSearchHits } from "../src/backend/web-tools";
import type { ChatMessage, ChatStreamEvent, ConnectionSaveInput } from "../src/shared/protocol";
import { splitMessageForInterleaving } from "../src/shared/turn-stream-split";

import { requireHost } from "./helpers/host-capabilities";
import { SCRATCH_ROOT } from "./helpers/scratch-dir";
const work = SCRATCH_ROOT;
mkdirSync(work, { recursive: true });
const setup = () => {
  const root = mkdtempSync(join(work, "exam-test-"));
  const db = new VatraDatabase({ dbPath: join(root, "test.sqlite") });
  const secrets = createMemorySecretStore();
  const runs = new RunManager(db, secrets);
  return { db, secrets, runs, root, cleanup() { runs.dispose(); db.close(); rmSync(root, { recursive: true, force: true }); } };
};

const draft: ConnectionSaveInput = {
  name: "测试", presetId: "deepseek", protocol: "openai-chat", baseUrl: "https://api.deepseek.com",
  models: [{ id: "deepseek-flash", label: "Flash", supportedEfforts: ["off", "low", "high", "max"] }],
  defaultModelId: "deepseek-flash", requiresApiKey: true,
};

test("密钥与连接绑定，错误格式、清除、切换地址和数据库失败均不串用", async t => {
  const ctx = setup();
  t.after(ctx.cleanup);
  const id = "conn-test";
  const save = (input: Partial<ConnectionSaveInput>) => dispatchRpc(ctx, "connections.save", { ...draft, id, ...input });
  const original = "test-only-value";
  await save({ apiKey: original });
  await assert.rejects(save({ apiKey: "00000000-0000-0000-0000-000000000000" }), /UUID/u);
  await assert.rejects(save({ baseUrl: "https://example.org/v1" }), /接口/u);
  const result = await dispatchRpc(ctx, "connections.test", { draft: { ...draft, id, baseUrl: "https://example.org/v1" } });
  assert.equal(result.ok, false);
  assert.match(result.message, /填写/u);
  assert.equal(await ctx.secrets.get(id), original);
  const dbSave = t.mock.method(ctx.db, "upsertConnection", () => { throw new Error("rollback"); });
  await assert.rejects(save({ apiKey: "another" }), /rollback/u);
  dbSave.mock.restore();
  assert.equal(await ctx.secrets.get(id), original);
  await save({ clearApiKey: true });
  assert.equal(await ctx.secrets.get(id), undefined);
  assert.equal(ctx.db.getConnection(id)?.hasApiKey, false);
});

test("搜索按条目绑定摘要，支持重排属性、解析验证页并切换渠道，拒绝导航和内网链接", async t => {
  const ddg = '<a href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.org%2Fa" class="result__a">甲</a>' +
    '<a class="result__a" href="https://example.org/b">乙</a><div class="result__snippet">正文</div>' +
    '<a class="result__a" href="http://localhost:8080">本机</a>';
  assert.deepEqual(parseSearchHits(ddg, 6).map(h => [h.title, h.snippet]), [["甲",""],["乙","正文"]]);
  const fallback = '<a data-mdurl="https://example.org/nav">导航</a><h3 class="res-title"><a data-mdurl="https://example.org/a">来源</a></h3>';
  const mock = t.mock.method(globalThis, "fetch", async (url: string) => url.includes("duckduckgo") ?
    new Response("challenge", {status: 202}) : new Response(fallback));
  const result = await executeWebSearch({ query: "新高考数学" }, new AbortController().signal);
  assert.equal(mock.mock.calls.length, 2);
  assert.match(result.output, /来源/u);
  assert.doesNotMatch(result.output, /导航/u);
  mock.mock.mockImplementation(async () => new Response('<title>安全验证</title>'));
  const bad = await executeWebSearch({query:"测试"}, new AbortController().signal);
  assert.equal(bad.isError,true);
  assert.match(bad.output,/验证/u);
  await executeWebSearch({query:"测试"}, AbortSignal.abort());
  assert.equal(mock.mock.calls.length,4);
});

test("中途规划位于同批工具之间，进度更新不重复生成规划卡", () => {
  const tool = (name: string) => ({ name, id: name, argsJson: "{}", output: "", isError: false });
  const split = splitMessageForInterleaving({
    content: "先检查。\n\n结论", thinkingSegments: [], toolCalls: [], status: "completed",
    agentSteps: [
      { stepIndex: 0, content: "先检查。", toolCalls: [tool("web_search"),tool("update_steps"),tool("web_fetch")] },
      { stepIndex: 1, content: "", toolCalls: [tool("update_steps")] },
      { stepIndex: 2, content: "结论", toolCalls: [] },
    ],
  } as unknown as ChatMessage);
  assert.deepEqual(split.interleavedSteps.map(s => s.planAt), [1, undefined]);
  assert.equal(split.concludingMarkdown, "结论");
});

test("组卷预算仅用于试卷和同题追问，不占用人工等待时间，超限中止", () => {
  const history = (...items: string[]) => items.map(content => ({ role:"user", content } as ChatMessage));
  assert(isExamTurn(history("写一份数学试卷", "继续", "可是高考试卷不是15题呀，你再看看？")));
  assert(!isExamTurn(history("写一份数学试卷", "帮我调试计算器代码")));
  const exam = new ExamWorkflow();
  const m = {toolCalls:[{name:"web_search"}]} as ChatMessage;
  assert.equal(exam.next(m,"xhigh").effort,"low");
  assert.equal(exam.next(m,"off").effort,"off");
  exam.record(3000, 48_000, false);
  assert.throws(() => exam.next(m,"high"),ExamCheckpoint);
});

test("真实 RunManager 截断空转推理，重试关闭思考，保留风格和停止语义", async t => {
  const ctx = setup();
  t.after(ctx.cleanup);
  const efforts: string[] = [];
  const service = createServer(async (req,res) => {
    if (req.method === "GET") { res.end('{"data":[{"id":"demo"}]}'); return; }
    let data = "";
    for await (const chunk of req) data += chunk;
    const body = JSON.parse(data);
    assert.match(data, /务实直接/u);
    assert.match(data, /试卷工作流程/u);
    efforts.push(body.reasoning_effort);
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    const delta = efforts.length === 2 ? { content: "已核对原卷，共19题。" } : { reasoning_content: "查".repeat(5200) };
    res.end("data: " + JSON.stringify({ choices: [{delta}] }) + "\n\ndata: [DONE]\n\n");
  });
  await new Promise<void>(r => service.listen(0,"127.0.0.1",r));
  t.after(() => service.close());
  const { port } = service.address() as {port:number};
  const conn = await dispatchRpc(ctx, "connections.save", {
    ...draft, presetId:"local-qwen4", requiresApiKey:false, baseUrl:"http://127.0.0.1:" + port + "/v1",
    defaultModelId:"demo", models:[{id:"demo",label:"demo",supportedEfforts:["off","low","high","xhigh"]}],
  });
  await dispatchRpc(ctx,"settings.update",{responseStyle:"pragmatic"});
  assert.equal(ctx.db.getSettings().responseStyle,"pragmatic");
  const run = async () => {
    const session = await dispatchRpc(ctx,"sessions.create",{ connectionId:conn.connection.id,modelId:"demo",reasoningEffort:"xhigh" });
    const sessionId = session.summary.id;
    const terminal = new Promise<ChatStreamEvent>((resolve,reject) => {
      const timer = setTimeout(()=>reject(new Error("timeout")),12000);
      const off = ctx.runs.subscribe(sessionId,ev=>{
        if(ev.type==="run.completed" || ev.type==="run.error" || ev.type==="run.stopped"){
          clearTimeout(timer);off();resolve(ev);
        }
      });
    });
    await dispatchRpc(ctx,"chat.send",{sessionId,content:"核对数学试卷的题量"});
    return terminal;
  };
  const success = await run();
  assert.equal(success.type, "run.completed");
  assert.deepEqual(efforts,["high","none"]);
  const paused = await run();
  assert.equal(paused.type,"run.stopped");
  assert.match(paused.message.content,/尚未确认/u);
  assert.equal(efforts.length,4);
});

test("按指定卷型核验 19 题及分值，兼容自定义题量，真实双版编译和失败保护", { skip: requireHost("xelatex") }, async t => {
  const ctx = setup();
  t.after(ctx.cleanup);
  let n = 0;
  const types = ["single_choice","multi_choice","fill","solution"] as const;
  const sections: MathHandoutSectionInput[] = [
    [5,5,5,5,5,5,5,5], [6,6,6], [5,5,5], [13,15,15,17,17],
  ].map((scores,index)=>({
    title:["一、单选题","二、多选题","三、填空题","四、解答题"][index],
    questions: scores.map(score=>{
      const a = ++n;
      return { type:types[index],score,stem: index===1 ? "选出所有大于 " + a + " 的数。" : "计算 $" + a + "+1$ 的值。",
        options:index<2?[a+1,a+2,a,a-1].map(String):undefined, answer:index===0?"A":index===1?"AB":String(a+1),
        analysis:"① 由加法定义直接计算。\n[核验] ② 代入 " + a + " 验证。" };
    }),
  }));
  assert.deepEqual(validateExamSections(sections,true),[]);
  assert.deepEqual(validateExamSections(sections.slice(0,1),false),[]);
  const path = join(ctx.root,"exam.json");
  const args = { filePath:"exam.json", examProfile:"new_curriculum_2024" };
  writeFileSync(path,JSON.stringify({sections,title:"数学试卷"}));
  const result = await compileDualHandout({workspaceRoot:ctx.root,args});
  assert.ok(result.ok,result.output);
  assert.match(result.output,/19 题、150 分/u);
  const pdf = result.docBundle!.editions[0].pdfPath!;
  const bytes = readFileSync(pdf);
  assert.ok(result.docBundle!.editions[0].pageCount > 1);
  sections[0].questions[0].figurePath = "absent.png";
  writeFileSync(path,JSON.stringify({sections}));
  const missing = await compileDualHandout({workspaceRoot:ctx.root,args});
  assert.equal(missing.ok,false);
  assert.match(missing.output,/配图/u);
  assert.deepEqual(readFileSync(pdf),bytes);
  sections[3].questions.splice(1);
  assert.match(validateExamSections(sections,true).join(""),/15 题/u);
  sections[0].questions[0].score=3;
  assert.match(validateExamSections(sections,true).join(""),/分值/u);
});
