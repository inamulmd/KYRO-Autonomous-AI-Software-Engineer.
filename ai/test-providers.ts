import {TaskStore} from "../modes/task-store.js";
import { writePauseRecord } from "./checkpoint.js";
import { modelCommand } from "./model-commands.js";
import test, {type TestContext} from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import {tmpdir} from "node:os";
import {ModelGateway, RoutingSession, type Request} from "./model-gateway.js";
import {generateSpecification} from "../modes/spec/generate.js";
import {RoutingPaused, ModelFailure, classify, RequestFailure} from "./model-errors.js";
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
    providerOptions:{gemini:cloud,groq:cloud,openai:cloud,xai:cloud},
    models:[primary,secondary,gemini,groq,local],...options,
  },{now:()=>now,random:()=>0});
  const session=new RoutingSession(gateway);
  session.bindWorkspace(root);
  return {root,gateway,session,advance:(ms:number)=>{now+=ms;}};
}

test("plans send a compact schema and still reject malformed, unsafe or inconsistent proposals",async t=>{
  const spec={product:"Sum",design:"Export a function",
    requirements:[{id:"R1",description:"Add",acceptance:"2+2=4"}],
    tasks:[{id:"T1",description:"Add",requirements:["R1"],dependencies:[],files:["sum.js"]}],testFile:"sum.test.js"};
  let content="",count=0;
  t.mock.method(globalThis,"fetch",async (_url:string,init:RequestInit)=>{
    count++;
    const body=JSON.parse(String(init.body));
    const schema=body.response_format.json_schema.schema;
    assert.equal(schema.additionalProperties,false);
    assert.equal(schema.properties.tasks.items.additionalProperties,false);
    assert.deepEqual(schema.required,["product","design","requirements","tasks","testFile"]);
    assert.doesNotMatch(JSON.stringify(schema),/"(?:pattern|allOf|minLength|maxLength|maxItems|minItems|\$schema)":/);
    return Response.json({id:"fixture",model:body.model,created:1,object:"chat.completion",
      choices:[{index:0,message:{role:"assistant",content},finish_reason:"stop"}]});
  });
  for(const route of [gemini,groq]){
    const {session}=setup(t,{models:[route]});
    content=JSON.stringify(spec);
    assert.equal((await generateSpecification("Implement sum",session,"")).testFile,"sum.test.js");
  }
  for(const [text,issue] of [
    ["{bad json","invalid-json"],
    [JSON.stringify({...spec,testFile:"../outside.test.js"}),"schema-mismatch"],
    [JSON.stringify({...spec,tasks:[{...spec.tasks[0],requirements:["R2"]}]}),"plan-constraints"],
  ] as const){
    const {session}=setup(t,{models:[gemini]});
    content=text;
    await assert.rejects(generateSpecification("Implement sum",session,""),/invalid-output/);
    assert.equal(session.history.find(event=>event.event==="failure")?.outputIssue,issue);
    assert.ok(!JSON.stringify(session.history).includes(text));
  }
  assert.equal(count,5);
});

test("HTTP 400 diagnostics distinguish provider JSON failures without guessing or logging private details",()=>{
  for(const [message,issue] of [["Failed to generate JSON","generation-failed"],["Invalid schema for response_format","schema-rejected"]]){
    const failure=classify({statusCode:400,message:message+" private details"},0,"groq");
    assert.ok(failure instanceof RequestFailure);
    assert.equal(failure.issue,issue);
    assert.doesNotMatch(JSON.stringify(failure),/private details/);
  }
  assert.equal(classify({statusCode:400},0,"groq").reason,"configuration");
});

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

test("Auto skips a misconfigured provider once, within the workspace grants and attempt cap",async t=>{
  for(const status of [400,undefined]){
    const {session}=setup(t,{models:[primary,secondary,gemini,groq]});
    session.hooks.fallbackOnConfiguration=true;
    session.permittedProviders=["openrouter","groq"];
    const calls:string[]=[];
    const result=await session.request(request,async attempt=>{
      calls.push(attempt.model.id);
      if(attempt.model.provider==="openrouter"){
        if(status)attempt.headers(new Headers(),status);
        throw {status,message:"private contents"};
      }
      return attempt.model.id;
    });
    assert.equal(result,groq.id);
    assert.deepEqual(calls,[primary.id,groq.id]);
    assert.deepEqual(session.history.map(e=>e.event),["selected","failure","switch"]);
    assert.equal(session.history[1]?.httpStatus,status);
    assert.equal(session.history[2]?.reason,"configuration");
    assert.doesNotMatch(JSON.stringify(session.history),/private contents/);
  }
  for(const options of [{autoProviderSwitch:false},{maxAttempts:1},{}]){
    const {session}=setup(t,options);
    session.hooks.fallbackOnConfiguration=true;
    if(!Object.keys(options).length)session.permittedModels=[primary];
    await assert.rejects(session.request(request,async()=>{throw {status:400};}),/configuration/);
    assert.equal(session.requests,1);
  }
});

test("Auto honors authentication, billing and policy stops even on embedded provider errors",async t=>{
  for(const [code,reason] of [[401,"authentication"],[402,"budget"],[403,"denied"]] as const){
    const {session}=setup(t);
    session.hooks.fallbackOnConfiguration=true;
    await assert.rejects(session.request(request,async attempt=>{
      attempt.headers(new Headers(),200);
      throw {name:"AI_APICallError",statusCode:200,data:{code,message:"private"}};
    }),new RegExp(reason));
    assert.equal(session.requests,1);
    assert.equal(session.history[1]?.httpStatus,200);
    assert.equal(session.history[1]?.providerCode,code);
  }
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
  assert.doesNotMatch(payloads[2]!,/opaque-gemini-only|thought_signature|tool_call_id|tool_calls/);
  assert.match(payloads[2]!,/Prior tool observation.*notes.txt/s);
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

test("numbered Auto keeps a successful fallback through approval and proceeds in order on failure",async t=>{
  const {gateway,session,advance,root}=setup(t,{models:[primary,gemini,groq]});
  session.hooks.numberedModels=true;
  const sent:string[]=[];
  let fail=primary.id;
  const send=async ({model}:{model:{id:string}})=>{
    sent.push(model.id);
    if(model.id===fail)throw {status:503};
    return model.id;
  };
  assert.equal(await session.request({...request,purpose:"plan"},send),gemini.id);
  assert.deepEqual(sent,[primary.id,gemini.id]);
  advance(60000); // review outlasts #1's cooldown
  assert.equal(await session.request(request,send),gemini.id);
  assert.deepEqual(sent,[primary.id,gemini.id,gemini.id]);
  fail=gemini.id;
  assert.equal(await session.request(request,send),groq.id);
  assert.deepEqual(sent.slice(3),[gemini.id,groq.id]);
  const fresh=new RoutingSession(gateway,{numberedModels:true});
  fresh.bindWorkspace(root);
  assert.equal(await fresh.request(request,send),primary.id);
  assert.equal(fresh.requests,1);
});

test("Auto contacts only the first working model and never overlaps provider requests",async t=>{
  const {session}=setup(t,{models:[primary,gemini,groq]});
  session.hooks.numberedModels=true;
  let finish!:()=>void;
  const gate=new Promise<void>(resolve=>{finish=resolve;});
  const calls:string[]=[];
  const pending=session.request(request,async({model})=>{
    calls.push(model.id);
    await gate;
    return "ready";
  });
  await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual(calls,[primary.id]);
  finish();
  assert.equal(await pending,"ready");
  assert.deepEqual(calls,[primary.id]);
});

test("Auto skips same-model repair when the next model is ready",async t=>{
  const {session}=setup(t,{models:[primary,gemini]});
  session.hooks.numberedModels=true;
  const calls:string[]=[];
  const result=await session.request({...request,retryToolCall:true},async({model})=>{
    calls.push(model.id);
    if(model.id===primary.id)throw {name:"AI_InvalidToolInputError"};
    return "usable";
  });
  assert.equal(result,"usable");
  assert.deepEqual(calls,[primary.id,gemini.id]);
});

for(const protocol of ["chat","responses"] as const)test("GPT ("+protocol+") to Grok preserves approved observations without leaking native call IDs or replaying a shell command",async t=>{
  const gpt={...model("openai","gpt-fixture"),protocol},grok=model("xai","grok-fixture");
  const {root,session,gateway}=setup(t,{models:[gpt,grok],allowedProviders:["openai","xai"]});
  const {bindModelKeys}=await import("./providers.js");
  for(const route of gateway.config.models){
    t.after(bindModelKeys(route,["offline-"+route.provider+"-key"],0));
  }
  session.hooks.numberedModels=true;
  const {planner,plan}=fixture();
  const sent:string[]=[];
  t.mock.method(globalThis,"fetch",async(url:string,init:RequestInit)=>{
    const body=JSON.parse(String(init.body));
    sent.push(String(init.body));
    const provider=sent.length<=2?"openai":"xai";
    const native=protocol==="responses" && provider==="openai";
    assert.equal(url,registry.get(provider)!.endpoint+(native?"/responses":"/chat/completions"));
    assert.equal(new Headers(init.headers).get("authorization"),"Bearer offline-"+provider+"-key");
    assert.ok((native?body.max_output_tokens:body.max_completion_tokens)>0 && !body.stream);
    if(native && sent.length===2){
      assert.deepEqual(body.input.filter((i:any)=>i.type==="function_call_output").map((i:any)=>i.call_id),
        ["private-write","private-shell"]);
    }
    if(sent.length===2)return failure(503,"service outage");
    const calls=[
      {id:"private-write",function:{name:"create_file",arguments:{path:"done.txt",content:"KYRO"}}},
      {id:"private-shell",function:{name:"execute_shell",arguments:{command:"echo once >> count.txt"}}},
    ];
    if(native)return Response.json({object:"response",status:"completed",
      output:calls.map(call=>({type:"function_call",call_id:call.id,name:call.function.name,
        arguments:JSON.stringify(call.function.arguments)}))});
    const message=sent.length===1?{content:null,tool_calls:calls}:
      {content:[{type:"text",text:"Verified "},{type:"output_text",text:"the results."}]};
    return Response.json({id:"test",object:"chat.completion",model:body.model,created:1,
      choices:[{index:0,message:{role:"assistant",...message},finish_reason:sent.length===1?"tool_calls":"stop"}]});
  });
  let approvals=0;
  const result=await planner.runPlan(plan.id,async()=>{approvals++;return true;},root,{routing:session});
  assert.equal(result.status,"completed",JSON.stringify([result.steps,session.history]));
  assert.equal(sent.length,3);
  assert.match(sent[1]!,/private-shell/);
  assert.doesNotMatch(sent[2]!,/private-shell|private-write|tool_call_id|tool_calls|offline-openai-key/);
  assert.equal(sent[2]!.match(/Prior tool observation/g)?.length,2);
  assert.match(sent[2]!,/Verified 4 bytes/);
  assert.match(sent[2]!,/Exit code 0/);
  assert.equal(approvals,1);
  assert.equal(fs.readFileSync(path.join(root,"count.txt"),"utf8").trim(),"once");
});

test("a JSON-only endpoint can answer a streamed calculator request using legacy function fields",async t=>{
  const {session}=setup(t,{models:[groq]});
  const {askAI}=await import("./chat.js");
  const sent:string[]=[];
  t.mock.method(globalThis,"fetch",async(_url:string,init:RequestInit)=>{
    sent.push(String(init.body));
    const message=sent.length===1?{content:null,function_call:{name:"calculator",arguments:{expression:"300+42"}}}:
      {content:[{type:"text",text:"Answer "},{type:"text",text:"342"}]};
    return Response.json({id:"response",object:"chat.completion",model:groq.id,created:1,
      choices:[{index:0,message:{role:"assistant",...message},finish_reason:sent.length===1?"function_call":"stop"}]});
  });
  assert.equal(await askAI([{role:"user",content:"Add 300 and 42"}],session),"Answer 342");
  assert.equal(sent.length,2);
  assert.match(sent[1]!,/342/);
});

test("structured object plans pass local validation and ambiguous or blocked replies never become actions",async t=>{
  const {session}=setup(t,{models:[gemini]});
  const parsed={product:"Sum",design:"Add values",
    requirements:[{id:"R1",description:"Add",acceptance:"1 + 1 = 2"}],
    tasks:[{id:"T1",description:"Add",requirements:["R1"],dependencies:[],files:["sum.js"]}],testFile:"sum.test.js"};
  t.mock.method(globalThis,"fetch",async()=>Response.json({id:"test",model:gemini.id,created:1,object:"chat.completion",
    choices:[{index:0,message:{role:"assistant",parsed,content:null},finish_reason:"stop"}]}));
  assert.equal((await generateSpecification("Implement sum",session,"")).testFile,"sum.test.js");
  const {decodeResponse}=await import("./compatibility.js");
  const call={type:"function",id:"dup",function:{name:"execute_shell",arguments:{command:"example"}}};
  const decode=(message:object,finish_reason="stop")=>decodeResponse(Response.json({
    choices:[{message:{role:"assistant",...message},finish_reason}]}),{stream:false,structured:false});
  await assert.rejects(decode({tool_calls:[call,call]}),/invalid-output/);
  await assert.rejects(decode({tool_calls:[call]},"length"),/invalid-output/);
  await assert.rejects(decode({tool_calls:[call],refusal:"blocked"}),/invalid-output/);
  const example=JSON.stringify({tool_calls:[call]});
  const safe=await (await decode({content:example})).json();
  assert.equal(safe.choices[0].message.content,example);
  assert.equal(safe.choices[0].message.tool_calls,undefined);
});


const matrixPlan={
  product:"Add two numbers",design:"Export a CommonJS sum function",
  requirements:[{id:"R1",description:"Add numbers",acceptance:"Two plus three equals five"}],
  tasks:[{id:"T1",description:"Implement sum",dependencies:[],files:["sum.cjs"],requirements:["R1"]}],
  testFile:"sum.test.cjs",
};
const matrixRoutes=[
  primary,gemini,model("groq","openai/gpt-oss-20b"),local,model("ollama-cloud","ollama-cloud/remote:8b"),
  model("openai","gpt-5"),model("xai","grok-fixture"),
];

function events(parts:unknown[],done=true){
  const data=": keep-alive\r\n\r\n"+parts.map(part=>"data: "+JSON.stringify(part)+"\r\n\r\n").join("")+
    (done?"data: [DONE]\n\n":"");
  const bytes=new TextEncoder().encode(data);
  return new Response(new ReadableStream({start(controller){
    for(let i=0;i<bytes.length;i+=11)controller.enqueue(bytes.slice(i,i+11));
    controller.close();
  }}),{headers:{"content-type":"text/event-stream"}});
}

for(const route of matrixRoutes)test("wire compatibility through Ask, Plan, tool edits and real Node repair on "+route.provider,async t=>{
  const {answerQuestion}=await import("../desktop/questions.js");
  const {bindModelKeys}=await import("./providers.js");
  const {provider}=route;
  const {session,root,gateway}=setup(t,{models:[{...route,tasks:[...route.tasks,"inspect","debug"]}],allowedProviders:[provider]});
  gateway.config.providerOptions[provider]={workspaces:[session.workspace],unbilled:true,enabled:true,concurrency:1};
  const key="fixture-"+provider+"-private";
  if(provider!=="ollama")t.after(bindModelKeys(gateway.config.models[0]!,[key],0));
  session.hooks.numberedModels=true;
  session.hooks.retryToolCall=true;
  const tests='const test=require("node:test"),assert=require("node:assert/strict");test("R1 sum",()=>assert.equal(require("./sum.cjs")(2,3),5));';
  let turn=0;
  t.mock.method(globalThis,"fetch",async(url:string,init:RequestInit)=>{
    if(url.endsWith("/api/show")){
      assert.equal(provider,"ollama");
      assert.deepEqual(JSON.parse(String(init.body)),{model:route.id});
      return Response.json({capabilities:["completion","tools"]});
    }
    assert.equal(url,registry.get(provider)!.endpoint+"/chat/completions");
    assert.equal(new Headers(init.headers).get("authorization"),"Bearer "+(provider==="ollama"?"ollama":key));
    assert.ok(!String(init.body).includes(key));
    const body=JSON.parse(String(init.body));
    assert.equal(body.model,provider==="ollama-cloud"?"remote:8b":route.id);
    if(["groq","openai","xai"].includes(provider)){
      assert.ok(body.max_completion_tokens>0);
      assert.equal(body.max_tokens,undefined);
    }
    if(provider!=="openai")assert.equal(body.messages[0].role,"system");
    const meta={id:"matrix",model:body.model,created:1};
    const reply=(message:object,finish_reason="stop")=>Response.json({...meta,object:"chat.completion",
      choices:[{index:0,message:{role:"assistant",...message},finish_reason}],usage:{prompt_tokens:1,completion_tokens:2,total_tokens:3}});
    turn++;
    if(turn===1){
      assert.ok(!body.tools && !body.response_format);
      return reply({content:[{type:"reasoning",text:"not the answer"},{type:"text",text:"Project "},{type:"output_text",text:"ready"}]});
    }
    if(turn===2){
      if(provider==="ollama-cloud"){
        assert.equal(body.response_format,undefined);
        assert.match(body.messages[0].content,/JSON object matching this schema/);
      }else assert.equal(body.response_format.type,"json_schema");
      if(provider==="openai")return reply({parsed:matrixPlan,content:null});
      if(provider==="gemini")return reply({content:matrixPlan});
      return reply({content:JSON.stringify(matrixPlan)});
    }
    const name=turn===5?"modify_file":"create_file";
    const args=turn===4?{path:"sum.test.cjs",content:tests}:
      {path:"sum.cjs",content:turn===3?"module.exports=(a,b)=>a-b;":"module.exports=(a,b)=>a+b;"};
    assert.ok(body.tools.some((tool:any)=>tool.function.name===name));
    if(provider!=="openai")assert.doesNotMatch(JSON.stringify(body.tools),/"\$schema"|"default":/);
    if(turn===5)assert.match(String(init.body),/Expected 5, received -1/);
    // Some endpoints restart their IDs at call_0 on every fresh conversation.
    const fn={name,arguments:args};
    if(provider==="groq" || provider==="openrouter"){
      const json=JSON.stringify(args);
      const chunk=(delta:object,finish_reason:string|null=null)=>({...meta,object:"chat.completion.chunk",choices:[{index:0,delta,finish_reason}]});
      return events([chunk({role:"assistant",tool_calls:[{id:"call_0",type:"function",function:{name,arguments:json.slice(0,6)}}]}),
        chunk({tool_calls:[{function:{arguments:json.slice(6)}}]}),chunk({},"tool_calls"),
        {...meta,choices:[],usage:{prompt_tokens:1,completion_tokens:2,total_tokens:3}}]);
    }
    if(provider==="ollama")return reply({content:null,tool_calls:[{function:fn}]},"tool_calls");
    if(provider==="ollama-cloud")return reply({content:null,function_call:fn},"function_call");
    return reply({content:null,tool_calls:[{id:"call_0",type:"function",function:fn,
      ...(provider==="gemini" && {extra_content:{google:{thought_signature:"private-matrix-signature"}}})}]},"tool_calls");
  });
  const text=await answerQuestion("What does the project do?",{summary:"fixture",excerpts:[]},session,AbortSignal.timeout(15000));
  assert.equal(text,"Project ready");
  const planner=new Planner();
  const plan=await planner.createSpecification("Add two numbers",session);
  const approvals:string[]=[];
  const result=await planner.runPlan(plan.id,async actions=>{
    approvals.push(...actions.map(a=>a.stepId!));
    return true;
  },root,{routing:session,repairAcceptance:true});
  assert.equal(result.status,"completed",JSON.stringify([session.history,result.steps]));
  assert.deepEqual(approvals,["T1","TESTS","CHECK","REPAIR","CHECK"]);
  assert.equal(turn,5);
  assert.equal(fs.readFileSync(path.join(root,"sum.test.cjs"),"utf8"),tests);
  assert.match(result.steps.at(-1)!.result!,/Passed after one repair/);
  assert.doesNotMatch(JSON.stringify(result),/private-matrix-signature|fixture-[a-z-]+-private/);
});


test("stream assembly handles interleaved indices and never accepts incomplete or ambiguous proposals",async()=>{
  const {decodeResponse}=await import("./compatibility.js");
  const chunk=(delta:object,finish_reason:string|null=null)=>({choices:[{index:0,delta,finish_reason}]});
  const read=(...parts:unknown[])=>decodeResponse(events(parts),{stream:false,structured:false});
  const start=chunk({tool_calls:[
    {index:1,id:"second",function:{name:"read_file",arguments:'{"path":"'}},
    {index:0,id:"first",function:{name:"list_files",arguments:{path:"."}}},
  ]});
  const end=chunk({tool_calls:[{index:1,function:{arguments:'caf\u00e9.js"}'}}]},"tool_calls");
  const raw=await (await read(start,end,{choices:[],x_groq:{usage:{total_tokens:50}}})).json();
  const calls=raw.choices[0].message.tool_calls;
  assert.equal(raw.usage.total_tokens,50);
  assert.deepEqual(calls.map((c:{id:string})=>c.id),["first","second"]);
  assert.deepEqual(JSON.parse(calls[1].function.arguments),{path:"caf\u00e9.js"});
  await assert.rejects(read(start),/invalid-output/);
  await assert.rejects(read(start,chunk({tool_calls:[{function:{arguments:'x"}'}}]},"tool_calls")),/invalid-output/);
  await assert.rejects(read(start,chunk({refusal:"no"},"stop")),/invalid-output/);
  await assert.rejects(read(start,end,chunk({content:"extra"},"stop")),/invalid-output/);
  await assert.rejects(read(start,chunk({},"length")),/invalid-output/);
  await assert.rejects(read({choices:[{delta:{},finish_reason:"stop"},{delta:{}}]}),/invalid-output/);
  await assert.rejects(read(start,{error:{code:503,message:"provider down"}}),
    error=>classify(error,0,"openrouter").reason==="overload");
  const text=JSON.stringify({tool_calls:calls});
  const reply=await (await read(chunk({content:text},"stop"))).json();
  assert.equal(reply.choices[0].message.content,text);
  assert.equal(reply.choices[0].message.tool_calls,undefined);
});

test("a schema retry belongs to one route and leaves room for untried alternatives",async t=>{
  const {session}=setup(t,{models:[groq,gemini],maxAttempts:4});
  session.hooks.numberedModels=true;
  const sent:string[]=[];
  t.mock.method(globalThis,"fetch",async(_url:string,init:RequestInit)=>{
    const body=JSON.parse(String(init.body));
    sent.push(body.model+(body.response_format?" schema":" prompt"));
    if(body.response_format){
      if(body.model===groq.id)assert.equal(body.response_format.json_schema.strict,false);
      return Response.json({error:{message:"JSON schema is not supported"}},{status:400});
    }
    assert.match(body.messages[0].content,/JSON object matching this schema/);
    const content=body.model===groq.id?"invalid":JSON.stringify(matrixPlan);
    return Response.json({id:"retry",created:1,object:"chat.completion",model:body.model,
      choices:[{index:0,message:{role:"assistant",content},finish_reason:"stop"}]});
  });
  assert.equal((await generateSpecification("Implement sum",session,"")).testFile,"sum.test.cjs");
  assert.deepEqual(sent,[groq.id+" schema",groq.id+" prompt",gemini.id+" schema",gemini.id+" prompt"]);
  const limited=setup(t,{models:[groq,gemini],maxAttempts:4,maxRequests:2}).session;
  limited.hooks.numberedModels=true;
  await assert.rejects(generateSpecification("Implement sum",limited,""));
  assert.deepEqual(sent.slice(4),[groq.id+" schema",gemini.id+" schema"]);
});

test("Groq tool_use_failed is retryable on a pinned step without replaying rejected data",async t=>{
  const {session,root}=setup(t,{models:[groq]});
  const {TaskRun}=await import("../modes/agent/agent.js");
  session.hooks.retryToolCall=true;
  session.permittedModels=[{id:groq.id,provider:"groq"}];
  let count=0,approved=0;
  t.mock.method(globalThis,"fetch",async(_url:string,init:RequestInit)=>{
    assert.doesNotMatch(String(init.body),/private-rejected-content/);
    if(++count===1)return Response.json({error:{code:"tool_use_failed",type:"invalid_request_error",
      message:"Failed to call a function",failed_generation:"private-rejected-content"}},{status:400});
    assert.equal(JSON.parse(String(init.body)).tool_choice,"required");
    return geminiReply([{id:"ok",type:"function",function:{name:"create_file",arguments:{path:"done.js",content:"export const done=true;"}}}]);
  });
  const run=new TaskRun("Create done.js",root,async()=>{approved++;return true;},{routing:session});
  await run.step(run.goal,run.goal,["done.js"]);
  assert.equal(count,2);
  assert.equal(approved,1);
  assert.equal(session.history[1]?.outputIssue,"invalid-tool");
  assert.doesNotMatch(JSON.stringify(session.history),/private-rejected-content/);
});


test("an approved file step can switch providers mid-turn with colliding call IDs and no signed history leaks",async t=>{
  const {session,root}=setup(t,{models:[gemini,groq]});
  session.hooks.numberedModels=true;
  const {TaskRun}=await import("../modes/agent/agent.js");
  const task=new TaskRun("Create sum.cjs",root,async()=>true,{routing:session});
  task.tracker.stepId="T1";
  fs.writeFileSync(path.join(root,"guide.txt"),"Use CommonJS");
  const sent:string[]=[];
  t.mock.method(globalThis,"fetch",async(_url:string,init:RequestInit)=>{
    sent.push(String(init.body));
    const call={id:"call_0",type:"function",function:{name:"read_file",arguments:{path:"guide.txt"}}};
    if(sent.length===1)return geminiReply([{...call,extra_content:{google:{thought_signature:"original-signature"}}}]);
    if(sent.length===2)return failure(503,"overload");
    if(sent.length===3)return geminiReply([{...call,function:{name:"list_files",arguments:{path:"."}}}]);
    return geminiReply([{...call,id:"call_1",function:{name:"create_file",arguments:{path:"sum.cjs",content:"module.exports=(a,b)=>a+b;"}}}]);
  });
  assert.match(await task.step(task.goal,task.goal,["sum.cjs"]),/Verified targets/);
  assert.equal(sent.length,4);
  assert.match(sent[1]!,/original-signature/);
  assert.match(sent[1]!,/"tool_call_id":"call_0"/);
  assert.doesNotMatch(sent[2]!,/original-signature|tool_call_id|call_0/);
  assert.match(sent[2]!,/Use CommonJS/);
  assert.match(sent[3]!,/"tool_call_id":"call_0"/);
  assert.doesNotMatch(sent[3]!,/original-signature/);
  assert.equal(task.tracker.getActions().filter(a=>a.type==="file_create").length,1);
});

test("pinned OpenRouter corrects a slow plan on the next key and edits existing files through Node CHECK",async t=>{
  const {bindModelKeys}=await import("./providers.js");
  const router=model("openrouter","openrouter/free");
  const {gateway,session,root,advance}=setup(t,{models:[router,gemini]});
  t.after(bindModelKeys(gateway.config.models[0]!,["offline-primary-key","offline-backup-key"],0));
  session.permittedModels=[{id:router.id,provider:router.provider}];
  session.hooks.numberedModels=true;
  const old='module.exports = "Existing text.";';
  const bio='module.exports = "Existing text. Mahatma Gandhi advocated nonviolence.";';
  const check='const test=require("node:test"),assert=require("node:assert/strict");'+
    'test("R1 biography",()=>assert.match(require("./bio.js"),/Mahatma Gandhi/));';
  for(const [file,content] of Object.entries({"bio.js":old,"bio.test.js":"// prior checks",
    "game.js":"// unrelated source content","token.js":"// never include this"}))fs.writeFileSync(path.join(root,file),content);
  const goal="add the mahatama gandhi paragrah some feature here";
  const draft={product:"Expanded biography",design:"Update the text exported by bio.js",
    requirements:[{id:"R1",description:"Add a paragraph",acceptance:"Text mentions Mahatma Gandhi"}],
    tasks:[{id:"T1",description:"Update the biography",requirements:["R1"],dependencies:[],files:["bio.js"]}],
    testFile:"bio.test.js"};
  const calls:string[]=[],bodies:string[]=[];
  t.mock.method(globalThis,"fetch",async(_url:string,init:RequestInit)=>{
    calls.push(new Headers(init.headers).get("authorization")!);
    bodies.push(String(init.body));
    const reply=(message:object,finish_reason="stop")=>Response.json({id:"bio",model:router.id,created:1,object:"chat.completion",
      choices:[{index:0,message:{role:"assistant",...message},finish_reason}]});
    if(calls.length<=2){
      if(calls.length===1){
        advance(34521);
        return reply({content:JSON.stringify({...draft,design:"private-rejected-text",
          tasks:[{...draft.tasks[0],requirements:["R2"]}]})});
      }
      return reply({content:JSON.stringify(draft)});
    }
    const args=calls.length===3?{path:"bio.js",content:bio}:{path:"bio.test.js",content:check};
    return reply({content:null,tool_calls:[{id:"call_"+calls.length,type:"function",
      function:{name:"modify_file",arguments:JSON.stringify(args)}}]},"tool_calls");
  });
  const planner=new Planner();
  const plan=await planner.createSpecification(goal,session);
  for(const raw of bodies){
    const body=JSON.parse(raw);
    assert.equal(body.model,router.id);
    const prompt=JSON.parse(body.messages.at(-1).content);
    assert.match(prompt.locations,/source bio.js/);
    assert.match(prompt.locations,/test bio.test.js/);
    assert.doesNotMatch(raw,/unrelated source content|token\.js|private-rejected-text/);
  }
  const correction=JSON.parse(bodies[1]!);
  assert.equal(correction.response_format,undefined);
  assert.deepEqual(correction.messages.map((m:{role:string})=>m.role),["system","user"]);
  assert.match(correction.messages[0].content,/unknown requirement.*JSON object matching this schema/s);
  assert.equal(fs.readFileSync(path.join(root,"bio.js"),"utf8"),old);
  assert.match(session.history[1]?.planIssue ?? "",/unknown requirement/);
  assert.doesNotMatch(JSON.stringify(session.history),/private-rejected-text|offline-.*-key/);
  const approvals:string[]=[];
  const result=await planner.runPlan(plan.id,async actions=>{
    approvals.push(...actions.map(a=>a.stepId!));
    return true;
  },root,{routing:session});
  assert.equal(result.status,"completed",JSON.stringify([session.history,result.steps]));
  assert.deepEqual(approvals,["T1","TESTS","CHECK"]);
  assert.deepEqual(calls,["Bearer offline-primary-key",...Array(3).fill("Bearer offline-backup-key")]);
  assert.equal(fs.readFileSync(path.join(root,"bio.js"),"utf8"),bio);
  assert.equal(fs.readFileSync(path.join(root,"game.js"),"utf8"),"// unrelated source content");
});

test("redundant plan references normalize without weakening file or dependency checks",async t=>{
  const {session}=setup(t,{models:[gemini]});
  let proposal:object=matrixPlan;
  t.mock.method(globalThis,"fetch",async()=>Response.json({id:"fixture",model:gemini.id,created:1,object:"chat.completion",
    choices:[{index:0,message:{role:"assistant",content:JSON.stringify(proposal)},finish_reason:"stop"}]}));
  const task=matrixPlan.tasks[0]!;
  proposal={...matrixPlan,tasks:[{...task,requirements:["R1","R1"],files:["./sum.cjs","sum.cjs",".\\sum.test.cjs"]}]};
  const spec=await generateSpecification("Implement sum",session,"");
  assert.deepEqual(spec.tasks,matrixPlan.tasks);
  assert.equal(spec.testFile,"sum.test.cjs");
  for(const tasks of [
    [{...task,files:["sum.test.cjs"]}],
    [{...task,files:["../sum.cjs","sum.test.cjs"]}],
    [task,{...task,id:"T2",files:["SUM.cjs"]}],
    [{...task,dependencies:["T1"]}],
    [{...task,files:["dist/sum.cjs"]}],
  ]){
    proposal={...matrixPlan,tasks};
    await assert.rejects(generateSpecification("Implement sum",session,""),/invalid-output/);
  }
});

test("a fast plan correction that hits overload retains its instructions on the backup key",async t=>{
  const {bindModelKeys}=await import("./providers.js");
  const router=model("openrouter","openrouter/free");
  const {gateway,session}=setup(t,{models:[router]});
  t.after(bindModelKeys(gateway.config.models[0]!,["offline-primary-key","offline-backup-key"],0));
  session.hooks.numberedModels=true;
  const sent:string[]=[];
  t.mock.method(globalThis,"fetch",async(_url:string,init:RequestInit)=>{
    sent.push(String(init.body));
    if(sent.length===2)return Response.json({error:{code:503,message:"overload"}},{status:503});
    const content=JSON.stringify(sent.length===1?{...matrixPlan,tasks:[{...matrixPlan.tasks[0],dependencies:["T1"]}]}:matrixPlan);
    return Response.json({id:"retry",model:router.id,created:1,object:"chat.completion",
      choices:[{index:0,message:{role:"assistant",content},finish_reason:"stop"}]});
  });
  assert.equal((await generateSpecification("Implement sum",session,"")).testFile,matrixPlan.testFile);
  assert.equal(sent.length,3);
  assert.deepEqual(session.history.map(e=>e.keySlot),[1,1,1,1,2]);
  for(const raw of sent.slice(1)){
    const body=JSON.parse(raw);
    assert.equal(body.response_format,undefined);
    assert.match(body.messages[0].content,/dependency is missing or circular.*JSON object matching this schema/s);
  }
});

test("a length-limited pinned OpenRouter plan retries compactly with a bounded budget and accounts for both replies",async t=>{
  const route={...model("openrouter","openrouter/free"),maxOutput:2048};
  const {session}=setup(t,{models:[route,gemini]});
  session.permittedModels=[{id:route.id,provider:route.provider}];
  session.hooks.numberedModels=true;
  const sent:string[]=[];
  t.mock.method(globalThis,"fetch",async (url:string,init:RequestInit)=>{
    assert.equal(url,registry.get("openrouter")!.endpoint+"/chat/completions");
    sent.push(String(init.body));
    const cut=sent.length===1;
    return Response.json({id:"fixture",created:1,model:"routed/model:free",object:"chat.completion",
      choices:[{index:0,message:{role:"assistant",content:cut?'{"product":"truncated-private':JSON.stringify(matrixPlan)},
        finish_reason:cut?"length":"stop"}],usage:{prompt_tokens:20,completion_tokens:cut?2048:100,total_tokens:cut?2068:120}});
  });
  assert.equal((await generateSpecification("Implement sum",session,"")).product,matrixPlan.product);
  assert.equal(sent.length,2);
  const [first,second]=sent.map(x=>JSON.parse(x));
  assert.equal(second.max_tokens,2048);
  assert.deepEqual(first.response_format,second.response_format);
  assert.deepEqual(first.messages.at(-1),second.messages.at(-1));
  assert.ok(sent[1]!.length<sent[0]!.length);
  assert.deepEqual(second.reasoning,{effort:"low"});
  assert.match(sent[1]!,/cut short/);
  assert.doesNotMatch(sent[1]!+JSON.stringify(session.history),/truncated-private/);
  assert.equal(session.history[1]?.outputIssue,"output-limit");
  assert.equal(session.history[2]?.reason,"compact-plan");
  assert.equal(session.reportedTokens,2188);
});

test("Auto abandons repeated incomplete plans and rebuilds a fresh request for the next provider",async t=>{
  const {session}=setup(t,{models:[model("openrouter","openrouter/free"),gemini]});
  session.hooks.numberedModels=true;
  const sent:string[]=[];
  t.mock.method(globalThis,"fetch",async (_url:string,init:RequestInit)=>{
    const body=JSON.parse(String(init.body));
    sent.push(body.model);
    if(body.model==="openrouter/free")return events([{id:"cut",model:body.model,created:1,
      choices:[{index:0,delta:{role:"assistant",content:JSON.stringify(matrixPlan)},finish_reason:null}]}],false);
    assert.equal(body.reasoning,undefined);
    assert.doesNotMatch(String(init.body),/cut short/);
    return Response.json({candidates:[{content:{role:"model",parts:[{thought:true,text:"private"},
      {text:JSON.stringify(matrixPlan)}]},finishReason:"STOP"}]});
  });
  assert.equal((await generateSpecification("Implement sum",session,"")).product,matrixPlan.product);
  assert.deepEqual(sent,["openrouter/free","openrouter/free",gemini.id]);
  assert.deepEqual(session.history.filter(e=>e.event==="failure").map(e=>e.outputIssue),["incomplete","incomplete"]);
});

test("native refusals, unfinished actions, ambiguous replies and foreign formats cannot enter validation as proposals",async()=>{
  const {decodeResponse}=await import("./compatibility.js");
  const action={type:"function_call",name:"create_file",call_id:"id",arguments:"{}"};
  const completed={object:"response",status:"completed",output:[action]};
  const cases:[string,object,string][]=[
    ["openai",{...completed,status:"incomplete",incomplete_details:{reason:"max_output_tokens"}},"output-limit"],
    ["xai",{...completed,output:[action,{type:"message",role:"assistant",content:[{type:"refusal"}]}]},"blocked"],
    ["openai",{...completed,output:[action,action]},"invalid-tool"],
    ["openrouter",{...completed,choices:[]},"response-format"],
    ["groq",completed,"response-format"],
    ["gemini",{candidates:[{finishReason:"SAFETY"}]},"blocked"],
    ["gemini",{candidates:[{finishReason:"MAX_TOKENS"}]},"output-limit"],
    ["gemini",{candidates:[{finishReason:"MALFORMED_FUNCTION_CALL"}]},"invalid-tool"],
    ["ollama",{done:false,message:{role:"assistant",content:"incomplete"}},"incomplete"],
  ];
  for(const [provider,body,issue] of cases)await assert.rejects(
    decodeResponse(Response.json(body),{provider,stream:false,structured:false,tools:true}),{issue});
});

test("Responses inputs carry tool results by call ID and keep provider-specific options out of history",async()=>{
  const {responsesRequest}=await import("./provider-formats.js");
  const input=responsesRequest({model:"gpt-5-codex",max_completion_tokens:300,messages:[
    {role:"developer",content:"Instructions"},{role:"user",content:[{type:"text",text:"Calculate"}]},
    {role:"assistant",tool_calls:[{id:"call_1",function:{name:"calculator",arguments:"{}"}}]},
    {role:"tool",tool_call_id:"call_1",content:"42"}],
    tool_choice:{type:"function",function:{name:"calculator"}}});
  assert.deepEqual(input.input,[{role:"developer",content:"Instructions"},{role:"user",content:[{type:"input_text",text:"Calculate"}]},
    {type:"function_call",call_id:"call_1",name:"calculator",arguments:"{}"},
    {type:"function_call_output",call_id:"call_1",output:"42"}]);
  assert.deepEqual(input.tool_choice,{type:"function",name:"calculator"});
  assert.equal(input.store,false);
});

for(const route of [model("openai","gpt-5-codex"),{...model("xai","grok-fixture"),protocol:"responses" as const},
  gemini,local,model("ollama-cloud","ollama-cloud/remote:8b")]){
  test("native replies through Ask, Plan, approved Build and Node verification on "+route.provider,async t=>{
    const {answerQuestion}=await import("../desktop/questions.js");
    const {bindModelKeys}=await import("./providers.js");
    const {provider}=route;
    const {session,root,gateway}=setup(t,{models:[{...route,tasks:[...route.tasks,"inspect","debug"]}],allowedProviders:[provider]});
    gateway.config.providerOptions[provider]={workspaces:[session.workspace],unbilled:true,enabled:true,concurrency:1};
    if(provider!=="ollama")t.after(bindModelKeys(gateway.config.models[0]!,["offline-native-key"],0));
    session.hooks.numberedModels=true;
    let turn=0;
    t.mock.method(globalThis,"fetch",async(url:string,init:RequestInit)=>{
      if(url.endsWith("/api/show"))return Response.json({capabilities:["completion","tools"]});
      const body=JSON.parse(String(init.body));
      const responses=provider==="openai" || provider==="xai";
      assert.equal(url,registry.get(provider)!.endpoint+(responses?"/responses":"/chat/completions"));
      assert.equal(init.redirect,"error");
      turn++;
      const text=turn===1?"Ready":JSON.stringify(matrixPlan);
      const fn={name:"create_file",arguments:turn===3?{path:"sum.cjs",content:"module.exports=(a,b)=>a+b;"}:
        {path:"sum.test.cjs",content:'const test=require("node:test"),a=require("node:assert/strict");test("R1 addition",()=>a.equal(require("./sum.cjs")(2,3),5));'}};
      if(responses){
        assert.equal(body.store,false);
        assert.equal(body.stream,false);
        assert.ok(body.max_output_tokens>0 && body.input.length>=1);
        assert.equal(body.messages,undefined);
        if(turn===2)assert.equal(body.text.format.type,"json_schema");
        if(turn>2)assert.ok(body.tools.some((tool:{name:string})=>tool.name==="create_file"));
        return Response.json({object:"response",status:"completed",output:[{type:"reasoning",summary:[]},
          turn<=2?{type:"message",role:"assistant",content:[{type:"output_text",text}]}:
            {type:"function_call",call_id:"call_"+turn,name:fn.name,arguments:JSON.stringify(fn.arguments)}],
          usage:{input_tokens:20,output_tokens:5,total_tokens:25}});
      }
      if(provider==="gemini")return Response.json({candidates:[{finishReason:"STOP",content:{role:"model",parts:[
        {thought:true,text:"private thoughts"},turn<=2?{text}:{functionCall:{name:fn.name,args:fn.arguments,id:"fc_"+turn},thoughtSignature:"private signature"}]}}],
        usageMetadata:{promptTokenCount:20,candidatesTokenCount:3,thoughtsTokenCount:2,totalTokenCount:25}});
      return Response.json({done:true,done_reason:"stop",message:{role:"assistant",thinking:"private thoughts",
        ...(turn<=2?{content:text}:{content:"",tool_calls:[{function:fn}]})},prompt_eval_count:20,eval_count:5});
    });
    assert.equal(await answerQuestion("What is here?",{summary:"fixture",excerpts:[]},session,AbortSignal.timeout(15000)),"Ready");
    const planner=new Planner();
    const plan=await planner.createSpecification("Add two numbers",session);
    const result=await planner.runPlan(plan.id,async()=>true,root,{routing:session});
    assert.equal(result.status,"completed",JSON.stringify([session.history,result.steps]));
    assert.equal(turn,4);
    assert.equal(session.reportedTokens,100);
    assert.doesNotMatch(JSON.stringify(result),/private thoughts|private signature|offline-native-key/);
  });
}
