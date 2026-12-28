import {test} from "node:test";
import assert from "node:assert/strict";
import {Worker} from "node:worker_threads";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {chromium} from "playwright";
import {fileURLToPath} from "node:url";

function fixture(t){
  const temp=fs.mkdtempSync(path.join(os.tmpdir(),"kyro-extension-"));
  const root=path.join(temp,"project"),other=path.join(temp,"other");
  fs.mkdirSync(root);fs.mkdirSync(other);
  fs.writeFileSync(path.join(root,"README.md"),"# Test project");
  fs.writeFileSync(path.join(root,".env"),"GEMINI_API_KEY=should-not-be-loaded");
  const worker=new Worker(new URL("fixture.mjs",import.meta.url),{workerData:{directory:path.join(temp,"data")},
    env:{...process.env,OPENROUTER_API_KEY:"",GEMINI_API_KEY:"",KYRO_MODEL_POOL:""}});
  const wait=new Map(),secrets=new Map();
  let seq=0;
  const call=request=>new Promise((resolve,reject)=>{
    const id=++seq;
    wait.set(id,{resolve,reject});
    worker.postMessage({id,request});
  });
  worker.on("message",packet=>{
    const {id,value,error,ticket,scope}=packet;
    if(ticket){
      if(value!==undefined)secrets.set(scope,value);
      worker.postMessage({ticket,value:secrets.get(scope)});
    }else if(id){
      const entry=wait.get(id);
      wait.delete(id);
      if(error)entry.reject(Error(error));else entry.resolve(value);
    }
  });
  t.after(async()=>{await worker.terminate();fs.rmSync(temp,{recursive:true,force:true});});
  async function configure(){
    const s=await call({type:"open",folder:root});
    assert.deepEqual(s.models,[]);
    return call({type:"routes",workspace:s.routes.workspace,revision:s.routes.revision,
      change:{kind:"add",model:"gemini-3.1-flash-lite",provider:"gemini",key:"offline-only-credential",confirmed:true}});
  }
  return {call,root,other,configure};
}

test("keys follow the VS Code profile but grants and chats stay in the right project",{timeout:20000},async t=>{
  const {call,root,other,configure}=fixture(t);
  const s=await configure();
  assert.equal(s.models.length,1);
  assert.doesNotMatch(JSON.stringify(s),/offline-only-credential/);
  const chat=await call({type:"chatState"});
  await call({type:"chat",workspace:chat.workspace,id:chat.id,change:{kind:"append",role:"user",text:"Project one"}});
  const second=await call({type:"open",folder:other});
  assert.equal(second.routes.items[0].keyCount,1);
  assert.equal(second.models.length,0);
  assert.deepEqual((await call({type:"chatState"})).lines,[]);
  await call({type:"open",folder:root});
  assert.equal((await call({type:"chatState"})).lines[0].text,"Project one");
});

test("sidebar asks locally, reviews real actions and displays test evidence",{timeout:50000},async t=>{
  const {root,call,configure}=fixture(t);
  await configure();
  fs.writeFileSync(path.join(root,"sum.cjs"),"module.exports=()=>0;");
  const browser=await chromium.launch({headless:true});
  t.after(()=>browser.close());
  const page=await browser.newPage({viewport:{width:330,height:780}});
  page.setDefaultTimeout(11000);
  const errors=[],restrictedCalls=[];
  let restricted=true;
  page.on("pageerror",error=>errors.push(error.message));
  await page.exposeFunction("dispatch",async({id,request})=>{
    if(restricted){
      restrictedCalls.push(request.type);
      return {id,value:request.type==="init"?{restricted:true}:true};
    }
    try{
      const value=request.type==="init"?{state:await call({type:"state"}),chat:await call({type:"chatState"}),folders:1}:await call(request);
      return {id,value};
    }catch(error){return {id,error:error.message};}
  });
  await page.setContent('<header id="head"></header><div id="notice"></div><main id="feed"></main><section id="actions"></section><footer id="composer"></footer>');
  await page.evaluate(()=>{window.acquireVsCodeApi=()=>({postMessage:async packet=>window.postMessage(await window.dispatch(packet),"*")});});
  const media=fileURLToPath(new URL("../media/",import.meta.url));
  await page.addStyleTag({path:path.join(media,"agent.css")});
  await page.addScriptTag({path:path.join(media,"agent.js")});
  const click=name=>page.getByRole("button",{name,exact:true}).click();
  await page.getByRole("heading",{name:"Restricted Mode"}).waitFor();
  assert.equal(await page.locator("textarea").count(),0);
  await click("Manage Workspace Trust");
  await page.waitForFunction(()=>pending.size===0);
  assert.deepEqual(restrictedCalls,["init","manageTrust"]);
  restricted=false;
  await page.evaluate(()=>window.postMessage({event:"reset"},"*"));
  await click("Explore project structure");
  await page.getByText(/Local workspace summary/).waitFor();
  assert.doesNotMatch(await page.locator("body").innerText(),/offline-only-credential|should-not-be-loaded/);
  await page.getByLabel("Mode",{exact:true}).selectOption("plan");
  await page.locator("textarea").fill("Implement a sum");
  await click("Send");
  await click("Approve plan");
  for(const text of ["file_modify sum.cjs","file_create sum.test.cjs","node --test"]){
    await page.locator("pre").filter({hasText:text}).waitFor();
    if(text==="file_modify sum.cjs")assert.equal(fs.readFileSync(path.join(root,"sum.cjs"),"utf8"),"module.exports=()=>0;");
    await click("Approve…");
  }
  await page.getByText("Task report",{exact:true}).waitFor();
  assert.match(await page.locator("main").innerText(),/1 passing Node tests/);
  assert.equal(fs.readFileSync(path.join(root,"sum.cjs"),"utf8"),"module.exports=(a,b)=>a+b;");
  assert.ok(await page.evaluate(()=>document.body.scrollWidth<=innerWidth));
  assert.deepEqual(errors,[]);
});
