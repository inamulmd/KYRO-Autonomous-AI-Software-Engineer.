import test, {type TestContext} from "node:test";
import assert from "node:assert/strict";
import {mkdtempSync, readFileSync, rmSync, readdirSync, writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {ModelGateway, RoutingSession, type Request} from "./model-gateway.js";
import {ModelFailure, RoutingPaused} from "./model-errors.js";
import {modelCommand} from "./model-commands.js";
import {fitMessages} from "./context.js";
import {Planner} from "../modes/planner/planner.js";
import type {PoolInput} from "./model-pool.js";

process.env.DOTENV_CONFIG_PATH = process.platform === "win32" ? "NUL" : "/dev/null";
process.env.OPENROUTER_API_KEY = "offline";
const free = (name:string) => ({
  id:"test/" + name + ":free", billing:"free" as const, inputCost:0, outputCost:0,
  structured:true, tools:true, cooldownMs:100,
});
const [a,b,c] = [free("a"),free("b"),free("c")] as const;
const request: Request = {purpose:"code",signal:new AbortController().signal};
function setup(settings:Partial<PoolInput> = {}) {
  let now = 1000;
  const gateway = new ModelGateway({models:[a,b,c],...settings},{now:()=>now,random:()=>0});
  return { gateway, session:new RoutingSession(gateway), advance:(ms:number)=> { now+=ms; } };
}

test("01 primary succeeds with usage accounting",async () => {
  const {session,gateway} = setup();
  assert.equal(await session.request(request,async ({model,usage})=>{
    usage({inputTokens:30,outputTokens:7});
    return model.id;
  }), a.id);
  assert.equal(session.requests,1);
  assert.equal(gateway.health.get(a.id)?.inputTokens,30);
  assert.equal(gateway.health.get(a.id)?.outputTokens,7);
});

test("02,03,13,14 model 429 honors Retry-After and re-enters after cooldown",async () => {
  const {session,gateway,advance} = setup();
  const result = await session.request(request, async ({model}) => {
    if (model.id === a.id) throw {statusCode:429,responseHeaders:{"Retry-After":"5"}};
    return model.id;
  });
  assert.equal(result,b.id);
  assert.equal(gateway.health.get(a.id)?.cooldownUntil,6000);
  const pick = () => new RoutingSession(gateway).request(request,async ({model})=>model.id);
  advance(4999);
  assert.equal(await pick(),b.id);
  advance(1);
  assert.equal(await pick(),a.id);
  assert.equal(await session.request(request,async ({model})=>model.id), b.id);
});

test("05 all fail, wait for authorized resume with unchanged budget",async()=>{
  const {gateway,advance}=setup();
  let pauses=0;
  const session=new RoutingSession(gateway,{pause:async error=>{
    assert.equal(error.retryAt,1100);
    pauses++;
    advance(100);
    return true;
  }});
  const result=await session.request(request,async ({model})=>{
    if (!pauses) throw {status:502};
    return model.id;
  });
  assert.equal(result,a.id);
  assert.equal(pauses,1);
  assert.equal(session.requests,4);
});

test("06 stalled provider times out and late output has no authority",async()=>{
  const {session}=setup({models:[{...a,timeoutMs:10},b]});
  const result=await session.request(request,async ({model})=>{
    if (model.id===a.id) return new Promise<string>(()=>{});
    return model.id;
  });
  assert.equal(result,b.id);
  assert.equal(session.history[1]?.reason,"timeout");
});

test("07 invalid structured output is bounded",async()=>{
  const {session}=setup({maxAttempts:2});
  await assert.rejects(session.request({...request,purpose:"plan"},async()=>{
    throw {name:"AI_NoObjectGeneratedError"};
  }),RoutingPaused);
  assert.equal(session.requests,2);
});

test("08,09 incompatible, disabled, paid, unknown price and unauthorized options receive no calls",async()=>{
  const {session}=setup({models:[{...free("plain"),tools:false},{...free("off"),enabled:false},
    {...free("paid"),billing:"paid"},{...free("unknown"),outputCost:undefined},
    {...free("wrong"),provider:"unapproved"},{...free("priced"),id:"vendor/paid"},c]});
  assert.equal(await session.request(request,async ({model})=>model.id),c.id);
  assert.equal(session.requests,1);
});

test("15 shared quotas pause without trying other models or exposing credentials",async()=>{
  const {session,gateway}=setup();
  await assert.rejects(session.request(request,async ()=>{
    throw {statusCode:429,message:"daily quota exceeded SECRET",responseHeaders:{"retry-after":"90"}};
  }),RoutingPaused);
  assert.equal(session.requests,1);
  assert.equal(gateway.providers.get("openrouter"),91000);
  assert.ok(!JSON.stringify(session.history).includes("SECRET"));
  await assert.rejects(new RoutingSession(gateway).request(request,async()=>assert.fail()),RoutingPaused);
});

test("16 cancellation prevents the next attempt",async()=>{
  const {session}=setup();
  const controller = new AbortController();
  await assert.rejects(session.request({...request,signal:controller.signal},async()=>{
    controller.abort();
    throw {status:500};
  }), /abort/i);
  assert.equal(session.requests,1);
});

test("18 global request budget is enforced across fallback attempts",async()=>{
  const {session}=setup({maxRequests:2});
  await assert.rejects(session.request(request,async()=>{throw {status:503};}),/budget exhausted/);
  assert.equal(session.requests,2);
});

test("authentication, billing, configuration and permissions are terminal",async()=>{
  for (const status of [400,401,402,403]) {
    const {session}=setup();
    await assert.rejects(session.request(request,async()=>{throw {status};}),ModelFailure);
    assert.equal(session.requests,1);
  }
});

test("queued cancellation releases its place and cannot invoke the adapter",async()=>{
  const {gateway,session}=setup({concurrency:1});
  let release!:()=>void;
  const held = new Promise<void>(resolve=>{release=resolve;});
  const first=session.request(request,async()=>held);
  const next=new RoutingSession(gateway);
  const controller = new AbortController();
  const waiting=next.request({...request,signal:controller.signal},async()=>assert.fail());
  controller.abort();
  await assert.rejects(waiting,/abort/i);
  release();
  await first;
  assert.equal(await next.request(request,async()=>1),1);
  assert.equal(next.requests,1);
});

test("manual selection, disabling, priority ordering and free-only controls",async()=>{
  const {gateway}=setup();
  await modelCommand("/model use " + b.id,gateway);
  const pick=()=>new RoutingSession(gateway).request(request,async ({model})=>model.id);
  assert.equal(await pick(),b.id);
  await modelCommand("/model disable " + b.id,gateway);
  await assert.rejects(pick(),RoutingPaused);
  await modelCommand("/model fallback " + c.id,gateway);
  assert.equal(await pick(),c.id);
  assert.match(await modelCommand("/model budget",gateway),/USD 0/);
});

test("smaller context retains user goal, tool IDs and evidence without mutating history",()=>{
  const goal = "Keep a.txt intact";
  const input = {content:"z".repeat(5000)};
  const messages=fitMessages([{role:"user",content:goal},
    {role:"assistant",content:[{type:"tool-call",toolName:"create_file",toolCallId:"id",input}]},
    {role:"tool",content:[{type:"tool-result",toolName:"create_file",toolCallId:"id",
      output:{type:"text",value:"Verified 5000 bytes"}}]}],800);
  assert.equal(messages[0]?.content,goal);
  assert.match(JSON.stringify(messages),/Verified 5000 bytes/);
  assert.equal(input.content.length,5000);
  assert.throws(()=>fitMessages(messages,1),/context/);
});

function workspace(t:TestContext) {
  const root=mkdtempSync(join(tmpdir(),"kyro-routing-"));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  return root;
}

function stream(create:boolean) {
  const event = (delta:object,finish_reason:string|null=null) =>
    "data: " + JSON.stringify({id:"mock",model:"mock",created:1,object:"chat.completion.chunk",
      choices:[{index:0,delta,finish_reason}]}) + "\n\n";
  const calls = [{index:0,id:"write",type:"function",function:{
    name:"create_file",arguments:JSON.stringify({path:"answer.txt",content:"42"})
  }},{index:1,id:"shell",type:"function",function:{
    name:"execute_shell",arguments:JSON.stringify({command:"echo done >> count.txt"})
  }}];
  const body=create ? event({role:"assistant",tool_calls:calls}) + event({},"tool_calls")
    : event({role:"assistant",content:"Verified."}) + event({},"stop");
  return new Response(body+"data: [DONE]\n\n",{headers:{"content-type":"text/event-stream"}});
}

test("04,10,11,12 SDK A writes once, A 429, B 503, C verifies the original plan",async t=>{
  const {session,gateway}=setup();
  const root=workspace(t);
  const goal='Create a file named answer.txt containing exactly "42"';
  const planner=new Planner();
  const plan=planner.createPlanFromSteps(goal,[{id:"one",description:goal,dependencies:[]}]);
  const ids:string[]=[];
  const contexts:string[]=[];
  t.mock.method(globalThis,"fetch",async (_url:string,init:RequestInit)=>{
    const body=JSON.parse(String(init.body));
    ids.push(body.model);
    contexts.push(JSON.stringify(body.messages));
    if (ids.length===1) return stream(true);
    if (ids.length===4) return stream(false);
    const status=ids.length===2 ? 429 : 503;
    return Response.json({error:{code:status,message:"model temporarily overloaded"}},{status});
  });
  let approvals=0;
  const result=await planner.runPlan(plan.id,async actions=>{
    approvals++;
    assert.deepEqual(actions.map(x=>x.type),["file_create","tool_execute"]);
    assert.ok(actions.every(x=>x.taskId===plan.id && x.workspace===root));
    return true;
  },root,{routing:session});
  assert.equal(result.status,"completed",JSON.stringify({ids,events:session.history,error:result.steps[0]?.error}));
  assert.deepEqual(ids,[a.id,a.id,b.id,c.id]);
  assert.equal(approvals,1);
  assert.equal(contexts[1],contexts[2]);
  assert.equal(contexts[2],contexts[3]);
  assert.match(contexts[3]!,/Verified 2 bytes/);
  assert.match(contexts[3]!,/answer.txt/);
  assert.deepEqual(result.routingHistory?.filter(e=>e.event==="switch").map(e=>e.model),[b.id,c.id]);
  assert.equal(gateway.health.get(c.id)?.verified,1);
  assert.equal(readFileSync(join(root,"answer.txt"),"utf8"),"42");
  assert.equal(readFileSync(join(root,"count.txt"),"utf8").trim(),"done");
  assert.equal(readdirSync(root).length,2);
});

test("Planner routes malformed structured output to another compatible model",async t=>{
  const {session} = setup({models:[{...free("tools-only"),structured:false},a,b]});
  const requested:string[]=[];
  t.mock.method(globalThis,"fetch",async (_url:string,init:RequestInit)=>{
    requested.push(JSON.parse(String(init.body)).model);
    const output=requested.length===1 ? "{bad json" :
      JSON.stringify({title:"Inspect",steps:[{id:"first",description:"Read file",dependencies:[]}]});
    return Response.json({id:"test",model:"test",created:1,object:"chat.completion",
      choices:[{index:0,message:{role:"assistant",content:output},finish_reason:"stop"}],
      usage:{prompt_tokens:11,completion_tokens:7,total_tokens:18}});
  });
  const plan=await new Planner().createPlan("Read file",session);
  assert.deepEqual(requested,[a.id,b.id]);
  assert.equal(plan.steps[0]?.id,"first");
  assert.equal(plan.routingHistory?.at(-1)?.event,"switch");
});

test("account pause resumes the same pending turn with one approval and no shell replay",async t=>{
  const {session,advance} = setup();
  const root=workspace(t);
  const planner=new Planner();
  const goal="Create a file named answer.txt";
  const plan=planner.createPlanFromSteps(goal,[{id:"one",description:goal,dependencies:[]}]);
  let approvals=0;
  let n=0;
  const contexts:string[]=[];
  t.mock.method(globalThis,"fetch",async (_url:string,init:RequestInit)=>{
    contexts.push(JSON.stringify(JSON.parse(String(init.body)).messages));
    n++;
    if (n===1) return stream(true);
    if (n===2) return Response.json({error:{code:429,message:"account quota exhausted"}},
      {status:429,headers:{"Retry-After":"10"}});
    return stream(false);
  });
  session.hooks.pause=async error=>{
    assert.equal(plan.status,"paused");
    assert.equal(error.retryAt,11000);
    assert.equal(error.reason,"account-quota");
    assert.equal(readFileSync(join(root,"count.txt"),"utf8").trim(),"done");
    advance(10_000);
    return true;
  };
  const result=await planner.runPlan(plan.id,async()=>{approvals++;return true;},root,{routing:session});
  assert.equal(result.status,"completed",result.steps[0]?.error ?? "Expected completed plan");
  assert.equal(session.requests,3);
  assert.equal(contexts[1],contexts[2]);
  assert.equal(approvals,1);
  assert.equal(readFileSync(join(root,"count.txt"),"utf8").trim(),"done");
  assert.equal(result.actions?.length,2);
  assert.ok(session.history.some(e=>e.event==="resumed"));
});

test("public catalog fallback accepts only compatible zero-priced free variants",async t=>{
  const gateway=new ModelGateway({models:[a]}, {}, true);
  const session=new RoutingSession(gateway);
  const row={id:b.id,context_length:16000,pricing:{prompt:"0",completion:"0"},
    supported_parameters:["tools"]};
  t.mock.method(globalThis,"fetch",async (url:string,init:RequestInit)=>{
    assert.equal(url,"https://openrouter.ai/api/v1/models");
    assert.equal(init.headers,undefined);
    assert.equal(init.body,undefined);
    return Response.json({data:[{...row,id:"wrong/paid:free",pricing:{prompt:"1",completion:"0"}},
      {...row,id:"wrong/unknown:free",pricing:{}},{...row,id:"wrong/regular"},row]});
  });
  const result=await session.request(request,async ({model})=>{
    if (model.id===a.id) throw {status:429};
    return model.id;
  });
  assert.equal(result,b.id);
  assert.equal(gateway.config.models.length,2);
});

test("context, timeout, network, capability and HTTP errors select bounded alternatives",async()=>{
  for (const error of [{status:500},{status:504},{message:"context length exceeded"},
    {message:"model does not support tools"},{code:"ECONNRESET"},{status:404,message:"model missing"}]) {
    const {session}=setup();
    assert.equal(await session.request(request,async ({model})=>{
      if (model.id===a.id) throw error;
      return model.id;
    }),b.id);
  }
});

test("task strategy filters context size and prioritizes suitable reasoning",async()=>{
  const {session}=setup({strategy:"task",models:[a,{...b,context:6000},{...c,reasoning:true,tasks:["debug"]}]});
  assert.equal(await session.request({...request,purpose:"debug",minimumContext:7000},
    async ({model})=>model.id),c.id);
});

test("manual resume refuses stale verified files before the next provider request",async t=>{
  const {session,advance}=setup({models:[a]});
  const root=workspace(t);
  const planner=new Planner();
  const goal="Create a file named answer.txt";
  const plan=planner.createPlanFromSteps(goal,[{id:"one",description:goal,dependencies:[]}]);
  let requests=0;
  t.mock.method(globalThis,"fetch",async()=> ++requests===1 ? stream(true) :
    Response.json({error:{code:429,message:"account quota exhausted"}},{status:429}));
  session.hooks.pause=async()=>{
    assert.equal(plan.actions?.length,2);
    writeFileSync(join(root,"answer.txt"),"user edit");
    advance(1000);
    return true;
  };
  const result=await planner.runPlan(plan.id,async()=>true,root,{routing:session});
  assert.equal(result.status,"failed");
  assert.match(result.steps[0]?.error ?? "",/verification failed/);
  assert.equal(requests,2);
  assert.equal(readFileSync(join(root,"answer.txt"),"utf8"),"user edit");
});

test("reported token ceiling stops fallback across requests",async()=>{
  const {session}=setup({maxReportedTokens:10});
  await session.request(request,async ({usage})=>usage({inputTokens:7,outputTokens:3}));
  await assert.rejects(session.request(request,async()=>assert.fail()), /token budget/);
  assert.equal(session.requests,1);
});

test("HTTP dates and provider-wide cooldown survive a policy reset",async()=>{
  const {gateway,session}=setup();
  await assert.rejects(session.request(request,async()=>{
    throw {status:503, message:"provider-wide outage",
      responseHeaders:{"Retry-After":new Date(60_000).toUTCString()}};
  }),RoutingPaused);
  await modelCommand("/model reset",gateway);
  assert.equal(session.requests,1);
  assert.equal(gateway.providers.get("openrouter"),60_000);
  await assert.rejects(new RoutingSession(gateway).request(request,async()=>assert.fail()),RoutingPaused);
});

test("repeated temporary failures increase backoff and success resets the streak",async()=>{
  const {gateway,session,advance}=setup({models:[a]});
  const fail=()=>session.request(request,async()=>{throw {status:502};});
  await assert.rejects(fail(),RoutingPaused);
  advance(100);
  await assert.rejects(fail(),RoutingPaused);
  assert.equal(gateway.health.get(a.id)?.cooldownUntil,1300);
  advance(200);
  await session.request(request,async()=>true);
  assert.equal(gateway.health.get(a.id)?.consecutive,0);
});

test("OpenRouter plan response time only extends after HTTP 200 and respects cancellation",async()=>{
  const {session}=setup({models:[{...free("router"),id:"openrouter/free"}]});
  session.hooks.numberedModels=true;
  const control=new AbortController();
  const req={purpose:"plan" as const,...session.interactiveDeadline(control.signal,"plan")};
  const started=Date.now();
  await assert.rejects(session.request({...req,timeoutMs:60},async attempt=>{
    attempt.headers(new Headers(),200);
    return new Promise(()=>{});
  }),/timeout/);
  assert.ok(Date.now()-started<2000);
  assert.equal(session.history.find(e=>e.event==="failure")?.localTimeout,true);
  const fresh=new RoutingSession(new ModelGateway({models:[{...free("router"),id:"openrouter/free"}]}),{numberedModels:true});
  await assert.rejects(fresh.request(req,async attempt=>{
    attempt.headers(new Headers(),200);
    control.abort();
    return new Promise(()=>{});
  }),/abort/i);
  assert.equal(fresh.requests,1);
});

test("a slow invalid plan leaves enough of the original 90 seconds for one corrected backup",async t=>{
  const {InvalidOutput}=await import("./model-errors.js");
  const {bindModelKeys}=await import("./providers.js");
  const {gateway,session,advance}=setup({models:[{...free("router"),id:"openrouter/free"},b]});
  t.after(bindModelKeys(gateway.config.models[0]!,["offline-first-key","offline-second-key"],0));
  session.permittedModels=[{id:"openrouter/free",provider:"openrouter"}];
  session.hooks.numberedModels=true;
  t.mock.timers.enable({apis:["Date"],now:Date.now()});
  const req={purpose:"plan" as const,structured:true,repairPlan:true,...session.interactiveDeadline(undefined,"plan")};
  assert.equal(req.deadline-Date.now(),90_000);
  const result=await session.request(req,async attempt=>{
    attempt.headers(new Headers(),200);
    const ms=attempt.promptSchema ? 48_000 : 34_521;
    advance(ms);
    t.mock.timers.tick(ms);
    if(!attempt.promptSchema)throw new InvalidOutput("plan-constraints");
    return attempt.keyIndex;
  });
  assert.equal(result,1);
  assert.equal(session.requests,2);
  assert.equal(req.deadline-Date.now(),7479);
  assert.deepEqual(session.history.map(e=>[e.event,e.keySlot]),[["selected",1],["failure",1],["retry",2]]);
});

test("Auto goes directly to the next model after a slow invalid plan without backup keys",async()=>{
  const {InvalidOutput}=await import("./model-errors.js");
  const {session,advance}=setup({models:[{...free("router"),id:"openrouter/free"},b]});
  session.hooks.numberedModels=true;
  const selected:string[]=[];
  const result=await session.request({purpose:"plan",signal:request.signal,structured:true,repairPlan:true},async attempt=>{
    selected.push(attempt.model.id);
    attempt.headers(new Headers(),200);
    if(attempt.model.id==="openrouter/free"){
      advance(34_521);
      throw new InvalidOutput("schema-mismatch");
    }
    return attempt.model.id;
  });
  assert.equal(result,b.id);
  assert.deepEqual(selected,["openrouter/free",b.id]);
});
