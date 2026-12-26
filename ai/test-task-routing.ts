import test,{type TestContext} from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import {tmpdir} from "node:os";
import {TaskStore} from "../modes/task-store.js";
import {ModelGateway,RoutingSession,type Request} from "./model-gateway.js";
import {RoutingPaused} from "./model-errors.js";
import {modelCommand} from "./model-commands.js";
import type {PoolInput} from "./model-pool.js";
import {reservation,type Spending} from "./task-routing.js";

process.env.OPENROUTER_API_KEY="fixture-only-key";
process.env.DOTENV_CONFIG_PATH=process.platform==="win32" ? "NUL" : "/dev/null";
const request:Request={purpose:"code",signal:new AbortController().signal};
const fast={id:"test/fast:free",billing:"free" as const,inputCost:0,outputCost:0,tools:true,context:8192};
const deep={...fast,id:"test/deep:free",context:65536,reasoning:true,quality:0.9,structured:true};
const paid={id:"test/priced",billing:"paid" as const,inputCost:0.000001,outputCost:0.000003,
  context:8000,maxOutput:1000,tools:true,structured:true};
const selected=({model}:{model:{id:string}})=>Promise.resolve(model.id);

test("adaptive routing considers complexity, context, observed latency and reliability",async()=>{
  const gateway=new ModelGateway({models:[fast,deep],strategy:"adaptive"});
  const h=gateway.health.get(deep.id)!;
  h.latencyMs=9000;
  gateway.health.get(fast.id)!.latencyMs=70;
  const session=new RoutingSession(gateway);
  assert.equal(await session.request({...request,purpose:"chat"},selected),fast.id);
  assert.equal(await session.request({...request,purpose:"debug"},selected),deep.id);
  assert.equal(await session.request({...request,preferredContext:10000},selected),deep.id);
  assert.equal(await session.request({...request,purpose:"plan"},selected),deep.id);
  h.failures=100;
  assert.equal(await session.request(request,selected),fast.id);
  assert.match(session.history[0]!.reason!,/adaptive.*simple.*tools/);
});

test("task profiles remain independent and cannot expand during recovery",async()=>{
  const gateway=new ModelGateway({models:[fast,deep],profiles:{
    quick:{models:[fast.id],maxRequests:1},analysis:{models:[deep.id],maxReportedTokens:12},
  }});
  const a=new RoutingSession(gateway),b=new RoutingSession(gateway);
  await a.useProfile("quick");
  await b.useProfile("analysis");
  assert.deepEqual(await Promise.all([a.request(request,selected),b.request(request,selected)]),[fast.id,deep.id]);
  await assert.rejects(a.request(request,selected),/request budget/);
  assert.equal(b.tokenLimit,12);
  await assert.rejects(b.useProfile("quick"),/before starting/);
  assert.match(await modelCommand("/model profiles",gateway),/quick.*fast/);
  const restored=new RoutingSession(gateway);
  await restored.useProfile("quick",undefined,a.policy);
  assert.equal(await restored.request(request,selected),fast.id);
  const other=new ModelGateway({models:[fast,deep],profiles:{quick:{models:[fast.id,deep.id]}}});
  await assert.rejects(new RoutingSession(other).useProfile("quick",undefined,a.policy),/changed/);
  await assert.rejects(new RoutingSession(gateway).useProfile("constructor"),/Unknown/);
  await assert.rejects(new RoutingSession(gateway).useProfile("absent"),/Unknown/);
});

test("queued requests recheck request and token ceilings after acquiring a slot",async()=>{
  for (const limit of ["maxRequests","maxReportedTokens"]) {
    const gateway=new ModelGateway({models:[fast],concurrency:1,[limit]:1});
    const session=new RoutingSession(gateway);
    const first=session.request(request,async a=>a.usage({inputTokens:1,outputTokens:1}));
    const second=session.request(request,async()=>assert.fail("Exceeded queue budget"));
    await first;
    await assert.rejects(second,/budget exhausted/);
    assert.equal(session.requests,1);
  }
});

function fixture(t:TestContext,settings:Partial<PoolInput>={}) {
  const root=fs.mkdtempSync(path.join(tmpdir(),"kyro-spend-"));
  const store=new TaskStore(root);
  const second=new TaskStore(root);
  t.after(()=>{store.close();second.close();fs.rmSync(root,{recursive:true,force:true});});
  const make=(db:TaskStore,agree=true):Spending=>({
    confirm:async message=>{
      assert.match(message,/Paid OpenRouter task/);
      assert.match(message,/test\/priced/);
      return agree;
    },
    ledger:db.spending,
  });
  let now=Date.UTC(2026,11,26);
  const gateway=new ModelGateway({
    models:[fast,paid],providerOptions:{openrouter:{workspaces:[root]}},
    maxDailyCostUsd:0.015,profiles:{metered:{models:[paid.id],maxCostUsd:0.015}},...settings,
  },{now:()=>now});
  const create=()=>{const session=new RoutingSession(gateway);session.bindWorkspace(root);return session;};
  return {store,second,make,gateway,create,advance:()=>{now+=86_400_000;}};
}

test("paid, unknown and mixed pricing stay unavailable without exact configuration and consent",async t=>{
  const {create,store,make,gateway}=fixture(t);
  assert.equal(await create().request(request,selected),fast.id);
  await assert.rejects(create().useProfile("metered"),/explicit confirmation/);
  await assert.rejects(create().useProfile("metered",make(store,false)),/declined/);
  await assert.rejects(new RoutingSession(gateway).useProfile("metered",make(store)),/authorized CLI/);
  for (const model of [paid,{...paid,billing:"unknown" as const}]) {
    assert.throws(()=>new ModelGateway({models:[model],profiles:{bad:{models:[model.id]}}}),/billing/);
  }
  assert.throws(()=>new ModelGateway({models:[paid],profiles:{bad:{models:[paid.id],maxCostUsd:1}}}),/billing/);
  const session=create();
  await session.useProfile("metered",make(store));
  await assert.rejects(create().useProfile("metered",make(store),session.policy),/authorization/);
  await modelCommand("/model free",gateway);
  await assert.rejects(session.request(request,selected),RoutingPaused);
  assert.equal(store.spending.total("2026-12-26"),0);
});

test("reservations reconcile once with complete usage and persist conservatively on missing reports",async t=>{
  const {create,store,make,gateway}=fixture(t);
  const session=create();
  await session.useProfile("metered",make(store));
  const before=reservation(gateway.config.models[1]!);
  const day="2026-12-26";
  await session.request(request,async a=>{
    assert.equal(a.model.id,paid.id);
    assert.equal(store.spending.total(day),before);
    a.usage({inputTokens:100,outputTokens:10});
    a.usage({inputTokens:10,outputTokens:1});
  });
  assert.equal(session.reportedTokens,110);
  assert.equal(session.costMicros,130);
  await session.request(request,async a=>a.usage({inputTokens:0,outputTokens:0}));
  assert.equal(store.spending.total(day),before+130);
  assert.equal(session.missingUsage,1);
  await assert.rejects(session.request(request,selected),/Task model cost budget/);
  assert.equal(session.requests,2);
});

test("daily debits are shared across SQLite connections, survive cancellation and reset on UTC rollover",async t=>{
  const {create,store,second,make,advance}=fixture(t);
  const first=create(),other=create();
  await first.useProfile("metered",make(store));
  await other.useProfile("metered",make(second));
  const controller=new AbortController();
  await assert.rejects(first.request({...request,signal:controller.signal},async a=>{
    controller.abort();
    a.usage({inputTokens:1,outputTokens:2});
  }),/abort/i);
  assert.ok(second.spending.total("2026-12-26")>=10000);
  await assert.rejects(other.request(request,selected),/Daily model cost budget/);
  assert.equal(other.requests,0);
  advance();
  assert.equal(await other.request(request,selected),paid.id);
});

test("cost ranking chooses the smaller authorized reservation and never falls through to a free alias",async t=>{
  const cheap={...paid,id:"test/economy",context:4000};
  const {store,make,create}=fixture(t,{models:[fast,paid,cheap],maxDailyCostUsd:0.1,
    profiles:{metered:{models:[paid.id,cheap.id],maxCostUsd:0.1,strategy:"cost"}}});
  const s=create();
  await s.useProfile("metered",make(store));
  const ids:string[]=[];
  await assert.rejects(s.request(request,async a=>{ids.push(a.model.id);throw {status:503};}),RoutingPaused);
  assert.deepEqual(ids,[cheap.id,paid.id]);
  assert.equal(s.missingUsage,2);
});

test("a confirmed profile uses the SDK with the selected model and accounts for structured usage",async t=>{
  const {make,create,store}=fixture(t);
  const session=create();
  await session.useProfile("metered",make(store));
  const {Planner}=await import("../modes/planner/planner.js");
  const planner=new Planner(store);
  const sent:string[]=[];
  t.mock.method(globalThis,"fetch",async (url:string,init:RequestInit)=>{
    sent.push(url);
    assert.equal(JSON.parse(String(init.body)).model,paid.id);
    const content=JSON.stringify({title:"Read",steps:[{id:"one",description:"Inspect the README",dependencies:[]}]});
    return Response.json({id:"test",model:paid.id,created:1,object:"chat.completion",
      choices:[{index:0,message:{role:"assistant",content},finish_reason:"stop"}],
      usage:{prompt_tokens:100,completion_tokens:10,total_tokens:110}});
  });
  const plan=await planner.createPlan("Inspect the README",session);
  assert.equal(plan.steps[0]?.id,"one");
  assert.deepEqual(sent,["https://openrouter.ai/api/v1/chat/completions"]);
  assert.equal(session.costMicros,130);
  assert.equal(session.reportedTokens,110);
});

test("daily headroom filters expensive models before dispatch and a finished attempt loses authority",async t=>{
  const cheaper={...paid,id:"test/compact",context:4000};
  const {store,make,create}=fixture(t,{models:[paid,cheaper],
    profiles:{metered:{models:[paid.id,cheaper.id],maxCostUsd:1,strategy:"priority"}}});
  store.spending.reserve("2026-12-26",8000,15000);
  const session=create();
  await session.useProfile("metered",make(store));
  let authorize!:()=>boolean;
  const id=await session.request(request,async attempt=>{
    authorize=attempt.authorize;
    assert.equal(authorize(),true);
    return attempt.model.id;
  });
  assert.equal(id,cheaper.id);
  assert.equal(authorize(),false);
  assert.ok(store.spending.total("2026-12-26")<=15000);
  await assert.rejects(session.request(request,selected),/Daily model cost budget/);
});

test("the sample pool parses and keeps both task profiles free",async()=>{
  const example=JSON.parse(fs.readFileSync(new URL("../docs/model-pool.example.json",import.meta.url),"utf8"));
  // Replace example Windows-only paths before exercising canonical path resolution on other hosts.
  example.localWorkspaces=[];
  for (const provider of ["openrouter","gemini","groq"]) example.providerOptions[provider].workspaces=[process.cwd()];
  const gateway=new ModelGateway(example);
  assert.equal(gateway.config.maxDailyCostUsd,0);
  const review=new RoutingSession(gateway);
  await review.useProfile("review");
  assert.equal(review.policy?.paid,false);
  assert.equal(review.requestLimit,12);
  assert.equal(await review.request(request,selected),"openrouter/free");
  const local=new RoutingSession(gateway);
  await local.useProfile("local");
  assert.equal(local.policy?.paid,false);
  assert.equal(await local.request({...request,purpose:"inspect"},selected),"replace-with-installed-local-model");
});
