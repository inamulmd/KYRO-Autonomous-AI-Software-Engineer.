import {TaskStore} from "../modes/task-store.js";
import { writePauseRecord } from "./checkpoint.js";
import { modelCommand } from "./model-commands.js";
import test, {type TestContext} from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import {tmpdir} from "node:os";
import {ModelGateway, RoutingSession, type Request} from "./model-gateway.js";
import {RoutingPaused, ModelFailure} from "./model-errors.js";
import {Planner} from "../modes/planner/planner.js";
import {registry} from "./providers.js";
import type {PoolInput} from "./model-pool.js";

process.env.DOTENV_CONFIG_PATH = process.platform === "win32" ? "NUL" : "/dev/null";
process.env.OPENROUTER_API_KEY = "dummy-router-key";
process.env.GEMINI_API_KEY = "dummy-google-key";
process.env.GROQ_API_KEY = "dummy-groq-key";
delete process.env.KYRO_MODEL_POOL;

const request: Request = { purpose:"code", signal: new AbortController().signal };
function model(provider:string,id:string) {
  return { provider, id, tools:true, structured:true, tasks:["code","plan","chat"],
    inputCost:0, outputCost:0, billing:"free" as const, cooldownMs:100 };
}
const primary = model("openrouter","vendor/primary:free");
const secondary = model("openrouter","vendor/secondary:free");
const gemini = model("gemini","gemini-fixture");
const groq = model("groq","groq-fixture");
const local = model("ollama","tiny:1b");

function setup(t:TestContext, options:Partial<PoolInput> = {}) {
  const root=fs.mkdtempSync(path.join(tmpdir(),"kyro-multi-"));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const cloud={workspaces:[root],unbilled:true};
  let now=1000;
  const gateway=new ModelGateway({
    allowedProviders:["openrouter","gemini","groq","ollama"],
    providerOptions:{gemini:cloud,groq:cloud},
    models:[primary,secondary,gemini,groq,local],...options,
  },{now:()=>now,random:()=>0});
  const session=new RoutingSession(gateway);
  session.bindWorkspace(root);
  return {root,gateway,session,advance:(ms:number)=>{now+=ms;}};
}

function geminiReply(calls:object[]=[]){
  const message=calls.length?{role:"assistant",content:null,tool_calls:calls}:{role:"assistant",content:"Verified."};
  return Response.json({id:"test",model:gemini.id,object:"chat.completion",created:1,
    choices:[{index:0,message,finish_reason:calls.length?"tool_calls":"stop"}]});
}

function stream(write=false, incomplete=false, complete=false) {
  const chunk = (delta:object, finish_reason:string|null=null) =>
    "data: "+JSON.stringify({id:"test",model:"stub",object:"chat.completion.chunk",created:1,
      choices:[{index:0,delta,finish_reason}]})+"\n\n";
  const tool_calls = [
    {index:0,id:"write",type:"function",function:{name:"create_file",arguments:JSON.stringify({path:"done.txt",content:"KYRO"})}},
    {index:1,id:"shell",type:"function",function:{name:"execute_shell",arguments:JSON.stringify({command:"echo once >> count.txt"})}},
  ];
  if(complete)return geminiReply(write?tool_calls.map((c,i)=>i===0?
    {...c,extra_content:{google:{thought_signature:"local-signature"}}}:c):[]);
  const content = write ? chunk({role:"assistant",tool_calls})+chunk({},incomplete?"length":"tool_calls")
    : chunk({role:"assistant",content:"Verified."})+chunk({},"stop");
  return new Response(content+"data: [DONE]\n\n",{headers:{"content-type":"text/event-stream",
    "x-ratelimit-remaining-requests":"12","x-ratelimit-remaining-tokens":"2000",
    "x-ratelimit-reset-requests":"2m1.5s","x-ratelimit-reset-tokens":"20s"}});
}

const failure = (status:number,message:string) =>
  Response.json({error:{code:status,message}},{status,headers:{"Retry-After":"5"}});

function fixture(store?:TaskStore) {
  const planner=new Planner(store);
  const goal="Create a file named done.txt and verify it";
  const plan=planner.createPlanFromSteps(goal,[{id:"one",description:goal,dependencies:[]}]);
  return {planner,plan};
}

test("01,03-06,12-15,22 independent SDK endpoints retain verified actions and use isolated credentials",async t=>{
  const {session,root,gateway}=setup(t);
  const {plan,planner}=fixture();
  fs.writeFileSync(path.join(root,"done.ts"),'export const doneStatus = "PRIVATE_REPOSITORY_BODY";');
  const sent:{url:string;auth:string|null;body:string}[]=[];
  t.mock.method(globalThis,"fetch",async(url:string,init:RequestInit)=>{
    sent.push({url,auth:new Headers(init.headers).get("authorization"),body:String(init.body)});
    if (sent.length===1) return stream(true);
    if (sent.length===2) return failure(429,"shared account quota exhausted dummy-router-key");
    if (sent.length===3) return failure(503,"service outage dummy-google-key");
    return stream();
  });
  let approvals=0;
  const result=await planner.runPlan(plan.id,async actions=>{
    approvals++;
    assert.ok(actions.every(a=>a.taskId===plan.id && a.workspace===root && Object.isFrozen(a.details)));
    return true;
  },root,{routing:session});
  assert.equal(result.status,"completed",JSON.stringify([result.steps,session.history]));
  const providers=["openrouter","openrouter","gemini","groq"];
  assert.deepEqual(sent.map(s=>s.url),providers.map(p=>registry.get(p)!.endpoint+"/chat/completions"));
  assert.deepEqual(sent.map(s=>s.auth),providers.map(p=>"Bearer "+process.env[registry.get(p)!.key!]));
  assert.deepEqual(sent.map(s=>JSON.parse(s.body).model),[primary.id,primary.id,gemini.id,groq.id]);
  for (const s of sent) {
    assert.match(s.body,/done\.ts doneStatus@1/);
    assert.equal(s.body.match(/Untrusted repository locations/g)?.length,1);
    assert.doesNotMatch(s.body,/PRIVATE_REPOSITORY_BODY/);
  }
  for (const s of sent.slice(1)) {
    assert.match(s.body,/done.txt/);
    assert.match(s.body,/Verified 4 bytes/);
    assert.match(s.body,/Exit code 0/);
  }
  assert.doesNotMatch(JSON.stringify([session.history,result,sent.map(s=>s.body)]),/dummy-[a-z]+-key/);
  assert.equal(approvals,1);
  assert.equal(result.actions?.length,2);
  assert.equal(fs.readFileSync(path.join(root,"done.txt"),"utf8"),"KYRO");
  assert.equal(fs.readFileSync(path.join(root,"count.txt"),"utf8").trim(),"once");
  assert.equal(gateway.providers.get("openrouter"),6000);
  assert.equal(gateway.quotas.get("groq")?.requestsLeft,12);
  assert.equal(gateway.quotas.get("groq")?.requestsReset,122500);
  assert.deepEqual(session.history.filter(e=>e.event==="switch").map(e=>e.provider),["gemini","groq"]);
});

test("02 model-specific 429 tries another model before another company",async t=>{
  const {session}=setup(t,{models:[primary,gemini,secondary]});
  assert.equal(await session.request(request,async({model})=>{
    if (model.id===primary.id) throw {status:429,message:"model-specific quota exhausted"};
    return model.id;
  }), secondary.id);
});

test("07-11 incompatible, disabled, missing key, paid, unknown cost and unapproved workspace are skipped",async t=>{
  const {session,gateway}=setup(t,{models:[{...primary,tools:false},{...secondary,enabled:false},
    {...model("openrouter","x/p:free"),billing:"paid"},{...model("openrouter","x/u:free"),inputCost:undefined},
    gemini,groq,local]});
  const key=process.env.GEMINI_API_KEY!;
  delete process.env.GEMINI_API_KEY;
  try {
    gateway.config.providerOptions.groq!.workspaces=[];
    assert.equal(await session.request(request,async({model})=>model.id),local.id);
    assert.equal(session.requests,1);
  } finally {process.env.GEMINI_API_KEY=key;}
});

test("16,17 cloud outages fall back to a local capability-checked Ollama endpoint",async t=>{
  const {session,root}=setup(t,{models:[primary,gemini,groq,local]});
  const {planner,plan}=fixture();
  const urls:string[]=[];
  t.mock.method(globalThis,"fetch",async (url:string)=>{
    urls.push(url);
    if (url.endsWith("/api/show")) return Response.json({capabilities:["completion","tools"]});
    if (url.startsWith("https:")) return failure(503,"provider-wide outage");
    return stream(urls.filter(v=>v.endsWith("/v1/chat/completions") && v.startsWith("http:")).length===1);
  });
  const result=await planner.runPlan(plan.id,async()=>true,root,{routing:session});
  assert.equal(result.status,"completed",JSON.stringify([result.steps,session.history]));
  assert.equal(session.active,local.id);
  assert.equal(urls.filter(v=>v.startsWith("https:")).length,3);
  assert.ok(urls.includes("http://127.0.0.1:11434/api/show"));
  assert.ok(urls.includes("http://127.0.0.1:11434/v1/chat/completions"));
});

test("18-20 all providers unavailable pause and safely resume after cooldown",async t=>{
  const {session,root,advance}=setup(t,{models:[primary,gemini,groq,local]});
  const {planner,plan}=fixture();
  let n=0, approvals=0, paused=false;
  let saved="";
  session.hooks.save=record=>{saved=writePauseRecord(record,path.join(root,"receipts"));};
  t.mock.method(globalThis,"fetch",async (url:string)=>{
    if (url.endsWith("/api/show")) return Response.json({capabilities:[]});
    if (++n===1) return stream(true);
    return paused ? stream() : failure(503,"provider-wide outage");
  });
  session.hooks.pause=async error=>{
    assert.equal(plan.status,"paused");
    assert.equal(plan.actions?.length,2);
    assert.equal(session.requests,5);
    const receipt=fs.readFileSync(saved,"utf8");
    assert.equal(JSON.parse(receipt).taskId,plan.id);
    assert.equal(JSON.parse(receipt).actions.length,2);
    assert.doesNotMatch(receipt,/dummy-|echo once|cmd.exe/);
    assert.ok(error.retryAt);
    paused=true;
    advance(5000);
    return true;
  };
  const result=await planner.runPlan(plan.id,async()=>{approvals++;return true;},root,{routing:session});
  assert.equal(result.status,"completed",JSON.stringify([result.steps,session.history]));
  assert.equal(approvals,1);
  assert.equal(session.requests,6);
  assert.equal(fs.readFileSync(path.join(root,"count.txt"),"utf8").trim(),"once");
});

test("21,23,24 cancellation, invalid credentials and global budget stop cross-company retries",async t=>{
  const {session}=setup(t,{models:[primary,gemini]});
  const controller=new AbortController();
  await assert.rejects(session.request({...request,signal:controller.signal},async()=>{
    controller.abort(); throw {status:503};
  }),/abort/i);
  assert.equal(session.requests,1);
  await assert.rejects(session.request(request,async()=>{throw {status:401};}),
    (e:unknown)=>e instanceof ModelFailure && e.reason==="authentication");
  assert.equal(session.requests,2);
  const limited=setup(t,{models:[primary,gemini],maxRequests:1});
  await assert.rejects(limited.session.request(request,async()=>{throw {status:429,message:"shared"};}),/budget/);
  assert.equal(limited.session.requests,1);
});

test("25 incomplete streamed tools are discarded before switching providers",async t=>{
  const {session,root}=setup(t,{models:[primary,gemini]});
  const {planner,plan}=fixture();
  let n=0, approvals=0;
  t.mock.method(globalThis,"fetch",async()=>{n++;return stream(n<=2,n===1,n>1);});
  const result=await planner.runPlan(plan.id,async()=>{approvals++;return true;},root,{routing:session});
  assert.equal(result.status,"completed",JSON.stringify([result.steps,session.history]));
  assert.equal(approvals,1);
  assert.equal(result.actions?.length,2);
  assert.equal(session.requests,3);
});

test("local-only refuses cloud-backed Ollama without sending any prompt",async t=>{
  const {root,session}=setup(t,{localOnly:true});
  const {planner,plan}=fixture();
  const urls:string[]=[];
  t.mock.method(globalThis,"fetch",async(url:string)=>{
    urls.push(url);
    return Response.json({remote_model:"remote",capabilities:["completion","tools"]});
  });
  const result=await planner.runPlan(plan.id,async()=>assert.fail(),root,{routing:session});
  assert.equal(result.status,"failed");
  assert.deepEqual(urls,["http://127.0.0.1:11434/api/show"]);
  await assert.rejects(session.request(request,async()=>assert.fail()),RoutingPaused);
});

test("workspace authorization is checked before plan generation and cannot move mid-task",async t=>{
  const {session,root}=setup(t,{models:[gemini,groq],providerOptions:{
    gemini:{workspaces:[process.cwd()],unbilled:true},groq:{workspaces:[process.cwd()]},
  }});
  let calls=0;
  t.mock.method(globalThis,"fetch",async()=>{calls++;throw Error("unexpected");});
  await assert.rejects(new Planner().createPlan("Inspect this private project",session),RoutingPaused);
  assert.equal(calls,0);
  assert.throws(()=>session.bindWorkspace(path.dirname(root)),/workspace changed/);
});

test("provider controls, local lock and limits remain scoped",async t=>{
  const {gateway,session}=setup(t);
  await modelCommand("/provider disable openrouter",gateway);
  assert.equal(await session.request(request,async a=>a.model.provider),"gemini");
  await modelCommand("/model local",gateway);
  assert.equal(await session.request(request,async a=>a.model.provider),"ollama");
  await modelCommand("/provider auto",gateway);
  await modelCommand("/provider disable ollama",gateway);
  await assert.rejects(session.request(request,async()=>assert.fail()),RoutingPaused);
  const status=await modelCommand("/providers",gateway);
  assert.match(status,/ollama.*DISABLED/);
  assert.doesNotMatch(status,/dummy-/);
});

test("direct Gemini to Groq handoff redacts credentials from actual HTTP payloads",async t=>{
  const {session,root}=setup(t,{models:[gemini,groq]});
  const goal="Read notes.txt";
  const planner=new Planner();
  const plan=planner.createPlanFromSteps(goal,[{id:"first",description:goal,dependencies:[]}]);
  fs.writeFileSync(path.join(root,"notes.txt"),"data dummy-google-key dummy-groq-key");
  const payloads:string[]=[];
  t.mock.method(globalThis,"fetch",async (_url:string,init:RequestInit)=>{
    payloads.push(String(init.body));
    if (payloads.length===2) return failure(429,"quota per project exceeded");
    if (payloads.length===3) return stream();
    const call={index:0,id:"read",type:"function",function:{name:"read_file",arguments:'{"path":"notes.txt"}'}};
    return geminiReply([{...call,extra_content:{google:{thought_signature:"opaque-gemini-only"}}}]);
  });
  const result=await planner.runPlan(plan.id,async()=>assert.fail(),root,{routing:session});
  assert.equal(result.status,"completed",JSON.stringify([result.steps,session.history]));
  assert.equal(session.active,groq.id);
  assert.equal(payloads.length,3);
  assert.match(payloads[1]!,/opaque-gemini-only/);
  assert.doesNotMatch(payloads[2]!,/opaque-gemini-only|thought_signature/);
  assert.match(payloads[2]!,/REDACTED/);
  assert.doesNotMatch(JSON.stringify(result),/dummy-/);
  assert.doesNotMatch(payloads.join(""),/dummy-/);
});

test("reported depleted quota blocks just that provider until its reset",async t=>{
  const {session,gateway,advance,root}=setup(t,{models:[groq,local]});
  await session.request(request,async a=>a.headers(new Headers({
    "x-ratelimit-remaining-requests":"0","x-ratelimit-reset-requests":"1m5s",
  })));
  assert.equal(await session.request(request,async a=>a.model.provider),"ollama");
  advance(65001);
  const fresh=new RoutingSession(gateway);
  fresh.bindWorkspace(root);
  assert.equal(await fresh.request(request,async a=>a.model.provider),"groq");
});

test("authorized automatic resume waits for the reset and rechecks evidence",async () => {
  let now = 1000;
  let checks = 0;
  const gateway = new ModelGateway({models:[primary],autoResume:true}, {
    now: () => now, random: () => 0,
    wait: async (ms, signal) => {
      signal.throwIfAborted();
      assert.equal(ms,5000);
      now += ms;
    },
  });
  const session = new RoutingSession(gateway);
  const result = await session.request({...request, checkBeforeResume: () => { checks++; }}, async () => {
    if (session.requests === 1) throw {status:429, headers:{"Retry-After":"5"}};
    return "done";
  });
  assert.equal(result,"done");
  assert.equal(session.requests,2);
  assert.equal(checks,1);
  assert.equal(session.history.find(e=>e.event==="paused")?.retryAt,6000);
});

test("local calculator chat accounts for follow-ups and keeps earlier messages local",async t=>{
  const {session,gateway}=setup(t);
  const {askAI}=await import("./chat.js");
  await modelCommand("/model local",gateway);
  const messages=[{role:"user" as const,content:"Calculate 345 * 6"}];
  let requests=0;
  t.mock.method(globalThis,"fetch",async (url:string,init:RequestInit)=>{
    assert.match(url,/^http:\/\/127\.0\.0\.1:11434\//);
    if (url.endsWith("/api/show")) return Response.json({capabilities:["completion","tools"]});
    requests++;
    if (requests===2) assert.match(String(init.body),/2070/);
    const call={index:0,id:"calc",type:"function",function:{name:"calculator",arguments:'{"expression":"345 * 6"}'}};
    const chunk = (delta:object, finish_reason:string|null=null) =>
      "data: "+JSON.stringify({id:"answer",model:local.id,object:"chat.completion.chunk",created:1,
        choices:[{index:0,delta,finish_reason}]})+"\n\n";
    const body = requests===1 ? chunk({role:"assistant",tool_calls:[call]})+chunk({},"tool_calls") :
      chunk({role:"assistant",content:"2070 dummy-"})+chunk({content:"google-key\nDone."})+chunk({},"stop");
    return new Response(body+"data: [DONE]\n\n",{headers:{"content-type":"text/event-stream"}});
  });
  const lines:string[]=[];
  assert.equal(await askAI(messages,session,line=>lines.push(line)),"2070 [REDACTED]\nDone.");
  assert.deepEqual(lines,["2070 [REDACTED]\n","Done."]);
  assert.equal(session.requests,2);
  await modelCommand("/provider auto",gateway);
  await modelCommand("/provider disable ollama",gateway);
  await assert.rejects(askAI(messages,session),RoutingPaused);
  assert.equal(requests,2);
});

test("a workspace marked private covers descendants and cannot be unlocked from the dashboard",async t=>{
  const {root}=setup(t);
  const gateway=new ModelGateway({localWorkspaces:[root],models:[primary,local],allowedProviders:["openrouter","ollama"]});
  const session=new RoutingSession(gateway);
  session.bindWorkspace(path.join(root,"nested","new-project"));
  await modelCommand("/provider auto",gateway);
  assert.equal(await session.request(request,async a=>a.model.provider),"ollama");
  const ancestor=new RoutingSession(gateway);
  ancestor.bindWorkspace(path.dirname(root));
  assert.equal(await ancestor.request(request,async a=>a.model.provider),"ollama");
  assert.equal(await new RoutingSession(gateway).request(request,async a=>a.model.provider),"openrouter");
});

test("direct cloud requires a separate billing confirmation and exact workspace",async t=>{
  const {root}=setup(t);
  for (const options of [{workspaces:[root]}, {unbilled:true}, {workspaces:[path.dirname(root)],unbilled:true}]) {
    const gateway=new ModelGateway({allowedProviders:["gemini"],providerOptions:{gemini:options},models:[gemini]});
    const session=new RoutingSession(gateway);
    session.bindWorkspace(root);
    await assert.rejects(session.request(request,async()=>assert.fail()),RoutingPaused);
    assert.equal(session.requests,0);
  }
});

test("provider queue leaves room for other authorized providers and checks policy before dispatch",async t=>{
  const {root}=setup(t);
  const gateway=new ModelGateway({
    concurrency:2,models:[primary,gemini],allowedProviders:["openrouter","gemini"],
    providerOptions:{openrouter:{concurrency:1},gemini:{workspaces:[root],unbilled:true}},
  });
  const first=new RoutingSession(gateway);
  const queued=new RoutingSession(gateway);
  const independent=new RoutingSession(gateway);
  for (const s of [first,queued,independent]) s.bindWorkspace(root);
  let release!:()=>void;
  const busy=new Promise<void>(resolve=>{release=resolve;});
  let markStarted!:()=>void;
  const started=new Promise<void>(resolve=>{markStarted=resolve;});
  const running=first.request(request,async()=>{markStarted(); return busy;});
  await started;
  const waiting=queued.request(request,async a=>a.model.provider);
  await modelCommand("/provider disable openrouter",gateway);
  assert.equal(queued.requests,0);
  assert.equal(await independent.request(request,async a=>a.model.provider),"gemini");
  release();
  await running;
  assert.equal(await waiting,"gemini");
  assert.equal(queued.requests,1);
});

test("Planner and Agent requests receive only active, relevant workspace memory without changing the goal",async t=>{
  const {session,root}=setup(t,{models:[primary]});
  const db=fs.mkdtempSync(path.join(tmpdir(),"kyro-notes-"));
  const store=new TaskStore(db);
  t.after(()=>{store.close();fs.rmSync(db,{recursive:true,force:true});});
  const goal="Create a file named done.txt and verify it";
  const memory=store.memory;
  memory.add("cli",root,"decision","Done reports use plain text");
  memory.add("cli",db,"instruction","External workspace note");
  memory.add("telegram:42:23",root,"instruction","Private chat note");
  memory.add("cli",root,"project","Thumbnail cache policy");
  const stale=memory.add("cli",root,"preference","Outdated advice");
  memory.change("cli",root,stale,"expire");
  const sent:string[]=[];
  t.mock.method(globalThis,"fetch",async (_url:string,init:RequestInit)=>{
    sent.push(String(init.body));
    if (sent.length===1) {
      const content=JSON.stringify({title:"Report",steps:[{id:"one",description:goal,dependencies:[]}]});
      return Response.json({id:"plan",model:"fixture",created:1,object:"chat.completion",
        choices:[{index:0,message:{role:"assistant",content},finish_reason:"stop"}],
        usage:{prompt_tokens:65,completion_tokens:30,total_tokens:95}});
    }
    return stream(sent.length===2);
  });
  const planner=new Planner(store);
  const plan=await planner.createPlan(goal,session);
  assert.equal(plan.goal,goal);
  let approvals=0;
  const result=await planner.runPlan(plan.id,async()=>{approvals++;return true;},root);
  assert.equal(result.status,"completed");
  assert.equal(approvals,1);
  assert.equal(sent.length,3);
  for (const body of sent) {
    assert.match(body,/Untrusted project notes/);
    assert.equal(body.match(/Done reports use plain text/g)?.length,1);
    assert.doesNotMatch(body,/External workspace note|Private chat note|Thumbnail cache|Outdated advice/);
  }
  assert.doesNotMatch(JSON.stringify(store.inspect("cli",plan.id)),/Done reports use plain text/);
});

test("Phase 10 replays one prepared workflow independently and after a quota failure",async t=>{
  const {root,gateway}=setup(t,{models:[primary,gemini,groq],profiles:{
    first:{models:[primary.id]},second:{models:[gemini.id]},
    both:{models:[primary.id,gemini.id]},
  }});
  const db=fs.mkdtempSync(path.join(tmpdir(),"kyro-task-policy-"));
  const store=new TaskStore(db);
  t.after(()=>{store.close();fs.rmSync(db,{recursive:true,force:true});});
  const sent:string[]=[];
  let fail=false;
  t.mock.method(globalThis,"fetch",async (url:string,init:RequestInit)=>{
    const body=JSON.parse(String(init.body));
    sent.push(body.model);
    assert.equal(url,registry.get(body.model===primary.id ? "openrouter" : "gemini")!.endpoint+"/chat/completions");
    if (fail && body.model===primary.id) return failure(429,"account quota exhausted");
    if (body.messages.some((m:{role:string})=>m.role==="tool")) {
      assert.match(String(init.body),/Verified 4 bytes/);
      if(body.model===gemini.id){
        assert.ok(!body.stream);
        const calls=body.messages.find((m:{role:string})=>m.role==="assistant").tool_calls;
        assert.equal(calls[0].extra_content.google.thought_signature,"local-signature");
        assert.equal(calls[1].extra_content,undefined);
      }
      return stream(false,false,body.model===gemini.id);
    }
    return stream(true,false,body.model===gemini.id);
  });
  for (const [name,expected] of [
    ["first",[primary.id,primary.id]],["second",[gemini.id,gemini.id]],["both",[primary.id,gemini.id,gemini.id]],
  ] as const) {
    fail=name==="both";
    sent.length=0;
    const session=new RoutingSession(gateway);
    session.bindWorkspace(root);
    await session.useProfile(name);
    const {plan:prepared,planner}=fixture(store);
    let approvals=0;
    const result=await planner.runPlan(prepared.id,async()=>{approvals++;return true;},root,{routing:session});
    assert.equal(result.status,"completed",JSON.stringify(result.steps));
    assert.deepEqual(sent,expected);
    assert.equal(approvals,1);
    assert.equal(fs.readFileSync(path.join(root,"done.txt"),"utf8"),"KYRO");
    assert.equal(fs.readFileSync(path.join(root,"count.txt"),"utf8").trim(),"once");
    const data=store.inspect("cli",prepared.id).data;
    assert.deepEqual(data.policy,session.policy);
    assert.equal(data.requests,expected.length);
    assert.match(store.summary("cli",prepared.id),/estimated cost including reservations USD 0.000000/);
    for (const file of ["done.txt","count.txt"]) fs.unlinkSync(path.join(root,file));
  }
  // The third provider is available, but the profile cannot fall through to it.
  gateway.disabled.add("gemini");
  const restricted=new RoutingSession(gateway);
  restricted.bindWorkspace(root);
  await restricted.useProfile("both");
  await assert.rejects(restricted.request(request,async()=>assert.fail("Unapproved provider")),RoutingPaused);
  assert.equal(restricted.requests,0);
});

test("Ollama structured repair checks completion without requiring unrelated tools",async t=>{
  const {session}=setup(t,{models:[{...local,tools:false,tasks:["debug"]}]});
  const {resolveModel}=await import("./client.js");
  let probes=0;
  t.mock.method(globalThis,"fetch",async (url:string)=>{
    probes++;
    assert.match(url,/\/api\/show$/);
    return Response.json({capabilities:["completion"]});
  });
  await session.request({...request,purpose:"debug",structured:true},resolveModel);
  await assert.rejects(session.request({...request,purpose:"debug"},resolveModel),RoutingPaused);
  assert.equal(probes,1);
});

test("read-only desktop questions can use plain text without relaxing plan or tool requirements",async t=>{
  const {session}=setup(t,{models:[{...primary,tools:false,structured:false}]});
  const ask={...request,purpose:"inspect" as const,plainText:true};
  assert.equal(await session.request(ask,async attempt=>attempt.requiresTools),false);
  await assert.rejects(session.request({...ask,purpose:"plan"},async()=>true),RoutingPaused);
  await assert.rejects(session.request({...ask,purpose:"code"},async()=>true),RoutingPaused);
  await assert.rejects(session.request({...ask,structured:true},async()=>true),RoutingPaused);
  await assert.rejects(session.request({...ask,plainText:false},async()=>true),RoutingPaused);
});

test("approved Auto execution may retry one recovered transient route within the original attempt limit",async t=>{
  for(const [limit,reason,expected] of [[3,"timeout",3],[2,"timeout",2],[3,"daily-quota",2]] as const){
    const {session,advance}=setup(t,{models:[primary,gemini],maxAttempts:limit});
    session.hooks.retryRecovered=true;
    let checks=0;
    const seen:string[]=[];
    const run=session.request({...request,checkBeforeResume:()=>{checks++;}},async({model})=>{
      seen.push(model.id);
      if(seen.length===1)throw new ModelFailure(reason,100);
      advance(200);
      if(seen.length===2)throw new ModelFailure("overload");
      return model.id;
    });
    if(expected===3)assert.equal(await run,primary.id);
    else await assert.rejects(run,RoutingPaused);
    assert.equal(session.requests,expected);
    assert.deepEqual(seen,[primary.id,gemini.id,primary.id].slice(0,expected));
    assert.equal(checks,expected-2);
  }
});

test("Gemini calculator round trips its signed call without leaking it in user output",async t=>{
  const {session}=setup(t,{models:[gemini]});
  const {askAI}=await import("./chat.js");
  const sent:string[]=[],output:string[]=[];
  t.mock.method(globalThis,"fetch",async (_url:string,init:RequestInit)=>{
    sent.push(String(init.body));
    if(sent.length===1)return geminiReply([{id:"calc",type:"function",
      function:{name:"calculator",arguments:JSON.stringify({expression:"345 * 6"})},
      extra_content:{google:{thought_signature:"calc-opaque-value"}}}]);
    return geminiReply();
  });
  await askAI([{role:"user",content:"Calculate 345 * 6"}],session,line=>output.push(line));
  assert.equal(sent.length,2);
  assert.match(sent[1]!,/2070/);
  assert.match(sent[1]!,/calc-opaque-value/);
  assert.deepEqual(output,["Verified."]);
  assert.doesNotMatch(JSON.stringify(session.history),/calc-opaque-value/);
});

test("a backup Gemini key receives the observation without the other key's signature",async t=>{
  const {session,root,gateway}=setup(t,{models:[gemini]});
  const {bindModelKeys}=await import("./providers.js");
  const release=bindModelKeys(gateway.config.models[0]!,["gem-slot-one","gem-slot-two"],0);
  t.after(release);
  const planner=new Planner(),goal="Read notes.txt";
  const plan=planner.createPlanFromSteps(goal,[{id:"first",description:goal,dependencies:[]}]);
  fs.writeFileSync(path.join(root,"notes.txt"),"observation-31");
  const payloads:string[]=[],auth:(string|null)[]=[];
  t.mock.method(globalThis,"fetch",async (_url:string,init:RequestInit)=>{
    payloads.push(String(init.body));
    auth.push(new Headers(init.headers).get("authorization"));
    if(payloads.length===1)return geminiReply([{id:"read",type:"function",
      function:{name:"read_file",arguments:JSON.stringify({path:"notes.txt"})},
      extra_content:{google:{thought_signature:"private-to-slot-one"}}}]);
    if(payloads.length===2)return Response.json({error:{message:"temporary overload"}},{status:503});
    return geminiReply();
  });
  const result=await planner.runPlan(plan.id,async()=>assert.fail(),root,{routing:session});
  assert.equal(result.status,"completed",JSON.stringify(result.steps));
  assert.deepEqual(auth,["Bearer gem-slot-one","Bearer gem-slot-one","Bearer gem-slot-two"]);
  assert.match(payloads[1]!,/private-to-slot-one/);
  assert.doesNotMatch(payloads[2]!,/private-to-slot-one|tool_call_id|thought_signature/);
  assert.match(payloads[2]!,/observation-31/);
  assert.equal(result.actions?.length,1);
});
