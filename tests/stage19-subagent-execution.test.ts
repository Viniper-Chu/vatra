import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { VatraDatabase } from "../src/backend/db";
import { createMemorySecretStore } from "../src/backend/keychain";
import { dispatchRpc } from "../src/backend/rpc-router";
import { RunManager } from "../src/backend/run-manager";
import { desktopOperationIssue, isMutatingToolCall } from "../src/backend/tools/tool-policy";
import { executeWorkspaceTool } from "../src/backend/workspace-tools";
import { fallbackPlan, planWasFulfilled } from "../src/backend/runtime/plan-execution";
import type {
  ChatMessage,
  ChatStreamEvent,
  PendingToolApproval,
  PermissionMode,
  WorkbenchArtifact,
} from "../src/shared/protocol";
import { splitMessageForInterleaving } from "../src/shared/turn-stream-split";
import { SCRATCH_ROOT } from "./helpers/scratch-dir";

type Request = { system: string; tools: string[]; last: {role: string; content: string}; model: string };
type Reply = string | { name: string; args: object };
const delegate = (titles = ["任务甲"]) => ({
  name: "delegate_subagents",
  args: { tasks: titles.map(title => ({ title, role: "researcher", prompt: title, readOnly:false })) },
});
const write = (path: string) => ({ name:"write_file", args:{path, content:"test result"} });

async function fixture(t: TestContext, respond: (r: Request) => Reply, mode: PermissionMode = "ask") {
  const temp = SCRATCH_ROOT;
  mkdirSync(temp,{recursive:true});
  const root = mkdtempSync(join(temp,"delegate-"));
  const ws = join(root,"workspace");
  mkdirSync(ws);
  const db = new VatraDatabase({dbPath:join(root,"test.sqlite")});
  const secrets = createMemorySecretStore();
  const runs = new RunManager(db, secrets, {approvalTimeoutMs:2500});
  const ctx = { db, runs, secrets };
  const calls: Request[] = [];
  const server = createServer(async (req,res)=>{
    if(req.method !== "POST") { res.end('{"data":[{"id":"demo"}]}'); return; }
    let text = "";
    for await(const chunk of req) text += chunk;
    const payload = JSON.parse(text);
    const r = {system:payload.messages[0].content, model:payload.model, last:payload.messages.at(-1),
      tools:(payload.tools ?? []).map((x:{function:{name:string}})=>x.function.name)};
    calls.push(r);
    const result = calls.length > 18 ? "停止测试。" : respond(r);
    const delta = typeof result === "string" ? {content:result} : {tool_calls:[
      {index:0, id:"same-provider-id",type:"function",function:{name:result.name,arguments:JSON.stringify(result.args)}}
    ]};
    res.writeHead(200,{"Content-Type":"text/event-stream"});
    res.end("data: "+JSON.stringify({choices:[{delta}]})+"\n\ndata: [DONE]\n\n");
  });
  await new Promise<void>(resolve=>server.listen(0,"127.0.0.1",resolve));
  t.after(()=>{ runs.dispose();db.close();server.closeAllConnections();server.close();rmSync(root,{recursive:true,force:true}); });
  const port = (server.address() as {port:number}).port;
  const connectionId = "mock";
  db.upsertConnection({name:"test",presetId:"openai",baseUrl:"http://127.0.0.1:"+port+"/v1",
    protocol:"openai-chat",models:[{id:"demo",label:"demo",supportedEfforts:["low"]}],
    defaultModelId:"demo",requiresApiKey:true,enabled:true},connectionId,false,true);
  // Memory-only key so the mock connection uses the same parallel dispatch as a hosted provider.
  await ctx.secrets.set(connectionId,"fake");
  const {summary} = await dispatchRpc(ctx,"sessions.create",{connectionId,modelId:"demo",permissionMode:mode,workspaceDir:ws});
  const sid=summary.id;
  const events: ChatStreamEvent[]=[];
  const run = async (content:string, approve?:(a:PendingToolApproval)=>void, artifactId?:string) => {
    const end=new Promise<ChatMessage>((resolve,reject)=>{
      const timer=setTimeout(()=>reject(new Error("run timeout")),12000);
      const off=ctx.runs.subscribe(sid,e=>{
        events.push(e);
        if(e.type==="tool.approval.requested") approve?.(e.approval);
        if(e.type==="run.error"||e.type==="run.stopped"||e.type==="run.completed"){
          clearTimeout(timer);off();resolve(e.message);
        }
      });
    });
    if(artifactId) await dispatchRpc(ctx,"plans.approve",{sessionId:sid,artifactId});
    else await dispatchRpc(ctx,"chat.send",{sessionId:sid,content});
    return end;
  };
  return {ctx,ws,sid,run,calls,events};
}

test("规划只读，批准后调研员继承执行工具和权限，计划拒绝话术不进入新轮",async t=>{
  const f=await fixture(t,r=>{
    if(r.system.includes("Researcher")) return r.last.role==="tool" ? "处理完毕。" : write("out.txt");
    if(r.system.includes("approved_plan")) return r.last.role==="tool" ? "已写入文件。" : delegate();
    return r.last.role==="tool" ? "没有终端执行权限，无法直接删除。" : delegate();
  },"full");
  const plan=await f.run("/plan 写入 out.txt");
  assert.equal(plan.subagentRuns?.[0].readOnlyReason,"phase");
  assert.equal(plan.subagentRuns?.[0].status,"error");
  assert(!existsSync(join(f.ws,"out.txt")));
  const art=f.ctx.db.getArtifact(plan.artifactIds![0])!;
  assert.doesNotMatch(art.content,/没有终端/u);
  const result=await f.run("",undefined,art.id);
  assert.equal(f.ctx.db.getArtifact(art.id)?.meta.approvalStatus,"completed");
  assert.equal(result.subagentRuns?.[0].permissionMode,"full");
  assert.equal(result.subagentRuns?.[0].readOnly,false);
  assert.equal(result.subagentRuns?.[0].status,"completed");
  assert.equal(readFileSync(join(f.ws,"out.txt"),"utf8"),"test result");
  assert(result.toolCalls.some(t=>t.subagentId && t.name==="write_file" && t.checkpointId));
  assert.equal(splitMessageForInterleaving(result).trailingToolCalls.length,0);
  const children=f.calls.filter(r=>r.system.includes("Researcher"));
  assert(!children[0].tools.includes("run_command"));
  assert(children.at(-1)!.tools.includes("run_command"));
  assert(!children.some(r=>r.tools.includes("delegate_subagents")));
  await assert.rejects(dispatchRpc(f.ctx,"plans.approve",{sessionId:f.sid,artifactId:art.id}),/重复提交/u);
});

test("双分支并发审批逐个出现，批准与拒绝互不影响，不重复执行",async t=>{
  const f=await fixture(t,r=>{
    if(r.system.includes("Researcher")) return r.last.role==="tool" ? "处理完毕。" : write(r.last.content.includes("任务甲")?"a.txt":"b.txt");
    return r.last.role==="tool" ? "已汇总。" : delegate(["任务甲","任务乙"]);
  });
  const approvals:PendingToolApproval[]=[];
  const result=await f.run("请分工",a=>{
    approvals.push(a);
    setTimeout(()=>f.ctx.runs.respondApproval(f.sid,a.id,a.target==="a.txt"?"approve_once":"deny"),90);
  });
  assert.equal(approvals.length,2);
  assert.equal(new Set(approvals.map(a=>a.toolCallId)).size,2);
  assert(approvals.every(a=>a.title.includes("[任务")));
  assert.deepEqual(f.events.filter(e=>e.type.includes("tool.approval")).map(e=>e.type),[
    "tool.approval.requested","tool.approval.resolved","tool.approval.requested","tool.approval.resolved"]);
  assert(existsSync(join(f.ws,"a.txt")));
  assert(!existsSync(join(f.ws,"b.txt")));
  assert.equal(result.subagentRuns?.find(r=>r.title==="任务乙")?.status,"error");
  assert.equal(result.toolCalls.filter(c=>c.name==="write_file").length,2);
});

test("单独停止等待审批的子任务，主任务继续，其他分支仍可写入",async t=>{
  const f=await fixture(t,r=>{
    if(r.system.includes("Researcher")) return r.last.role==="tool" ? "处理完毕。" : write(r.last.content.includes("任务甲")?"a.txt":"b.txt");
    return r.last.role==="tool" ? "已汇总。" : delegate(["任务甲","任务乙"]);
  });
  const result=await f.run("请分工",a=>{
    if(a.target==="b.txt") {f.ctx.runs.respondApproval(f.sid,a.id,"approve_once");return;}
    const child=f.events.find(e=>e.type==="subagent.updated" && e.subagent.title==="任务甲");
    if(child?.type==="subagent.updated") void dispatchRpc(f.ctx,"chat.stopSubagent",{sessionId:f.sid,subagentId:child.subagent.id});
  });
  assert.equal(result.status,"completed");
  assert.equal(result.subagentRuns?.find(r=>r.title==="任务甲")?.status,"stopped");
  assert(!existsSync(join(f.ws,"a.txt")));
  assert(existsSync(join(f.ws,"b.txt")));
  assert.equal(f.ctx.runs.getPendingApproval(f.sid),null);
  assert(!result.toolCalls.some(c=>c.status==="awaiting_approval" || c.status==="running"));
});

test("设置只读不能由模型放宽，关闭限制后可执行并返回命令结果",async t=>{
  const f=await fixture(t,r=>{
    if(r.system.includes("Researcher")) return r.last.role==="tool" ? "已检查。" : {name:"run_command",args:{command:"printf checked"}};
    return r.last.role==="tool" ? "已汇总。" : delegate();
  },"full");
  await dispatchRpc(f.ctx,"settings.update",{subagentAccess:"read_only"});
  const ro=await f.run("只读检查");
  assert.equal(ro.subagentRuns?.[0].readOnlyReason,"settings");
  assert(!ro.toolCalls.some(c=>c.name==="run_command"));
  await dispatchRpc(f.ctx,"settings.update",{subagentAccess:"inherit"});
  const rw=await f.run("委派执行");
  assert.equal(rw.subagentRuns?.[0].readOnly,false);
  assert.match(rw.toolCalls.find(c=>c.name==="run_command")!.output!,/checked/);
});

test("复验目录过滤、终端窗口绕行、拒绝报告与未执行计划",async t=>{
  const f=await fixture(t,()=>"未执行。");
  mkdirSync(join(f.ws,"__pycache__"));
  const result=await executeWorkspaceTool({name:"list_files",workspaceRoot:f.ws,parsedArgs:{path:"."},signal:new AbortController().signal});
  assert.match(result.output,/已过滤 1/u);
  assert.notEqual(result.output,"（空目录）");
  const check=(toolName:string,args:object)=>desktopOperationIssue({serverId:"local-cua-driver",toolName,arguments:args},"清理旧文件");
  assert(check("launch_app",{bundle_id:"com.apple.Terminal"}));
  assert(check("run_steps",{steps:[{tool:"type_text",args:{text:"cd project && ls test"}}]}));
  assert(check("kill_app",{pid:13}));
  assert.equal(check("get_window_state",{}),undefined);
  assert(isMutatingToolCall("math_doc_manage",{action:"lint_typography",applyFix:true}));
  const fake={content:"已完成。",toolCalls:[]} as unknown as ChatMessage;
  assert.equal(planWasFulfilled({title:"删除旧文件",content:"清理旧文件"} as WorkbenchArtifact,fake),false);
  assert.doesNotMatch(fallbackPlan("整理文件",fake,"当前会话没有终端执行权限。"),/没有终端/u);
});

test("只查目录却声称已删除，不应标记子任务或计划完成", async t=>{
  const f=await fixture(t,r=>{
    if(r.system.includes("Researcher")) return r.last.role==="tool" ? "已删除文件。" : {name:"run_command",args:{command:"ls -la"}};
    if(r.system.includes("approved_plan")) return r.last.role==="tool" ? "已处理。" : delegate(["删除旧文件"]);
    return "1. 核对目标\n2. 删除旧文件\n3. 复验目录";
  },"full");
  const plan=await f.run("/plan 删除旧文件");
  const art=f.ctx.db.getArtifact(plan.artifactIds![0])!;
  const result=await f.run("",undefined,art.id);
  assert.equal(f.ctx.db.getArtifact(art.id)?.meta.approvalStatus,"incomplete");
  assert.equal(result.subagentRuns?.[0].status,"error");
  assert(!result.subagentRuns?.[0].retried);
  assert(!result.taskSteps?.every(step=>step.status==="done"));
});

test("切换权限后旧会话允许失效，审批期间切换只读阻止写入", async t=>{
  let path="initial.txt";
  const f=await fixture(t,r=>{
    if(r.system.includes("Researcher")) return r.last.role==="tool" ? "已检查。" : write(path);
    return r.last.role==="tool" ? "已汇总。" : delegate();
  });
  await f.run("委派任务",a=>f.ctx.runs.respondApproval(f.sid,a.id,"approve_session"));
  assert(existsSync(join(f.ws,path)));
  for (const permissionMode of ["full","ask"] as const) {
    await dispatchRpc(f.ctx,"sessions.updateAccess",{sessionId:f.sid,permissionMode});
  }
  path="blocked.txt";
  let requested=false;
  const answer=await f.run("再次分工",a=>{
    requested=true;
    void dispatchRpc(f.ctx,"settings.update",{subagentAccess:"read_only"}).then(()=>{
      f.ctx.runs.respondApproval(f.sid,a.id,"approve_once");
    });
  });
  assert(requested);
  assert.equal(answer.subagentRuns?.[0].status,"error");
  assert(!existsSync(join(f.ws,path)));
});
