import test,{type TestContext} from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import {tmpdir} from "node:os";
import path from "node:path";
import {ModelGateway,RoutingSession} from "../../ai/model-gateway.js";
import {modelCommand} from "../../ai/model-commands.js";
import {TaskStore} from "../task-store.js";
import {runTeam} from "./coordinator.js";
import {boundary,correct,drafts,prepare,replay} from "./fixtures.js";
import {snapshot} from "./contract.js";
import {verify} from "./verify.js";

process.env.DOTENV_CONFIG_PATH=process.platform==="win32" ? "NUL" : "/dev/null";
process.env.OPENROUTER_API_KEY="fixture-team-key";
delete process.env.KYRO_MODEL_POOL;

function setup(t:TestContext) {
  const parent=fs.mkdtempSync(path.join(tmpdir(),"kyro-test-team-"));
  const root=prepare(parent);
  const store=new TaskStore(path.join(parent,"state"));
  t.after(()=>{store.close();fs.rmSync(parent,{recursive:true,force:true});});
  const file=path.join(root,"shipping.mjs");
  const manifest=path.join(root,"kyro.team.json");
  const controller=new AbortController();
  const options={store,owner:"cli",signal:controller.signal,approve:async()=>true};
  const read=()=>fs.readFileSync(file,"utf8");
  return {store,root,file,manifest,options,controller,read,before:read()};
}

const model={id:"test/coder:free",structured:true,billing:"free" as const,inputCost:0,outputCost:0};
const reviewer={...model,id:"test/review:free",tasks:["review"]};

test("the same draft fails solo and passes with independent evidence, one revision and one rollbackable write",async t=>{
  const {store,root,read,before,options,manifest}=setup(t);
  const original=fs.readFileSync(manifest);
  const fixture=replay(drafts.threshold);
  const solo=await runTeam(root,{...options,solo:true,fixture});
  assert.equal(solo.completed,false);
  assert.equal(solo.passed,3);
  assert.equal(solo.roles.reviewer.calls,0);
  assert.equal(read(),before);
  const approvals:string[][]=[];
  const team=await runTeam(root,{...options,fixture,approve:async actions=>{
    assert.equal(read(),before);
    approvals.push(actions.map(a=>a.type));
    return true;
  }});
  assert.deepEqual(approvals,[["tool_execute"],["tool_execute"],["file_modify"]]);
  assert.equal(team.completed,true);
  assert.equal(team.passed,5);
  assert.equal(team.roles.coder.calls,2);
  assert.equal(team.roles.reviewer.calls,1);
  assert.equal(read(),correct);
  assert.deepEqual(fs.readFileSync(manifest),original);
  const saved=store.inspect("cli",team.id);
  assert.equal(saved.status,"completed");
  assert.equal(saved.data.actions.filter(a=>a.type==="file_modify").length,1);
  assert.match(store.summary("cli",team.id),/revision requested/);
  assert.doesNotMatch(JSON.stringify(saved),/export function shipping/);
  await store.changes("cli",team.id).rollback(["shipping.mjs"],async()=>true,options.signal);
  assert.equal(read(),before);
});

test("review cannot approve a candidate that fails an independent acceptance check",async t=>{
  const {options,root,before,read,store}=setup(t);
  const failed=await runTeam(root,{...options,fixture:replay(drafts.invalid)});
  assert.equal(failed.completed,false);
  assert.equal(failed.passed,4);
  assert.match(store.summary("cli",failed.id),/invalid subtotal/);
  assert.equal(read(),before);
});

test("conflicting probes, alternate targets and writes from a reviewer fail before execution",async t=>{
  const {root,before,read,options}=setup(t);
  const draft={file:"shipping.mjs",source:correct};
  let approvals=0;
  for (const answer of [
    {summary:"Conflict",probes:[{name:"bad",args:[5000,true],expected:0}]},
    {summary:"No",probes:[],source:correct}, {file:"other.mjs",source:correct},
  ]) {
    await assert.rejects(runTeam(root,{...options,approve:async()=>{approvals++;return true;},
      fixture:a=>a.role==="reviewer" || "file" in answer ? answer : draft}),/Conflicting|invalid-output|target/);
  }
  assert.equal(approvals,0);
  assert.equal(read(),before);
});

test("declines, stale code, an edited contract and cancellation cannot install proposed code",async t=>{
  for (const scenario of ["run","write","source","contract","cancel"]) {
    const {root,file,manifest,controller,before,read,options}=setup(t);
    await assert.rejects(runTeam(root,{...options,fixture:replay(correct),approve:async actions=>{
      if (scenario==="run") return false;
      if (actions[0]?.type==="file_modify") {
        if (scenario==="write") return false;
        if (scenario==="source") fs.writeFileSync(file,"manual");
        if (scenario==="contract") fs.appendFileSync(manifest," ");
        if (scenario==="cancel") controller.abort();
      }
      return true;
    }}),/rejected|changed|abort/i);
    assert.equal(read(),scenario==="source" ? "manual" : before);
  }
});

test("reject stale model context, unsafe paths, duplicate cases, known secrets and hard links",async t=>{
  const {root,file,manifest,options,before,read}=setup(t);
  const input=JSON.parse(fs.readFileSync(manifest,"utf8"));
  for (const data of [{...input,file:"../other.mjs"},{...input,goal:"fixture-team-key"},
    {...input,acceptance:input.examples},{...input,file:"node_modules/x.mjs"}]) {
    fs.writeFileSync(manifest,JSON.stringify(data));
    assert.throws(()=>snapshot(root));
  }
  fs.writeFileSync(manifest,JSON.stringify(input));
  await assert.rejects(runTeam(root,{...options,confirmContext:async()=>{
    fs.appendFileSync(manifest," ");
    return true;
  }}),/changed/);
  assert.equal(read(),before);
  fs.linkSync(file,path.join(root,"alias.mjs"));
  assert.throws(()=>snapshot(root),/regular/);
});

test("provider adapters receive separate role assignments and never receive hidden checks",async t=>{
  const {root,options,read}=setup(t);
  const gateway=new ModelGateway({models:[{...model,tasks:["code"]},reviewer],strategy:"adaptive"});
  const routing=new RoutingSession(gateway);
  const sent:string[]=[];
  t.mock.method(globalThis,"fetch",async (_url:string,init:RequestInit)=>{
    const body=JSON.parse(String(init.body));
    assert.doesNotMatch(String(init.body),/invalid subtotal|below threshold|large express|fixture-team-key/);
    const request=JSON.parse(body.messages.at(-1).content);
    assert.equal(request.context.acceptance,undefined);
    assert.equal(body.messages.length,2);
    sent.push(request.role+" "+body.model);
    if (request.role==="reviewer") {
      assert.equal(request.candidate,drafts.threshold);
      assert.equal(request.revision,undefined);
    }
    if (request.revision) assert.equal(request.revision.failures[0].actual,750);
    const payload=request.role==="reviewer" ? boundary :
      {file:"shipping.mjs",source:request.revision ? correct : drafts.threshold};
    return Response.json({id:"test",model:body.model,created:1,object:"chat.completion",
      choices:[{index:0,message:{role:"assistant",content:JSON.stringify(payload)},finish_reason:"stop"}],
      usage:{prompt_tokens:100,completion_tokens:50,total_tokens:150}});
  });
  const result=await runTeam(root,{...options,routing,confirmContext:async text=>{
    assert.match(text,/test\/coder:free/);
    assert.match(text,/test\/review:free/);
    return true;
  }});
  assert.equal(result.completed,true);
  assert.deepEqual(sent,["coder "+model.id,"reviewer "+reviewer.id,"coder "+model.id]);
  assert.equal(result.roles.coder.tokens,300);
  assert.equal(result.roles.reviewer.tokens,150);
  assert.equal(result.tokens,450);
  assert.equal(read(),correct);
});

test("context refusal prevents traffic and exhausted reviewer budget stops without falling through",async t=>{
  const {root,options,read,before}=setup(t);
  const gateway=new ModelGateway({models:[model,reviewer,{...model,id:"test/third:free"}]});
  const ids:string[]=[];
  t.mock.method(globalThis,"fetch",async (_url:string,init:RequestInit)=>{
    const body=JSON.parse(String(init.body));
    ids.push(body.model);
    if (ids.length>1) return Response.json({error:{message:"model specific limit"}},{status:429});
    return Response.json({id:"test",model:body.model,created:1,object:"chat.completion",
      choices:[{index:0,message:{role:"assistant",content:JSON.stringify({file:"shipping.mjs",source:correct})},finish_reason:"stop"}]});
  });
  const routing=new RoutingSession(gateway);
  await assert.rejects(runTeam(root,{...options,routing,confirmContext:async()=>false}),/declined/);
  assert.equal(ids.length,0);
  await assert.rejects(runTeam(root,{...options,routing,confirmContext:async()=>true}),/budget exhausted/);
  assert.equal(ids.length,3);
  assert.equal(read(),before);
  await modelCommand("/model local",gateway);
  await assert.rejects(runTeam(root,{...options,routing:new RoutingSession(gateway)}),/structured models/);
});

test("verifier rejects missing output, invalid scalar results and attempted filesystem writes",async t=>{
  const {root,options}=setup(t);
  const {examples}=snapshot(root).context;
  const inspect='export const env=()=>[typeof process,typeof require,typeof fetch].join(",");';
  assert.deepEqual(await verify(inspect,"env",[{name:"globals",args:[],expected:"undefined,undefined,undefined"}],options.signal),[]);
  for (const source of [
    "process.exit(0)",
    "export const shipping=()=>NaN;",
    'import fs from "node:fs";fs.writeFileSync("unexpected","x");export const shipping=()=>0;',
  ]) await assert.rejects(verify(source,"shipping",examples,options.signal),/Candidate failed/);
});
