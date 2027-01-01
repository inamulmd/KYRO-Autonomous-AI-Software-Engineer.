import test,{type TestContext} from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import {tmpdir} from "node:os";
import path from "node:path";
import {pathToFileURL} from "node:url";
import {chromium} from "playwright";
import {WorkspaceRoutes,modelId,routeOperation} from "./routes.js";
import {Planner,canRetrySpecification} from "../modes/planner/planner.js";
import {ModelGateway,RoutingSession} from "../ai/model-gateway.js";
import {credential,redact,registry,workspaceIdentity} from "../ai/providers.js";
import {contentDigest} from "../modes/agent/action-tracker.js";
import {answerQuestion} from "./questions.js";
import {Website} from "./preview.js";
import {Desktop} from "./controller.js";
import {TaskStore} from "../modes/task-store.js";
import type {Infer} from "../modes/agent/agent.js";

process.env.DOTENV_CONFIG_PATH=process.platform==="win32"?"NUL":"/dev/null";
process.env.OPENROUTER_API_KEY="offline-desktop-credential";
process.env.KYRO_MODEL_POOL=JSON.stringify({models:[
  {id:"openrouter/free",billing:"free",inputCost:0,outputCost:0,tools:true,structured:true},
]});

function fixture(t:TestContext,infer?:Infer){
  const dir=fs.mkdtempSync(path.join(tmpdir(),"kyro-desk-"));
  const root=path.join(dir,"Parcel");
  fs.mkdirSync(root);
  const store=new TaskStore(path.join(dir,"data"));
  const vault=new Map<string,string>();
  const app=new Desktop(store,infer,{
    load:async scope=>vault.get(scope) ?? null,
    save:async(scope,value)=>{vault.set(scope,value);},
  });
  t.after(async()=>{await app.close();store.close();fs.rmSync(dir,{recursive:true,force:true});});
  return {app,root,store,vault};
}
async function until(app:Desktop,kind:"approval"|"outcome"){
  for(let i=0;i<250;i++){
    const state=await app.dispatch({type:"state"});
    if (state && typeof state==="object" && "outcome" in state && state[kind]) return state;
    await new Promise(resolve=>setTimeout(resolve,20));
  }
  throw new Error("Missing "+kind);
}

test("desktop editor authorizes an exact action once, rejects stale saves and excludes sensitive files",async t=>{
  const {app,root,store}=fixture(t);
  const name=path.join(root,"a.txt");
  fs.writeFileSync(name,"one");
  fs.writeFileSync(path.join(root,".env"),"secret=hidden");
  await app.open(root);
  assert.deepEqual(await app.dispatch({type:"tree",dir:""}),["a.txt"]);
  for(const file of ["../x",".env","C:\\danger","/elsewhere","a.txt/../x"]) {
    await assert.rejects(app.dispatch({type:"read",file}));
  }
  const loaded=await app.dispatch({type:"read",file:"a.txt"});
  assert.ok(loaded && typeof loaded==="object" && "hash" in loaded);
  const write={type:"save",file:"a.txt",body:"two",hash:loaded.hash};
  await app.dispatch(write);
  const {approval}=await until(app,"approval");
  assert.match(approval!.preview,/\+two/);
  await assert.rejects(app.open(root),/Finish/);
  const decision={type:"decide",id:approval!.id,nonce:approval!.nonce,accept:true};
  await assert.rejects(app.dispatch({...decision,id:"another"}),/unavailable/);
  assert.equal(fs.readFileSync(name,"utf8"),"one");
  await app.dispatch(decision);
  await assert.rejects(app.dispatch(decision),/unavailable/);
  assert.equal((await until(app,"outcome")).outcome!.status,"completed");
  assert.equal(fs.readFileSync(name,"utf8"),"two");
  assert.match(store.changes("cli",approval!.id).diff("a.txt"),/\+two/);
  await app.dispatch(write);
  assert.match((await until(app,"outcome")).outcome!.error!,/changed/);
  await app.dispatch({type:"command",command:"node --version"});
  const review=(await until(app,"approval")).approval!;
  await app.dispatch({type:"decide",id:review.id,nonce:review.nonce,accept:false});
  assert.equal((await until(app,"outcome")).outcome!.status,"failed");
  assert.equal(store.inspect("cli",review.id).data.actions[0]!.status,"rejected");
  const other=path.join(root,"child");
  fs.mkdirSync(other);
  await app.open(other);
  await assert.rejects(app.dispatch({type:"result",id:review.id}),/outside/);
});

test("provider settings isolate workspaces, keys and edits and fail closed on unreadable data",async t=>{
  const {root,vault}=fixture(t);
  let readOnly=false;
  const routes=new WorkspaceRoutes({
    load:async scope=>vault.get(scope) ?? null,
    save:async(scope,value)=>{
      if(readOnly)throw Error("storage failed");
      if(value)vault.set(scope,value);
      else vault.delete(scope);
    },
  });
  t.after(()=>routes.clear());
  const workspace=workspaceIdentity(root);
  const request=(change:unknown)=>routeOperation.parse({type:"routes",workspace,revision:routes.describe().revision,change});
  const update=(change:unknown)=>routes.update(request(change));
  await routes.open(workspace);
  const first={kind:"add",provider:"openrouter",confirmed:true,model:"a/one:free",key:"fixture-key001"};
  const old=request(first);
  assert.throws(()=>request({...first,confirmed:false}));
  assert.throws(()=>modelId("openrouter","a/paid"));
  assert.throws(()=>modelId("openrouter","https://example.org/a/one:free"));
  assert.throws(()=>modelId("ollama","large:cloud"));
  assert.equal(modelId("gemini","models/test-flash"),"test-flash");
  assert.equal(modelId("ollama","https://ollama.com/library/example:8b"),"example:8b");
  await routes.update(old);
  await assert.rejects(routes.update(old),/Settings changed/);
  await assert.rejects(update({kind:"add",provider:"groq",model:"test",reuse:first.model,confirmed:true}),/API key/);
  const second={kind:"add",provider:"openrouter",model:"a/two:free",reuse:first.model,confirmed:true};
  await update(second);
  await update({kind:"up",id:second.model});
  await update({kind:"replace",id:first.model,key:"fixture-key002"});
  await update({kind:"toggle",id:first.model});
  const other=path.join(root,"other");
  fs.mkdirSync(other);
  await routes.open(workspaceIdentity(other));
  assert.equal(routes.describe().custom,true);
  assert.deepEqual(routes.describe().items.map(m=>m.id),[second.model,first.model]);
  assert.equal(routes.describe().items[0]?.status,"Unavailable");
  assert.doesNotMatch(JSON.stringify(routes.describe()),/fixture-key/);
  await assert.rejects(update(first),/Settings changed/);
  await routes.open(workspace);
  const models=routes.gateway.config.models;
  assert.deepEqual(models.map(m=>m.id),[second.model,first.model]);
  assert.deepEqual(models.map(m=>credential(registry.get(m.provider)!,m)),["fixture-key001","fixture-key002"]);
  assert.equal(routes.describe().items[1]?.status,"Disabled");
  assert.doesNotMatch(JSON.stringify([routes.describe(),models]),/fixture-key/);
  assert.doesNotMatch(redact("fixture-key001 fixture-key002"),/fixture-key/);
  readOnly=true;
  await assert.rejects(update({kind:"remove",id:first.model}),/Unable to save/);
  assert.equal(routes.describe().items.length,2);
  readOnly=false;
  for(const m of models)await update({kind:"remove",id:m.id});
  assert.throws(()=>routes.assertAvailable(),/No models/);
  await update({kind:"reset"});
  assert.equal(vault.size,0);
  assert.equal(routes.describe().custom,false);
  await update(first);
  vault.set([...vault.keys()][0]!,"unreadable");
  await routes.open(workspace);
  assert.equal(routes.available,false);
  assert.throws(()=>routes.assertAvailable(),/protected provider settings/);
});

async function savedKeys(t:TestContext){
  const {root,vault}=fixture(t);
  const routes=new WorkspaceRoutes({
    load:async scope=>vault.get(scope) ?? null,
    save:async(scope,value)=>{vault.set(scope,value);},
  });
  t.after(()=>routes.clear());
  const workspace=workspaceIdentity(root);
  await routes.open(workspace);
  const update=(change:unknown)=>routes.update(routeOperation.parse({type:"routes",workspace,revision:routes.describe().revision,change}));
  const id="vendor/first:free";
  await update({kind:"add",provider:"openrouter",model:id,key:"fixture-slot-1",confirmed:true});
  await update({kind:"addKey",id,key:"fixture-slot-2"});
  await update({kind:"selectKey",id,index:1});
  await update({kind:"add",provider:"openrouter",model:"vendor/second:free",key:"fixture-slot-3",confirmed:true});
  await update({kind:"addKey",id:"vendor/second:free",key:"fixture-slot-4"});
  await update({kind:"add",provider:"gemini",model:"test-flash",key:"fixture-slot-5",confirmed:true});
  await routes.open(workspace);
  const session=()=>{
    const routing=new RoutingSession(routes.gateway);
    routing.bindWorkspace(root);
    return routing;
  };
  return {routes,session,id};
}

test("key checks use only the selected provider, preserve secrets and respect project access",async t=>{
  const {routes,id}=await savedKeys(t);
  const before=routes.describe();
  const {workspace,revision}=before;
  const input={type:"testKey" as const,workspace,revision,provider:"openrouter" as const,model:id,source:id,confirmed:true as const};
  const signal=new AbortController().signal;
  const sent:{url:string;auth:string|null;body:unknown;redirect:unknown}[]=[];
  let status=200;
  t.mock.method(globalThis,"fetch",async(url:string,init:RequestInit)=>{
    sent.push({url,auth:new Headers(init.headers).get("authorization"),body:init.body,redirect:init.redirect});
    if(status===0)throw Error("private provider failure fixture-slot-2");
    if(status!==200)return Response.json({error:{message:"private error fixture-slot-2"}},{status});
    if(url.endsWith("/key"))return Response.json({data:{is_free_tier:true,label:"private key info"}});
    return Response.json({data:[{id}]});
  });
  const checked=await routes.testKey(input,signal);
  assert.equal(checked.ok,true);
  assert.deepEqual(sent.map(r=>[r.url,r.auth]),[
    ["https://openrouter.ai/api/v1/key","Bearer fixture-slot-2"],
    ["https://openrouter.ai/api/v1/models",null],
  ]);
  assert.ok(sent.every(r=>!r.body && r.redirect==="error"));
  const missing=await routes.testKey({...input,model:"vendor/missing:free"},signal);
  assert.equal(missing.ok,false);
  assert.match(missing.message,/Key accepted.*not listed/);
  for(const [code,pattern] of [[401,/rejected/],[403,/denied/],[429,/quota/],[503,/temporarily/],[0,/connection/]] as const){
    status=code;
    const result=await routes.testKey(input,signal);
    assert.equal(result.ok,false);
    assert.match(result.message,pattern);
    assert.doesNotMatch(JSON.stringify(result),/fixture-slot|private/);
  }
  assert.deepEqual(routes.describe(),before);
  const count=sent.length;
  await assert.rejects(routes.testKey({...input,workspace:"other"},signal),/Settings changed/);
  await assert.rejects(routes.testKey({...input,provider:"gemini",model:"test-flash"},signal),/selection/);
  await assert.rejects(routes.testKey({...input,model:"https://example.org/x"},signal),/official/);
  await routes.update({type:"routes",workspace,revision,change:{kind:"revoke",provider:"openrouter"}});
  await assert.rejects(routes.testKey(input,signal),/Settings changed/);
  await assert.rejects(routes.testKey({...input,revision:routes.describe().revision},signal),/Allow this provider/);
  assert.equal(sent.length,count);
});

test("Groq draft checks send no project information and save nothing",async t=>{
  const {app,root,vault}=fixture(t);
  const {routes}=await app.open(root);
  const input={type:"testKey",workspace:routes.workspace,revision:routes.revision,provider:"groq",
    model:"test-groq",key:"draft-test-groq",confirmed:true};
  const requests:string[]=[];
  t.mock.method(globalThis,"fetch",async(url:string,init:RequestInit)=>{
    requests.push(url);
    assert.equal(new Headers(init.headers).get("authorization"),"Bearer draft-test-groq");
    assert.equal(init.body,undefined);
    return Response.json({data:[{id:"test-groq",active:true}]});
  });
  await assert.rejects(app.dispatch({...input,confirmed:false}),/Invalid request/);
  const result=await app.dispatch(input);
  assert.ok(result && typeof result==="object" && "ok" in result && result.ok);
  assert.deepEqual(requests,["https://api.groq.com/openai/v1/models"]);
  assert.equal(vault.size,0);
  assert.doesNotMatch(JSON.stringify(result),/draft-test-groq/);
});

test("edit keeps backup keys and order, and rejects duplicate IDs and replacement keys",async t=>{
  const {routes,id}=await savedKeys(t);
  const {workspace,revision}=routes.describe();
  const edit=(model:string,key?:string)=>routes.update({type:"routes",workspace,revision,
    change:{kind:"edit",id,model,confirmed:true,key}});
  await assert.rejects(edit("vendor/second:free"),/already saved/);
  await assert.rejects(edit(id,"fixture-slot-1"),/duplicate key/);
  await assert.rejects(edit("vendor/paid"),/free/);
  assert.equal(routes.describe().revision,revision);
  await edit("https://openrouter.ai/vendor/new:free","replacement-fixture");
  await routes.open(workspace);
  const first=routes.describe().items[0]!;
  assert.deepEqual([first.id,first.keyCount,first.selected],["vendor/new:free",2,1]);
  const m=routes.gateway.config.models[0]!;
  const provider=registry.get("openrouter")!;
  assert.equal(credential(provider,m,0),"fixture-slot-1");
  assert.equal(credential(provider,m),"replacement-fixture");
  assert.doesNotMatch(JSON.stringify(routes.describe()),/fixture-slot|replacement-fixture/);
});

test("the selected key goes first, a working backup stays in the task and Auto exhausts keys before changing company",async t=>{
  const {routes,session,id}=await savedKeys(t);
  const sent:string[]=[];
  const bodies:string[]=[];
  let failAll=false;
  t.mock.method(globalThis,"fetch",async(url:string,init:RequestInit)=>{
    const body=String(init.body);
    bodies.push(body);
    const model=JSON.parse(body).model;
    const auth=new Headers(init.headers).get("authorization");
    sent.push([new URL(url).hostname,model,auth].join(" "));
    if(model!=="test-flash" && (failAll || auth==="Bearer fixture-slot-2")){
      const status=auth==="Bearer fixture-slot-2"?408:503;
      return Response.json({error:{code:status,message:"temporary failure"}},{status});
    }
    return Response.json({id:"test",model,object:"chat.completion",created:1,
      usage:{prompt_tokens:10,completion_tokens:3,total_tokens:13},
      choices:[{index:0,message:{role:"assistant",content:"OK"},finish_reason:"stop"}]});
  });
  const ask=(s:RoutingSession)=>answerQuestion("Hello",{summary:"fixture-slot-1 fixture-slot-2",excerpts:[]},s,new AbortController().signal);
  const pinned=session();
  pinned.permittedModels=[{id,provider:"openrouter"}];
  assert.equal(await ask(pinned),"OK");
  assert.equal(await ask(pinned),"OK");
  const first="openrouter.ai "+id+" Bearer fixture-slot-";
  assert.deepEqual(sent,[first+"2",first+"1",first+"1"]);
  assert.equal(routes.describe().items[0]?.status,"Working");
  assert.equal(routes.describe().items[0]?.selected,1);
  assert.deepEqual(pinned.history.map(e=>[e.event,e.keySlot]),[["selected",2],["failure",2],["switch",1]]);
  failAll=true;
  const auto=session();
  assert.equal(await ask(auto),"OK");
  assert.equal(auto.requests,5);
  const failed=auto.history.filter(e=>e.event==="failure");
  assert.deepEqual(failed.map(e=>e.httpStatus),[408,503,503,503]);
  assert.ok(failed.every(e=>!e.localTimeout && e.elapsedMs!==undefined));
  assert.deepEqual(sent.slice(3),[first+"2",first+"1","openrouter.ai vendor/second:free Bearer fixture-slot-3",
    "openrouter.ai vendor/second:free Bearer fixture-slot-4","generativelanguage.googleapis.com test-flash Bearer fixture-slot-5"]);
  assert.doesNotMatch(JSON.stringify([bodies,pinned.history,auto.history,routes.describe(),routes.gateway.config]),/fixture-slot-/);
});

test("interactive time allows for backup keys, respects pins and remains cancellable",async t=>{
  const {session,id}=await savedKeys(t);
  const routing=session();
  function budget(expected:number){
    const start=Date.now();
    const {deadline}=routing.interactiveDeadline();
    assert.ok(deadline>=start+expected && deadline<=Date.now()+expected);
  }
  budget(120_000);
  routing.permittedModels=[{id,provider:"openrouter"},{id:"test-flash",provider:"gemini"}];
  budget(90_000);
  routing.permittedModels=[{id,provider:"openrouter"}];
  budget(60_000);
  const stop=new AbortController();
  const result=routing.request({purpose:"plan",...routing.interactiveDeadline(stop.signal)},async()=>{
    stop.abort(new Error("user cancelled"));
    return "late";
  });
  await assert.rejects(result,/user cancelled/);
  assert.equal(routing.requests,1);
  assert.equal(routing.history.some(e=>e.event==="failure"),false);
});

test("stalled keys leave time for a different provider within the interactive deadline",async t=>{
  const {session,id}=await savedKeys(t);
  const routing=session();
  routing.permittedModels=[{id,provider:"openrouter"},{id:"test-flash",provider:"gemini"}];
  let checks=0;
  const signal=AbortSignal.timeout(1500);
  const result=await routing.request({purpose:"plan",signal,deadline:Date.now()+1500,checkBeforeResume:()=>{checks++;}},
    async ({model})=>{
      if(model.id===id)await new Promise(()=>{});
      return model.id;
    });
  assert.equal(result,"test-flash");
  assert.equal(routing.requests,3);
  assert.equal(checks,1);
  const failures=routing.history.filter(e=>e.event==="failure");
  assert.equal(failures.length,2);
  for(const failure of failures){
    assert.equal(failure.localTimeout,true);
    assert.equal(failure.httpStatus,undefined);
    assert.ok(failure.elapsedMs && failure.elapsedMs>0);
  }
});

test("key retries respect provider backoff, permission failures and request limits",async t=>{
  const {session,id}=await savedKeys(t);
  const request={purpose:"plan" as const,signal:new AbortController().signal};
  const denied=session();
  await assert.rejects(denied.request(request,async()=>{throw {status:401};}),/authentication/);
  assert.equal(denied.requests,1);
  const capped=session();
  capped.requestLimit=1;
  await assert.rejects(capped.request(request,async()=>{throw {status:408};}),/budget exhausted/);
  assert.equal(capped.requests,1);
  const scoped=session();
  assert.equal(await scoped.request(request,async attempt=>{
    if(attempt.keyIndex===1)throw {status:429,scope:"key"};
    return attempt.model.id;
  }),id);
  assert.equal(scoped.requests,2);
  const delayed=session();
  assert.equal(await delayed.request(request,async attempt=>{
    if(attempt.model.id===id)throw {status:503,headers:{"Retry-After":"10"}};
    return attempt.model.id;
  }),"vendor/second:free");
  assert.equal(delayed.requests,2);
});

test("provider order applies and a shared quota skips even a separate key at that company",async t=>{
  const {root}=fixture(t);
  let saved:string|null=null;
  const routes=new WorkspaceRoutes({load:async scope=>scope==="shared"?saved:null,save:async(_scope,value)=>{saved=value;}});
  t.after(()=>routes.clear());
  const workspace=workspaceIdentity(root);
  await routes.open(workspace);
  const update=(change:unknown)=>routes.update(routeOperation.parse({type:"routes",workspace,revision:routes.describe().revision,change}));
  await update({kind:"add",provider:"gemini",model:"test-flash",key:"test-key-001",confirmed:true});
  await update({kind:"add",provider:"openrouter",model:"a/one:free",key:"test-key-002",confirmed:true});
  await update({kind:"add",provider:"openrouter",model:"a/two:free",key:"test-key-003",confirmed:true});
  await update({kind:"addKey",id:"a/one:free",key:"test-key-004"});
  await update({kind:"providerUp",id:"a/one:free"});
  const session=new RoutingSession(routes.gateway);
  session.bindWorkspace(root);
  const tried:string[]=[];
  const selected=await session.request({purpose:"plan",signal:new AbortController().signal},async({model})=>{
    tried.push(model.id);
    if(model.provider==="openrouter")throw {status:429,message:"shared account quota exhausted"};
    return model.id;
  });
  assert.equal(selected,"test-flash");
  assert.deepEqual(tried,["a/one:free","test-flash"]);
  await update({kind:"up",id:"a/two:free"});
  assert.equal(routes.describe().items[0]?.status,"Cooling down");
});

test("desktop opens a project, reviews a feature, runs real Node tests and shows the final diff",{timeout:90000},async t=>{
  const environmentKey=process.env.OPENROUTER_API_KEY!;
  delete process.env.OPENROUTER_API_KEY;
  t.after(()=>{process.env.OPENROUTER_API_KEY=environmentKey;});
  const draft={
    product:"Calculate the parcel total",design:"Use an integer calculation in a single module.",
    requirements:[{id:"R1",description:"Combine prices",acceptance:"Two plus three returns five"}],
    tasks:[{id:"T1",description:"Implement the total function",requirements:["R1"],files:["total.mjs"],dependencies:[]}],
    testFile:"total.test.mjs",
  };
  const files=[
    ["total.mjs","export function total(a,b){return a+b;}"],
    ["total.test.mjs",'import test from "node:test"; import assert from "node:assert/strict"; import {total} from "./total.mjs"; test("R1 total",()=>assert.equal(total(2,3),5));'],
  ];
  const {app,root,store}=fixture(t,async messages=>{
    if(messages.length!==1)return {text:"File verified.",calls:[]};
    const [file,content]=files.shift()!;
    return {text:"",calls:[{toolName:"create_file",toolCallId:file!,input:{path:file,content}}]};
  });
  fs.writeFileSync(path.join(root,"README.md"),"# Parcel");
  fs.writeFileSync(path.join(root,"index.html"),"<h1>Parcel</h1><script>parent.document.title='unsafe'</script>");
  store.memory.add("cli",root,"decision","Use integer cents");
  const sent:string[]=[];
  t.mock.method(globalThis,"fetch",async(url:string,init:RequestInit)=>{
    const body=String(init.body);
    const model=JSON.parse(body).model;
    sent.push(model);
    const auth=new Headers(init.headers).get("authorization");
    const expected=sent.length===1?"dummy-key-one":sent.length===2?"dummy-key-two":"dummy-key-three";
    assert.equal(auth,"Bearer "+expected);
    assert.doesNotMatch(body,/dummy-key-/);
    if(sent.length<=2){
      assert.equal(url,"https://openrouter.ai/api/v1/chat/completions");
      const message=sent.length===1?"model-specific rate limit":"shared account quota exhausted";
      return Response.json({error:{code:429,message}},{status:429});
    }
    assert.equal(url,"https://api.groq.com/openai/v1/chat/completions");
    return Response.json({
      id:"test",model:"fixture",created:1,object:"chat.completion",usage:{prompt_tokens:60,completion_tokens:22,total_tokens:82},
      choices:[{index:0,message:{role:"assistant",content:JSON.stringify(draft)},finish_reason:"stop"}],
    });
  });
  const browser=await chromium.launch({headless:true});
  t.after(()=>browser.close());
  const page=await browser.newPage({viewport:{width:1380,height:840}});
  const errors:string[]=[];
  page.on("pageerror",err=>errors.push(err.message));
  page.setDefaultTimeout(12000);
  await page.exposeFunction("kyro",(req:{type:string})=>req.type==="pick"?app.open(root):app.dispatch(req));
  await page.goto(pathToFileURL(path.resolve("desktop/index.html")).href);
  const click=async(name:string)=>page.getByRole("button",{name,exact:true}).click();
  async function snapshot(name:string){
    if(process.env.KYRO_DESKTOP_SHOTS==="1"){
      fs.mkdirSync(".kyro",{recursive:true});
      await page.screenshot({path:".kyro/desktop-"+name+".png"});
    }
  }
  await page.locator("#cta").waitFor();
  await snapshot("welcome");
  await page.locator("#cta").click();
  await click("README.md");
  assert.equal(await page.locator("#editor").inputValue(),"# Parcel");
  await page.locator("#editor").fill("Unapproved text");
  await click("Review save");
  await click("Reject");
  await page.locator("#editor").waitFor();
  assert.equal(await page.locator("#editor").inputValue(),"Unapproved text");
  assert.equal(fs.readFileSync(path.join(root,"README.md"),"utf8"),"# Parcel");
  await page.locator("#editor").fill("# Parcel");
  await click("index.html");
  await click("Preview");
  await page.frameLocator("iframe").getByText("Parcel",{exact:true}).waitFor();
  assert.equal(await page.title(),"KYRO");
  await click("Project memory");
  await page.getByText("Use integer cents").waitFor();
  await click("Settings");
  assert.equal(await page.locator("#model option").count(),1);
  async function add(company:string,model:string,secret:string){
    await click("+ Add model");
    const form=page.locator(".provider-form");
    await form.getByLabel("Provider",{exact:true}).selectOption(company);
    if(model.startsWith("https:")){
      await snapshot("add-model");
      assert.equal(await form.getByLabel("API key",{exact:true}).getAttribute("type"),"password");
    }
    await form.getByLabel("Model ID or model page link").fill(model);
    await form.getByLabel("API key",{exact:true}).fill(secret);
    await form.getByRole("checkbox").check();
    await form.getByRole("button",{name:"Save model"}).click();
    await form.waitFor({state:"detached"});
  }
  await add("openrouter","https://openrouter.ai/vendor/alpha:free","dummy-key-one");
  await add("openrouter","vendor/beta:free","dummy-key-two");
  await add("groq","test-groq","dummy-key-three");
  assert.doesNotMatch(await page.locator("body").innerText(),/dummy-key-/);
  assert.equal(await page.locator("#model option").count(),4);
  await snapshot("providers");
  await page.locator("#model").selectOption("test-groq");
  assert.match(await page.locator(".hint").innerText(),/Only this model and its keys/);
  await page.locator("#model").selectOption("");
  await page.locator("#goal").fill("Implement parcel totals and test a two plus three example.");
  await click("Send request");
  await page.getByText("Plan ready").waitFor().catch(async error=>{
    console.log(await page.locator("#error").textContent(),errors,await page.locator("#activity").textContent());
    throw error;
  });
  assert.deepEqual(sent,["vendor/alpha:free","vendor/beta:free","test-groq"]);
  assert.match(await page.locator("#messages").innerText(),/Switched from vendor\/beta:free to test-groq/);
  await click("Settings");
  assert.ok(await page.getByRole("button",{name:"+ Add model",exact:true}).isDisabled());
  assert.ok(await page.getByRole("button",{name:"Approve plan",exact:true}).isDisabled());
  await click("View plan");
  await snapshot("plan");
  assert.ok(!fs.existsSync(path.join(root,"total.mjs")));
  await page.setViewportSize({width:1354,height:651});
  await click("Approve plan");
  for(const token of ["+export function","+import test","node --test"]){
    await page.locator(".diff").filter({hasText:token}).waitFor();
    if(token==="+export function"){
      const dialog=page.getByRole("dialog",{name:"Approval required"});
      await dialog.waitFor();
      assert.match(await dialog.getByRole("timer").innerText(),/[0-5]:[0-5]\d remaining/);
      const bounds=await dialog.getByRole("button",{name:"Approve actions"}).boundingBox();
      assert.ok(bounds && bounds.y>=0 && bounds.y+bounds.height<=651);
      await snapshot("approval");
      await click("Review later");
      await click("Settings");
      await click("Review actions");
      await dialog.waitFor();
      assert.equal(fs.existsSync(path.join(root,"total.mjs")),false);
    }
    await click("Approve actions");
  }
  await page.getByText("Execution report").waitFor();
  assert.match(await page.locator("#content").innerText(),/1 passing Node tests covering R1/);
  await snapshot("report");
  assert.equal(store.list("cli")[0]!.status,"completed");
  assert.doesNotMatch(JSON.stringify(store.inspect("cli",store.list("cli")[0]!.id)),/dummy-key-/);
  await page.locator("button.item").filter({hasText:"total.mjs"}).click();
  assert.match(await page.locator(".diff").innerText(),/\+export function total/);
  await click("Terminal");
  await page.locator("#command").fill("node --version");
  await page.locator("#command").press("Enter");
  await click("Approve actions");
  await page.locator("#log").filter({hasText:/v\d+\.\d+\.\d+/}).waitFor();
  assert.deepEqual(errors,[]);
});

test("a pinned chat retries its other key, shows both timeouts and Use Auto lets Gemini answer",async t=>{
  const {app,root,store}=fixture(t);
  fs.writeFileSync(path.join(root,"README.md"),"Project details for other questions");
  const initial=await app.open(root);
  let revision=initial.routes.revision;
  for(const [provider,model] of [["openrouter","openrouter/free"],["gemini","gemini-3.8-flash"]]){
    await app.dispatch({type:"routes",workspace:initial.routes.workspace,revision:revision++,
      change:{kind:"add",provider,model,key:provider+"-dummy-key",confirmed:true}});
  }
  await app.dispatch({type:"routes",workspace:initial.routes.workspace,revision:revision++,
    change:{kind:"addKey",id:"openrouter/free",key:"second-dummy-key"}});
  const requests:{model:string;url:string;body:string}[]=[];
  t.mock.method(globalThis,"fetch",async(url:string,init:RequestInit)=>{
    const body=String(init.body);
    requests.push({model:JSON.parse(body).model,url,body});
    if(requests.length<=2)return Response.json({error:{code:408,message:"timeout"}},{status:408});
    return Response.json({id:"test",model:"gemini-3.8-flash",object:"chat.completion",created:1,
      usage:{prompt_tokens:10,completion_tokens:3,total_tokens:13},
      choices:[{index:0,message:{role:"assistant",content:"Hello from Gemini."},finish_reason:"stop"}]});
  });
  const browser=await chromium.launch({headless:true});
  t.after(()=>browser.close());
  const page=await browser.newPage({viewport:{width:1340,height:720}});
  page.setDefaultTimeout(6000);
  await page.exposeFunction("kyro",(req:unknown)=>app.dispatch(req));
  await page.goto(pathToFileURL(path.resolve("desktop/index.html")).href);
  await page.locator("#model").selectOption("openrouter/free");
  await page.locator("#settings").click();
  const send=async()=>{
    await page.locator("#goal").fill("hii");
    await page.locator("#send").click();
    await page.locator("#send:enabled").waitFor();
  };
  await send();
  assert.deepEqual(requests.map(r=>r.model),["openrouter/free","openrouter/free"]);
  assert.match(await page.locator("#messages").innerText(),/Trying Key 2 on openrouter\/free after timeout/);
  assert.match(await page.locator("#messages .notice").innerText(),/openrouter\/free timed out.*HTTP 408.*Use Auto/);
  assert.match(await page.locator("#content").innerText(),/Key 1.*timeout.*HTTP 408/);
  await page.getByRole("button",{name:"Use Auto",exact:true}).click();
  assert.equal(await page.locator("#model").inputValue(),"");
  assert.equal(requests.length,2);
  await send();
  assert.deepEqual(requests.map(r=>r.model),["openrouter/free","openrouter/free","gemini-3.8-flash"]);
  assert.equal(requests[2]?.url,"https://generativelanguage.googleapis.com/v1beta/openai/chat/completions");
  for(const r of requests)assert.doesNotMatch(r.body,/response_format|"tools":|Project details|dummy-key/);
  assert.match(await page.locator("#messages .entry").last().innerText(),/Hello from Gemini/);
  assert.equal(store.list("cli").length,0);
});

test("Agent answers project questions and retains failed model replies in the conversation",{timeout:60000},async t=>{
  const {root,store,app}=fixture(t);
  fs.mkdirSync(path.join(root,"src"));
  fs.writeFileSync(path.join(root,"src","App.jsx"),"export default function App(){return 'Parcel tracking';}");
  fs.writeFileSync(path.join(root,"README.md"),"# Parcel\nTrack deliveries in a 3D city.");
  fs.writeFileSync(path.join(root,"package.json"),JSON.stringify({dependencies:{react:"19"},scripts:{dev:"vite"}}));
  fs.writeFileSync(path.join(root,".env"),"private-marker-123");
  fs.writeFileSync(path.join(root,".gitignore"),"ignore-me.md");
  fs.writeFileSync(path.join(root,"ignore-me.md"),"private-marker-123");
  const requests:string[]=[];
  t.mock.method(globalThis,"fetch",async(_url:string,init:RequestInit)=>{
    const body=String(init.body);
    requests.push(body);
    if(requests.length===4)return Response.json({error:{code:408,message:"timed out"}},{status:408});
    if(requests.length!==2)return Response.json({error:{code:400,message:"secret provider text"}},{status:400});
    return Response.json({
      id:"test",model:"fixture",created:1,object:"chat.completion",
      usage:{prompt_tokens:60,completion_tokens:22,total_tokens:82},
      choices:[{index:0,message:{role:"assistant",content:"Parcel tracks deliveries in a 3D city (README.md)."},finish_reason:"stop"}],
    });
  });
  const browser=await chromium.launch({headless:true});
  t.after(()=>browser.close());
  const page=await browser.newPage({viewport:{width:1060,height:700}});
  page.setDefaultTimeout(8000);
  const errors:string[]=[];
  page.on("pageerror",error=>errors.push(error.message));
  await page.exposeFunction("kyro",(req:{type:string})=>req.type==="pick"?app.open(root):app.dispatch(req));
  await page.goto(pathToFileURL(path.resolve("desktop/index.html")).href);
  await page.locator("#cta").click();
  await page.locator("#model").selectOption("openrouter/free");
  await page.locator("#settings").click();
  async function send(text:string){
    await page.locator("#goal").fill(text);
    await page.locator("#send").click();
    await page.locator("#send:enabled").waitFor();
  }
  const chat=page.locator("#messages");
  await send("check the project the structure");
  await send("check the project structure");
  assert.equal(requests.length,0);
  assert.equal(await chat.getByText(/Local workspace summary/).count(),2);
  assert.match(await chat.innerText(),/src\/.*App.jsx/);
  await send("tell me what this project is about");
  assert.equal(requests.length,1);
  assert.match(await chat.locator(".notice").innerText(),/configuration/);
  assert.match(await chat.locator(".entry").last().innerText(),/Track deliveries/);
  await send("What does this project do?");
  assert.match(await chat.locator(".entry").last().innerText(),/Parcel tracks deliveries/);
  assert.equal(await chat.locator(".notice").count(),1);
  assert.equal(requests.length,2);
  assert.match(await page.locator("#content").innerText(),/simple \| text/);
  for(const body of requests){
    assert.equal(JSON.parse(body).model,"openrouter/free");
    assert.match(body,/Track deliveries/);
    assert.doesNotMatch(body,/response_format|"tools":|private-marker|ignore-me|offline-desktop-credential/);
  }
  assert.equal(await page.locator("#activity").innerText(),"");
  assert.equal(store.list("cli").length,0);
  if(process.env.KYRO_DESKTOP_SHOTS==="1"){
    fs.mkdirSync(".kyro",{recursive:true});
    await page.screenshot({path:".kyro/desktop-answer.png"});
  }
  await send("Build a shipping form");
  assert.equal(requests.length,3);
  assert.match(await chat.locator(".entry").last().innerText(),/configuration/);
  const count=await chat.locator(".entry").count();
  await send("Build a contact page");
  assert.equal(await chat.locator(".entry").count(),count+2);
  assert.match(await chat.locator(".entry").last().innerText(),/openrouter\/free timed out.*Retry after.*pinned to openrouter\/free/);
  assert.doesNotMatch(await chat.innerText(),/private-marker|ignore-me|secret provider text|offline-desktop-credential/);
  assert.deepEqual(errors,[]);
});

test("Gemini form keeps the masked key through validation and save errors and restores the saved model",async t=>{
  const {app,root,vault}=fixture(t);
  const browser=await chromium.launch({headless:true});
  t.after(()=>browser.close());
  const page=await browser.newPage({viewport:{width:1330,height:720}});
  page.setDefaultTimeout(6000);
  await page.exposeFunction("kyro",(req:{type:string})=>req.type==="pick"?app.open(root):app.dispatch(req));
  await page.goto(pathToFileURL(path.resolve("desktop/index.html")).href);
  await page.locator("#cta").click();
  await page.locator("#settings").click();
  const click=(name:string)=>page.getByRole("button",{name,exact:true}).click();
  await click("+ Add model");
  const form=page.locator(".provider-form");
  const model=form.getByLabel("Model ID or model page link");
  const key=form.getByLabel("API key",{exact:true});
  const notice=form.getByRole("alert");
  const id="gemini-3.1-flash-lite";
  const dummy="gemini-test-credential";
  const sent:string[]=[];
  t.mock.method(globalThis,"fetch",async(url:string,init:RequestInit)=>{
    const headers=new Headers(init.headers);
    const value=headers.get("x-goog-api-key")!;
    sent.push(value);
    assert.equal(url,"https://generativelanguage.googleapis.com/v1beta/models?pageSize=1000");
    assert.ok(!init.body && !headers.has("authorization"));
    if(value==="invalid-fixture-key")return Response.json({error:{message:"API key not valid. private provider text"}},{status:400});
    return Response.json({models:[{name:"models/"+id}]});
  });
  await form.getByLabel("Provider",{exact:true}).selectOption("gemini");
  assert.equal(await model.inputValue(),id);
  await model.fill("Gemini API Key");
  await key.fill(dummy);
  await form.getByRole("checkbox").check();
  await click("Save model");
  assert.match(await notice.innerText(),/Gemini model ID/);
  assert.equal(await key.inputValue(),dummy);
  assert.equal(await key.getAttribute("type"),"password");
  assert.equal(vault.size,0);
  await model.fill("https://example.org/untrusted");
  await click("Save model");
  await notice.filter({hasText:"official model page"}).waitFor();
  assert.equal(await key.inputValue(),dummy);
  assert.ok(await form.getByRole("checkbox").isChecked());
  await click("Use "+id);
  assert.equal(await model.inputValue(),id);
  assert.equal(await key.inputValue(),dummy);
  await click("Save model");
  await form.waitFor({state:"detached"});
  assert.equal(vault.size,1);
  await page.locator("#open").click();
  await page.locator("#settings").click();
  await page.locator(".model-entry").filter({hasText:id}).waitFor();
  assert.match(await page.locator(".model-entry").innerText(),/Saved key/);
  assert.ok(!JSON.stringify(await app.dispatch({type:"state"})).includes(dummy));
  await click("Edit");
  assert.equal(await key.inputValue(),"");
  assert.equal(await model.isEditable(),true);
  const result=form.locator(".key-result");
  const snapshot=vault.get("shared");
  await click("Test key");
  await result.filter({hasText:"Key accepted"}).waitFor();
  assert.deepEqual(sent,[dummy]);
  assert.equal(await key.inputValue(),"");
  await key.fill("invalid-fixture-key");
  assert.ok(await result.isHidden());
  await click("Test key");
  await result.filter({hasText:"API key rejected"}).waitFor();
  assert.match(await result.innerText(),/HTTP 400/);
  assert.doesNotMatch(await result.innerText(),/private provider|fixture-key/);
  assert.equal(vault.get("shared"),snapshot);
  await key.fill("replacement-test-key");
  await click("Test key");
  await result.filter({hasText:"Model listed"}).waitFor();
  assert.equal(await key.inputValue(),"replacement-test-key");
  assert.equal(vault.get("shared"),snapshot);
  await form.getByRole("checkbox").check();
  await click("Save changes");
  await form.waitFor({state:"detached"});
  assert.equal(JSON.parse([...vault.values()][0]!).rows[0].key,"replacement-test-key");
  await click("+ Key");
  await key.fill("another-fixture-key");
  await form.getByRole("checkbox").check();
  await click("Add key");
  const picker=page.getByLabel("Preferred key for "+id);
  const oldPicker=await picker.elementHandle();
  await picker.selectOption("1");
  await page.waitForFunction(select=>!select.isConnected,oldPicker);
  await page.locator("#open").click();
  await page.locator("#settings").click();
  await picker.waitFor();
  assert.equal(await picker.inputValue(),"1");
  assert.doesNotMatch(await page.locator("body").innerText(),/gemini-test-credential|replacement-test-key|another-fixture/);
  if(process.env.KYRO_DESKTOP_SHOTS==="1"){
    fs.mkdirSync(".kyro",{recursive:true});
    await page.screenshot({path:".kyro/desktop-keys.png"});
  }
  await click("Edit");
  await click("Test key");
  await result.filter({hasText:"Key 2"}).filter({hasText:"Key accepted"}).waitFor();
  assert.equal(sent.at(-1),"another-fixture-key");
  if(process.env.KYRO_DESKTOP_SHOTS==="1")await page.screenshot({path:".kyro/desktop-test-key.png"});
  await model.fill("gemini-updated");
  await click("Save changes");
  await form.waitFor({state:"detached"});
  await page.locator(".model-entry").filter({hasText:"gemini-updated"}).waitFor();
  const row=JSON.parse(vault.get("shared")!).rows[0];
  assert.deepEqual([row.key,row.extra,row.selected],["replacement-test-key",["another-fixture-key"],1]);
});

test("website launch is local, approval-bound and stops on workspace change",async t=>{
  const {app,root}=fixture(t);
  await app.open(root);
  const review=async()=>{
    const result=await app.dispatch({type:"siteReview"});
    assert.ok(result && typeof result==="object" && "nonce" in result);
    return {type:"siteStart",nonce:result.nonce};
  };
  await assert.rejects(review(),/index.html/);
  const file=path.join(root,"index.html");
  fs.writeFileSync(file,"<h1>First</h1>");
  fs.writeFileSync(path.join(root,".env"),"SECRET=hidden");
  const stale=await review();
  fs.writeFileSync(file,"<h1>Second</h1>");
  await assert.rejects(app.dispatch(stale),/changed/);
  const cancelled=await review();
  await app.dispatch({type:"siteStop"});
  await assert.rejects(app.dispatch(cancelled),/expired/);
  const start=await review();
  const result=await app.dispatch(start);
  assert.ok(result && typeof result==="object" && "origin" in result);
  const origin=result.origin;
  assert.match(origin,/^http:\/\/127\.0\.0\.1:\d+$/);
  assert.equal(await (await fetch(origin)).text(),"<h1>Second</h1>");
  assert.equal((await fetch(origin+"/.env")).status,404);
  const next=path.join(root,"next");
  fs.mkdirSync(next);
  await app.open(next);
  await assert.rejects(fetch(origin));
  await assert.rejects(app.dispatch(start),/expired/);
});

test("Vite preview detects missing dependencies and rejects arbitrary script launchers",t=>{
  const {root}=fixture(t);
  const site=new Website();
  fs.writeFileSync(path.join(root,"index.html"),"<p>Test</p>");
  const pkg=path.join(root,"package.json");
  fs.writeFileSync(pkg,JSON.stringify({scripts:{dev:"node custom.js"}}));
  assert.throws(()=>site.review(root),/different launcher/);
  fs.writeFileSync(pkg,JSON.stringify({devDependencies:{vite:"latest"}}));
  assert.throws(()=>site.review(root),/Vite is missing/);
});

test("shared catalogue imports legacy keys while preserving project grants and duplicate models",async t=>{
  const {root,vault}=fixture(t);
  const a=workspaceIdentity(root), b=workspaceIdentity(path.join(root,"other")), c=workspaceIdentity(path.join(root,"new"));
  const id="gemini-test";
  for(const [workspace,key] of [[a,"key-first-001"],[b,"key-second-002"]] as const){
    vault.set(contentDigest(workspace),JSON.stringify({version:1,workspace,rows:[{provider:"gemini",id,key,enabled:true}]}));
  }
  const routes=new WorkspaceRoutes({
    list:async()=>[...vault.keys()],load:async scope=>vault.get(scope) ?? null,
    save:async(scope,value)=>{if(value)vault.set(scope,value);else vault.delete(scope);},
  });
  t.after(()=>routes.clear());
  const update=async(change:unknown)=>{
    const {workspace,revision}=routes.describe();
    await routes.update(routeOperation.parse({type:"routes",workspace,revision,change}));
  };
  await routes.open(c);
  assert.deepEqual([...vault.keys()],["shared"]);
  assert.equal(routes.describe().items[0]?.keyCount,2);
  assert.equal(routes.describe().items[0]?.status,"Unavailable");
  assert.equal(routes.gateway.eligible(routes.gateway.config.models[0]!,c),false);
  assert.doesNotMatch(redact("key-first-001 key-second-002"),/key-/);
  await update({kind:"allow",provider:"gemini"});
  await update({kind:"add",provider:"gemini",model:id,key:"key-third-003",confirmed:true});
  await update({kind:"selectKey",id,index:2});
  await routes.open(b);
  const company=registry.get("gemini")!;
  assert.equal(routes.describe().items[0]?.status,"Configured");
  assert.equal(credential(company,routes.gateway.config.models[0]!),"key-third-003");
  await update({kind:"deleteKey",id,index:0});
  assert.equal(credential(company,routes.gateway.config.models[0]!),"key-third-003");
  await update({kind:"revoke",provider:"gemini"});
  assert.equal(routes.describe().items[0]?.status,"Unavailable");
  await routes.open(a);
  assert.equal(routes.describe().items[0]?.status,"Configured");
  assert.doesNotMatch(JSON.stringify(routes.describe()),/key-third|key-second|key-first/);
});

test("project chat picker restores conversation, pin and follow-up context across projects and restart",async t=>{
  const {app,root,vault,store}=fixture(t);
  const other=path.join(root,"next");
  fs.mkdirSync(other);
  fs.writeFileSync(path.join(root,"README.md"),"Delivery tracker");
  fs.writeFileSync(path.join(other,"README.md"),"Separate project");
  let selected=root,controller=app;
  const initial=await app.open(root);
  await app.dispatch({type:"routes",workspace:initial.routes.workspace,revision:initial.routes.revision,
    change:{kind:"add",provider:"openrouter",model:"vendor/chats:free",key:"chat-fixture-key",confirmed:true}});
  const calls:string[]=[];
  t.mock.method(globalThis,"fetch",async(_url:string,init:RequestInit)=>{
    assert.equal(new Headers(init.headers).get("authorization"),"Bearer chat-fixture-key");
    calls.push(String(init.body));
    return Response.json({id:"test",created:1,model:"model",object:"chat.completion",
      usage:{prompt_tokens:10,completion_tokens:7,total_tokens:17},
      choices:[{index:0,message:{role:"assistant",content:"Answer number "+calls.length},finish_reason:"stop"}]});
  });
  const browser=await chromium.launch({headless:true});
  t.after(()=>browser.close());
  const page=await browser.newPage({viewport:{width:1100,height:720}});
  page.setDefaultTimeout(6000);
  await page.exposeFunction("kyro",(req:{type:string})=>req.type==="pick"?controller.open(selected):controller.dispatch(req));
  await page.goto(pathToFileURL(path.resolve("desktop/index.html")).href);
  await page.locator("#cta").waitFor();
  const send=async(text:string)=>{
    await page.locator("#goal").fill(text);
    await page.locator("#send").click();
    await page.locator("#send:enabled").waitFor();
  };
  const messages=page.locator("#messages");
  await page.locator("#model").selectOption("vendor/chats:free");
  await send("What is the alpha milestone?");
  await messages.getByText("Answer number 1").waitFor();
  await page.locator("#reset").click();
  await page.locator("#messages .user").waitFor({state:"detached"});
  await page.locator("#model").selectOption("");
  await send("What is the beta milestone?");
  assert.doesNotMatch(calls[1]!,/alpha milestone|Answer number 1/);
  const first=await page.locator("#threads option").filter({hasText:"alpha milestone"}).getAttribute("value");
  await page.locator("#threads").selectOption(first!);
  await messages.getByText("Answer number 1").waitFor();
  assert.equal(await page.locator("#model").inputValue(),"vendor/chats:free");
  selected=other;
  await page.locator("#open").click();
  await messages.getByText(/Ask about next/).waitFor();
  assert.doesNotMatch(await messages.innerText(),/alpha|beta/);
  await page.locator("#access").click();
  await page.getByRole("button",{name:"Allow for project"}).click();
  await page.locator("#access").waitFor({state:"hidden"});
  await send("Tell me about this separate project");
  assert.doesNotMatch(calls[2]!,/alpha|beta|Delivery tracker/);
  await page.locator("#reset").click();
  await page.locator("#messages .user").waitFor({state:"detached"});
  await app.close();
  controller=new Desktop(store,undefined,{load:async name=>vault.get(name) ?? null,save:async(name,data)=>{vault.set(name,data);}});
  t.after(()=>controller.close());
  selected=root;
  await page.locator("#open").click();
  await messages.getByText("Answer number 1").waitFor();
  assert.equal(await page.locator("#model").inputValue(),"vendor/chats:free");
  await send("How should we continue?");
  assert.match(calls[3]!,/alpha milestone/);
  assert.match(calls[3]!,/Answer number 1/);
  assert.doesNotMatch(calls[3]!,/beta milestone|separate project/i);
  assert.equal(await page.locator("#threads option").count(),2);
  page.once("dialog",dialog=>dialog.accept());
  await page.locator("#deleteChat").click();
  await messages.getByText("Answer number 2").waitFor();
  assert.equal(await page.locator("#threads option").count(),1);
  assert.equal(await page.locator("#model").inputValue(),"");
});

test("pending file approval survives a desktop reload before the user decides",async t=>{
  const {app,root}=fixture(t);
  const target=path.join(root,"package.json");
  fs.writeFileSync(target,"{}");
  await app.open(root);
  const browser=await chromium.launch({headless:true});
  t.after(()=>browser.close());
  const page=await browser.newPage({viewport:{width:1354,height:651}});
  page.setDefaultTimeout(4500);
  await page.exposeFunction("kyro",(req:unknown)=>app.dispatch(req));
  await page.goto(pathToFileURL(path.resolve("desktop/index.html")).href);
  await page.getByText("package.json",{exact:true}).click();
  await page.locator("#editor").fill('{"type":"module"}');
  await page.getByRole("button",{name:"Review save"}).click();
  const approve=page.getByRole("button",{name:"Approve actions",exact:true});
  await approve.waitFor();
  const first=(await until(app,"approval")).approval!;
  await page.reload();
  await approve.waitFor();
  assert.equal((await until(app,"approval")).approval!.nonce,first.nonce);
  assert.equal(fs.readFileSync(target,"utf8"),"{}");
  await page.getByRole("button",{name:"Reject",exact:true}).click();
  await until(app,"outcome");
  assert.equal(fs.readFileSync(target,"utf8"),"{}");
});

test("an expired first write after analysis allows a new plan review without replaying actions",async t=>{
  const {app,root,store}=fixture(t);
  const previous=new Planner(store);
  const model="fixture/review:free";
  const routing=new RoutingSession(new ModelGateway({models:[
    {id:model,billing:"free",inputCost:0,outputCost:0,tools:true,structured:true},
  ]}));
  routing.bindWorkspace(root);
  const draft={product:"Todo list",design:"A small CLI.",
    requirements:[{id:"R1",description:"List tasks",acceptance:"Empty list on startup"}],
    tasks:[{id:"T1",description:"Create the manifest",requirements:["R1"],files:["package.json"],dependencies:[]}],
    testFile:"todo.test.mjs"};
  let requests=0;
  t.mock.method(globalThis,"fetch",async()=>{
    requests++;
    return Response.json({id:"test",model:"fixture",object:"chat.completion",created:1,
      choices:[{index:0,message:{role:"assistant",content:JSON.stringify(draft)},finish_reason:"stop"}],
      usage:{prompt_tokens:5,completion_tokens:10,total_tokens:15}});
  });
  const plan=await previous.createSpecification("Create a todo app",routing);
  await previous.runPlan(plan.id,async()=>new Promise<boolean>(()=>{}),root,{
    approvalMs:30,routing,infer:async messages=>({text:"",calls:messages.length===1?
      [{toolCallId:"read",toolName:"list_files",input:{path:"."}}]:
      [{toolCallId:"write",toolName:"create_file",input:{path:"package.json",content:"{}"}}]}),
  });
  const record=store.inspect("cli",plan.id);
  assert.equal(record.data.steps[0]?.error,"Approval timed out");
  assert.deepEqual(record.data.actions.map(a=>a.status),["executed","expired"]);
  assert.equal(canRetrySpecification(record),true);
  for(const status of ["approved","running","executed","rejected","failed"] as const){
    const actions=[...record.data.actions,{...record.data.actions[1]!,status}];
    assert.equal(canRetrySpecification({...record,data:{...record.data,actions}}),false);
  }
  const {routes}=await app.open(root);
  // Use a dedicated model so unrelated timeout fixtures cannot mask approval recovery.
  await app.dispatch({type:"routes",workspace:routes.workspace,revision:routes.revision,
    change:{kind:"add",provider:"openrouter",model,key:"approval-retry-fixture",confirmed:true}});
  const report=await app.dispatch({type:"result",id:plan.id});
  assert.ok(report && typeof report==="object" && "retryable" in report && report.retryable);
  const retry=await app.dispatch({type:"retry",id:plan.id,model:""});
  assert.ok(retry && typeof retry==="object" && "draft" in retry && retry.draft);
  assert.notEqual(retry.draft.id,plan.id);
  assert.equal(retry.approval,undefined);
  assert.equal(requests,1);
  assert.equal(fs.existsSync(path.join(root,"package.json")),false);
  assert.equal(store.inspect("cli",plan.id).status,"failed");
});

test("pinned Flash-Lite discards a malformed response and reviews one fresh tool call",async t=>{
  const {app,root,store}=fixture(t);
  const initial=await app.open(root);
  const model="gemini-3.1-flash-lite";
  await app.dispatch({type:"routes",workspace:initial.routes.workspace,revision:initial.routes.revision,
    change:{kind:"add",provider:"gemini",model,key:"flash-lite-fixture-key",confirmed:true}});
  const draft={product:"Todo list",design:"Store tasks in a file",
    requirements:[{id:"R1",description:"Store tasks",acceptance:"Loading returns all tasks"}],
    tasks:[{id:"T1",description:"Implement storage",requirements:["R1"],files:["lib/storage.js"],dependencies:[]}],
    testFile:"test/todo.test.js"};
  const sent:{url:string;auth:string|null;body:string}[]=[];
  const reply=(message:object,finish_reason="stop")=>Response.json({id:"test",model,object:"chat.completion",created:1,
    choices:[{index:0,message:{role:"assistant",...message},finish_reason}],
    usage:{prompt_tokens:5,completion_tokens:10,total_tokens:15}});
  t.mock.method(globalThis,"fetch",async(url:string,init:RequestInit)=>{
    sent.push({url,auth:new Headers(init.headers).get("authorization"),body:String(init.body)});
    if(sent.length===1)return reply({content:JSON.stringify(draft)});
    if(sent.length===2){
      const broken={id:"test",model,object:"chat.completion.chunk",created:1,choices:[{index:0,
        delta:{role:"assistant",tool_calls:[{index:0,id:"broken",type:"function",
          function:{name:"create_file",arguments:'{"path":"lib/storage.js","content":"discarded-private-fragment'}}]},finish_reason:"length"}]};
      return new Response("data: "+JSON.stringify(broken)+"\n\ndata: [DONE]\n\n",{headers:{"content-type":"text/event-stream"}});
    }
    return reply({content:null,tool_calls:[{id:"fresh",type:"function",function:{name:"create_file",
      arguments:JSON.stringify({path:"lib/storage.js",content:"export const tasks = [];"})}}]},"tool_calls");
  });
  const state=await app.dispatch({type:"plan",goal:"Create a todo app",model});
  assert.ok(state && typeof state==="object" && "draft" in state && state.draft);
  const id=state.draft.id;
  await app.dispatch({type:"run",id});
  const {approval,events}=await until(app,"approval");
  assert.equal(sent.length,3);
  assert.ok(sent.every(req=>req.url==="https://generativelanguage.googleapis.com/v1beta/openai/chat/completions" &&
    req.auth==="Bearer flash-lite-fixture-key" && JSON.parse(req.body).model===model));
  assert.ok(!JSON.parse(sent[1]!.body).stream);
  const repaired=JSON.parse(sent[2]!.body);
  assert.ok(!repaired.stream);
  assert.equal(repaired.tool_choice,"required");
  assert.doesNotMatch(sent[2]!.body,/execute_shell|discarded-private-fragment/);
  assert.deepEqual(events.map(e=>e.event),["selected","failure","retry"]);
  assert.ok(events[1]?.outputIssue);
  assert.match(approval!.preview,/export const tasks/);
  assert.doesNotMatch(JSON.stringify([approval,events,store.inspect("cli",id)]),/discarded-private-fragment|flash-lite-fixture-key/);
  assert.equal(fs.existsSync(path.join(root,"lib","storage.js")),false);
  await app.dispatch({type:"decide",id,nonce:approval!.nonce,accept:false});
  await until(app,"outcome");
  assert.equal(fs.existsSync(path.join(root,"lib","storage.js")),false);
  assert.equal(store.inspect("cli",id).data.actions.length,1);
  assert.equal(canRetrySpecification(store.inspect("cli",id)),false);
});

test("a second unusable file proposal stops with no actions and allows fresh review on the original pin",async t=>{
  const {app,root,store}=fixture(t);
  const initial=await app.open(root);
  const model="gemini-3.1-flash-lite";
  await app.dispatch({type:"routes",workspace:initial.routes.workspace,revision:initial.routes.revision,
    change:{kind:"add",provider:"gemini",model,key:"test-flash-key",confirmed:true}});
  const draft={product:"Todo list",design:"Store tasks in a file",
    requirements:[{id:"R1",description:"Store tasks",acceptance:"Loading returns all tasks"}],
    tasks:[{id:"T1",description:"Implement storage",requirements:["R1"],files:["lib/storage.js"],dependencies:[]}],
    testFile:"test/todo.test.js"};
  let requests=0;
  t.mock.method(globalThis,"fetch",async()=>{
    requests++;
    if(requests===2){
      return Response.json({id:"test",model,object:"chat.completion",created:1,choices:[{index:0,
        message:{role:"assistant",content:"I made it"},finish_reason:"stop"}]});
    }
    const wrong={content:null,tool_calls:[{id:"wrong",type:"function",function:{name:"create_file",
      arguments:JSON.stringify({path:"not-reviewed.js",content:"unauthorized"})}}]};
    return Response.json({id:"test",model,object:"chat.completion",created:1,
      choices:[{index:0,message:{role:"assistant",...(requests===1?{content:JSON.stringify(draft)}:wrong)},
        finish_reason:requests===1?"stop":"tool_calls"}],
      usage:{prompt_tokens:5,completion_tokens:10,total_tokens:15}});
  });
  const state=await app.dispatch({type:"plan",goal:"Create a todo app",model});
  assert.ok(state && typeof state==="object" && "draft" in state && state.draft);
  const id=state.draft.id;
  await app.dispatch({type:"run",id});
  await until(app,"outcome");
  const record=store.inspect("cli",id);
  assert.equal(requests,3);
  assert.deepEqual(record.data.actions,[]);
  assert.deepEqual(record.data.history.filter(e=>e.event==="failure").map(e=>e.outputIssue),["missing-tool","invalid-tool"]);
  assert.equal(canRetrySpecification(record),true);
  assert.deepEqual(fs.readdirSync(root),[]);
  assert.deepEqual(record.data.permittedModels,[{id:model,provider:"gemini"}]);
});

test("failed task report names the provider error and offers fresh approval without repeating planning",async t=>{
  const {app,root,store}=fixture(t);
  const previous=new Planner(store);
  const routing=new RoutingSession(new ModelGateway({
    models:[{id:"openrouter/free",provider:"openrouter",billing:"free",inputCost:0,outputCost:0,tools:true,structured:true},
      {id:"gemini-3.8-flash",provider:"gemini",billing:"free",inputCost:0,outputCost:0,tools:true,structured:true}],
    providerOptions:{gemini:{unbilled:true,workspaces:[root]}},allowedProviders:["openrouter","gemini"],
  },{now:()=>Date.now()-120000}));
  routing.bindWorkspace(root);
  const draft={product:"Show a todo list",design:"Use a plain server and page.",
    requirements:[{id:"R1",description:"List todos",acceptance:"An empty list is shown"}],
    tasks:[{id:"T1",description:"Create the server",requirements:["R1"],files:["server.js"],dependencies:[]}],
    testFile:"todo.test.mjs"};
  const oldGemini=process.env.GEMINI_API_KEY;
  process.env.GEMINI_API_KEY="temporary-test-key";
  t.after(()=>{if(oldGemini)process.env.GEMINI_API_KEY=oldGemini;else delete process.env.GEMINI_API_KEY;});
  let calls=0;
  t.mock.method(globalThis,"fetch",async()=>{
    calls++;
    if(calls===1)return Response.json({id:"fixture",model:"fixture",created:1,object:"chat.completion",
      choices:[{index:0,message:{role:"assistant",content:JSON.stringify(draft)},finish_reason:"stop"}],
      usage:{prompt_tokens:20,completion_tokens:50,total_tokens:70}});
    if(calls===4){
      const revised={...draft,requirements:[{id:"R1",description:"List todos on the page",acceptance:"The browser shows an empty list"}],
        tasks:[{...draft.tasks[0],description:"Create the server and page",files:["server.js","index.html"]}]};
      return Response.json({id:"fixture",model:"fixture",object:"chat.completion",created:1,
        choices:[{index:0,message:{role:"assistant",content:JSON.stringify(revised)},finish_reason:"stop"}]});
    }
    const status=calls===2?408:503;
    return Response.json({error:{code:status,message:status===408?"timeout":"overloaded"}},{status});
  });
  const plan=await previous.createSpecification("Build a small todo website",routing);
  await previous.runPlan(plan.id,async()=>false,root,{routing});
  const original=store.inspect("cli",plan.id);
  assert.equal(original.status,"failed");
  assert.deepEqual(original.data.actions,[]);
  assert.equal(canRetrySpecification(original),true);
  assert.equal(canRetrySpecification({...original,data:{...original.data,readOnly:true}}),false);
  assert.equal(calls,3);
  const other=path.join(root,"other");
  fs.mkdirSync(other);
  await app.open(other);
  await assert.rejects(app.dispatch({type:"retry",id:plan.id,model:""}),/not available/);
  const initial=await app.open(root);
  await app.dispatch({type:"routes",workspace:initial.routes.workspace,revision:initial.routes.revision,
    change:{kind:"add",provider:"gemini",model:"gemini-3.8-flash",key:"temporary-test-key",confirmed:true}});
  const browser=await chromium.launch({headless:true});
  t.after(()=>browser.close());
  const page=await browser.newPage({viewport:{width:1340,height:720}});
  page.setDefaultTimeout(6000);
  await page.exposeFunction("kyro",(req:unknown)=>app.dispatch(req));
  await page.goto(pathToFileURL(path.resolve("desktop/index.html")).href);
  await page.locator("#cta").waitFor();
  await page.locator("#history").click();
  await page.getByText("Build a small todo website",{exact:true}).click();
  await page.getByText("Execution report").waitFor();
  assert.match(await page.locator(".check").innerText(),/T1 failed.*gemini-3.8-flash.*overload/);
  assert.match(await page.locator("#content").innerText(),/Waiting on T1.*did not run/);
  assert.match(await page.locator("#content").innerText(),/Waiting on TESTS.*did not run/);
  assert.match(await page.locator(".route-event").first().innerText(),/openrouter\/free.*timeout.*HTTP 408/);
  if(process.env.KYRO_DESKTOP_SHOTS==="1"){
    fs.mkdirSync(".kyro",{recursive:true});
    await page.screenshot({path:".kyro/desktop-retry.png"});
  }
  await page.getByRole("button",{name:"Review retry"}).click();
  await page.getByRole("button",{name:"Approve plan"}).waitFor();
  assert.match(await page.locator("#content").innerText(),/Create the server/);
  assert.equal(calls,3);
  await page.getByRole("button",{name:"Include a runnable website"}).click();
  await page.getByText("REVISION 2").waitFor();
  assert.match(await page.locator("#content").innerText(),/index.html/);
  assert.equal(await page.getByRole("button",{name:"Include a runnable website"}).count(),0);
  assert.equal(calls,4);
  assert.equal(store.inspect("cli",plan.id).status,"failed");
  assert.equal(fs.existsSync(path.join(root,"server.js")),false);
});

test("Gemini edits an existing service with approval, signs a read follow-up and completes real checks",async t=>{
  const {app,root,store}=fixture(t);
  const initial=await app.open(root);
  const model="gemini-3.1-flash-lite",file="src/taskService.js",testFile="test/taskService.test.js";
  await app.dispatch({type:"routes",workspace:initial.routes.workspace,revision:initial.routes.revision,
    change:{kind:"add",provider:"gemini",model,key:"offline-gemini-fixture",confirmed:true}});
  fs.mkdirSync(path.join(root,"src"));
  const before="module.exports = { list: () => null };";
  const after="module.exports = { list: () => [] };";
  fs.writeFileSync(path.join(root,file),before);
  const draft={product:"A CLI todo application",design:"List stored tasks.",
    requirements:[{id:"R1",description:"List tasks",acceptance:"An empty array is returned initially"}],
    tasks:[{id:"T1",description:"Implement storage",requirements:["R1"],files:[file],dependencies:[]}],
    testFile};
  const checks='const test=require("node:test"),assert=require("node:assert/strict");'+
    'test("R1 list",()=>assert.deepEqual(require("../src/taskService.js").list(),[]));';
  const sent:string[]=[];
  const tool=(id:string,name:string,args:object)=>({content:null,tool_calls:[{id,type:"function",
    function:{name,arguments:JSON.stringify(args)},extra_content:{google:{thought_signature:"private-marker-"+id}}}]});
  const replies=[{content:JSON.stringify(draft)},tool("first","create_file",{path:file,content:after}),
    tool("read","read_file",{path:file}),tool("tests","create_file",{path:testFile,content:checks})];
  t.mock.method(globalThis,"fetch",async(_url:string,init:RequestInit)=>{
    sent.push(String(init.body));
    const message=replies[sent.length-1]!;
    return Response.json({id:"test",model,object:"chat.completion",created:1,
      choices:[{index:0,message:{role:"assistant",...message},finish_reason:sent.length===1?"stop":"tool_calls"}],
      usage:{prompt_tokens:5,completion_tokens:10,total_tokens:15}});
  });
  const state=await app.dispatch({type:"plan",goal:"Create a todo app",model});
  assert.ok(state && typeof state==="object" && "draft" in state && state.draft);
  assert.equal(state.draft.interfaceGap,"CLI");
  const id=state.draft.id;
  await app.dispatch({type:"run",id});
  for(const pattern of [/file_modify src\/taskService.js/,/file_create test\/taskService.test.js/,/node --test/]){
    const {approval}=await until(app,"approval");
    assert.match(approval!.preview,pattern);
    if(sent.length===2){
      assert.match(approval!.preview,/-module.exports.*null/);
      assert.match(approval!.preview,/\+module.exports.*\[\]/);
      assert.equal(fs.readFileSync(path.join(root,file),"utf8"),before);
    }
    await app.dispatch({type:"decide",id,nonce:approval!.nonce,accept:true});
  }
  const {outcome}=await until(app,"outcome");
  const record=store.inspect("cli",id);
  assert.equal(outcome?.status,"completed",store.summary("cli",id));
  assert.equal(sent.length,4);
  assert.ok(sent.every(body=>!JSON.parse(body).stream));
  assert.match(sent[1]!,/modify_file/);
  assert.match(sent[1]!,/list: \(\) => null/);
  assert.doesNotMatch(sent.join(""),/private-marker-first/);
  assert.match(sent[3]!,/private-marker-read/);
  assert.match(sent[3]!,/list: \(\) => \[\]/);
  assert.doesNotMatch(JSON.stringify(record),/private-marker|thought_signature/);
  assert.deepEqual(record.data.steps.map(s=>s.status),["completed","completed","completed"]);
  assert.deepEqual(record.data.actions.map(a=>a.type),["file_modify","code_analysis","file_create","tool_execute"]);
  assert.match(record.data.steps.at(-1)!.result!,/1 passing Node tests/);
  assert.equal(store.changes("cli",id).list().find(f=>f.file===file)?.status,"M");
});

test("a failed check can generate a reviewed fix on the original pin without changing the tests",async t=>{
  const model="gemini-3.1-flash-lite",testFile="total.test.cjs";
  const checks='const test=require("node:test"),a=require("node:assert/strict");test("R1 sum",()=>a.equal(require("./total.cjs")(1,2),3));';
  const writes=[["total.cjs","module.exports=(a,b)=>a-b;"],[testFile,checks],["total.cjs","module.exports=(a,b)=>a+b;"]];
  const {app,root,store}=fixture(t,async()=>{
    const [path,content]=writes.shift()!;
    return {text:"",calls:[{toolName:"create_file",toolCallId:"call-"+writes.length,input:{path,content}}]};
  });
  const initial=await app.open(root);
  await app.dispatch({type:"routes",workspace:initial.routes.workspace,revision:initial.routes.revision,
    change:{kind:"add",provider:"gemini",model,key:"offline-fix-fixture",confirmed:true}});
  const requests:string[]=[];
  t.mock.method(globalThis,"fetch",async(_url:string,init:RequestInit)=>{
    requests.push(String(init.body));
    const draft={product:"A total",design:"Calculate a sum",
      requirements:[{id:"R1",description:"Add",acceptance:requests.length===1?"1+2 is 3":"A weaker check"}],
      tasks:[{id:"T1",description:"Implement the sum",requirements:["R1"],files:["total.cjs"],dependencies:[]}],
      testFile:requests.length===1 ? testFile : "replacement.test.js"};
    return Response.json({id:"test",model,object:"chat.completion",created:1,choices:[{index:0,
      message:{role:"assistant",content:JSON.stringify(draft)},finish_reason:"stop"}]});
  });
  const run=async(id:string,patterns:RegExp[])=>{
    await app.dispatch({type:"run",id});
    for(const pattern of patterns){
      const {approval}=await until(app,"approval");
      assert.match(approval!.preview,pattern);
      await app.dispatch({type:"decide",id,nonce:approval!.nonce,accept:true});
    }
    await until(app,"outcome");
    return store.inspect("cli",id);
  };
  const state=await app.dispatch({type:"plan",goal:"Implement a sum",model});
  assert.ok(state && typeof state==="object" && "draft" in state && state.draft);
  const id=state.draft.id;
  const failed=await run(id,[/file_create total.cjs/,/file_create total.test.cjs/,/node --test/]);
  assert.equal(failed.status,"failed");
  const report=await app.dispatch({type:"result",id});
  assert.ok(report && typeof report==="object" && "fixable" in report && report.fixable && !report.retryable);
  const fix=await app.dispatch({type:"fix",id,model:""});
  assert.ok(fix && typeof fix==="object" && "draft" in fix && fix.draft);
  assert.equal(fix.draft.spec?.parent,id);
  assert.equal(fix.draft.spec?.testFile,testFile);
  assert.equal(fix.draft.spec?.requirements[0]!.acceptance,"1+2 is 3");
  assert.equal(fix.approval,undefined);
  assert.match(requests[1]!,/R1 sum/);
  const fixed=await run(fix.draft.id,[/file_modify total.cjs/,/node --test/]);
  assert.equal(fixed.status,"completed",store.summary("cli",fix.draft.id));
  assert.deepEqual(fixed.data.permittedModels,[{id:model,provider:"gemini"}]);
  assert.equal(fs.readFileSync(path.join(root,testFile),"utf8"),checks);
  assert.equal(store.inspect("cli",id).status,"failed");
  await assert.rejects(app.dispatch({type:"fix",id:fix.draft.id,model:""}),/No eligible/);
});


test("filesystem intent separates cleanup, code edits, explanations and mixed requests",async()=>{
  const {cleanupRequest}=await import("./workspace-intent.js");
  for(const [text,kind] of [
    ["hey delet the project structure","all"],
    ["hey deelte the project structur of this project","all"],
    ["Please delete my project files and folders","all"],
    ["Can you remove test.js","files"],
    ["delete all sub files","files"],
    ["please delete src/game.test.js","files"],
    ["delete empty subfolders","folders"],
    ["remove the folder including its files","tree"],
  ] as const){
    assert.deepEqual(cleanupRequest(text),{kind},text);
  }
  for(const text of ["How do I delete a folder?", "Don't delete project files","Explain how to remove the file",
    "Add a delete button to index.html","Delete the button in index.html","Remove a todo item from the list",
    "Implement a function to delete files","Show the project structure","Build a file manager","Create a folder called reports"])
    assert.equal(cleanupRequest(text),undefined,text);
  for(const text of ["delete all files and then create a website","create a website then delete the files"])
    assert.deepEqual(cleanupRequest(text),{kind:"files",build:"create a website"});
});
