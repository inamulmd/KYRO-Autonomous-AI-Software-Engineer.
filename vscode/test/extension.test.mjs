import {test} from "node:test";
import assert from "node:assert/strict";
import {Worker} from "node:worker_threads";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {chromium} from "playwright";
import {fileURLToPath} from "node:url";

function fixture(t,routeCase){
  const temp=fs.mkdtempSync(path.join(os.tmpdir(),"kyro-extension-"));
  const root=path.join(temp,"project"),other=path.join(temp,"other");
  fs.mkdirSync(root);fs.mkdirSync(other);
  fs.writeFileSync(path.join(root,"README.md"),"# Test project");
  fs.writeFileSync(path.join(root,".env"),"GEMINI_API_KEY=should-not-be-loaded");
  const worker=new Worker(new URL("fixture.mjs",import.meta.url),{workerData:{directory:path.join(temp,"data"),routeCase,todo:routeCase==="todo"},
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

async function openSidebar(t,call){
  const browser=await chromium.launch({headless:true});
  t.after(()=>browser.close());
  const page=await browser.newPage({viewport:{width:330,height:780}});
  page.setDefaultTimeout(11000);
  const errors=[],restrictedCalls=[];
  let restricted=true,launches=0;
  page.on("pageerror",error=>errors.push(error.message));
  await page.exposeFunction("dispatch",async({id,request})=>{
    if(restricted){
      restrictedCalls.push(request.type);
      return {id,value:request.type==="init"?{restricted:true}:true};
    }
    if(request.type==="launch"){launches++;return {id,value:true};}
    try{
      const value=request.type==="init"?{state:await call({type:"state"}),chat:await call({type:"chatState"}),folders:1}:await call(request);
      return {id,value};
    }catch(error){return {id,error:error.message};}
  });
  await page.setContent('<header id="head"></header><div id="notice"></div><main id="feed"></main><section id="actions"></section><footer id="composer"></footer>');
  await page.evaluate(()=>{window.acquireVsCodeApi=()=>({postMessage:async packet=>window.postMessage(await window.dispatch(packet),"*")});});
  const media=fileURLToPath(new URL("../media/",import.meta.url));
  await page.addStyleTag({path:path.join(media,"agent.css")});
  await page.addScriptTag({path:path.join(media,"workspace-intent.js")});
  await page.addScriptTag({path:path.join(media,"agent.js")});
  const click=name=>page.getByRole("button",{name,exact:true}).click();
  await page.getByRole("heading",{name:"Restricted Mode"}).waitFor();
  assert.equal(await page.locator("textarea").count(),0);
  await click("Manage Workspace Trust");
  await page.waitForFunction(()=>pending.size===0);
  assert.deepEqual(restrictedCalls,["init","manageTrust"]);
  restricted=false;
  await page.evaluate(()=>window.postMessage({event:"reset"},"*"));
  await page.getByLabel("Message KYRO").waitFor();
  return {page,errors,click,launches:()=>launches};
}

test("sidebar asks locally, reviews real actions and displays test evidence",{timeout:50000},async t=>{
  const {root,call,configure}=fixture(t);
  await configure();
  fs.writeFileSync(path.join(root,"sum.cjs"),"module.exports=()=>0;");
  const {page,errors,click,launches}=await openSidebar(t,call);
  const draft=page.getByLabel("Message KYRO");
  const shortcuts=page.getByRole("group",{name:"Project actions"});
  const assertShortcuts=async()=>{
    const guide=page.locator("#mode-guide");
    assert.ok(await guide.isVisible());
    assert.equal(await draft.getAttribute("aria-describedby"),"mode-guide");
    assert.match(await guide.innerText(),/Ask about project structure.*Plan to build or edit a project.*Local to delete files or folders/);
    assert.ok(await guide.evaluate(e=>e.getBoundingClientRect().bottom<=innerHeight && e.scrollWidth<=e.clientWidth));
    for(const name of ["Explore project structure","Plan a feature","Run a project script"]){
      const b=shortcuts.getByRole("button",{name,exact:true});
      assert.equal(await b.count(),1);
      assert.equal(await b.isEnabled(),true);
      assert.ok(await b.evaluate(b=>{
        const r=b.getBoundingClientRect();
        return r.width>0 && r.height>0 && r.top>=0 && r.bottom<=innerHeight && r.left>=0 && r.right<=innerWidth;
      }),name+" must remain visible");
    }
  };
  await draft.fill("Implement a sum");
  await assertShortcuts();
  await click("Explore project structure");
  await page.getByText(/Local workspace summary/).waitFor();
  assert.equal(await draft.inputValue(),"Implement a sum");
  await assertShortcuts();
  await page.setViewportSize({width:240,height:425});
  await page.locator("main").evaluate(feed=>{feed.scrollTop=0;});
  await assertShortcuts();
  await click("Run a project script");
  await page.waitForFunction(()=>pending.size===0);
  assert.equal(launches(),1);
  assert.equal(await draft.inputValue(),"Implement a sum");
  await page.setViewportSize({width:330,height:780});
  assert.doesNotMatch(await page.locator("body").innerText(),/offline-only-credential|should-not-be-loaded/);
  // A saved discussion must expose the same shortcuts after the sidebar reopens.
  await page.evaluate(()=>{window.dispatchEvent(new MessageEvent("message",{data:{event:"reset"}}));});
  await page.getByText(/Local workspace summary/).waitFor();
  await assertShortcuts();
  await draft.fill("Implement a sum");
  await click("Plan a feature");
  await assertShortcuts();
  assert.equal(await page.getByLabel("Mode",{exact:true}).inputValue(),"plan");
  assert.ok(await draft.evaluate(el=>el===document.activeElement));
  assert.equal(await draft.inputValue(),"Implement a sum");
  await click("Send");
  await page.getByRole("button",{name:"Approve plan"}).waitFor();
  assert.equal(await shortcuts.count(),0);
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
  await click("← Back");
  await assertShortcuts();
  assert.deepEqual(errors,[]);
});

async function removalHost(root,call){
  const {build}=await import("esbuild");
  const src=fileURLToPath(new URL("../src/",import.meta.url));
  const output=await build({
    stdin:{contents:fs.readFileSync(path.join(src,"extension.ts"),"utf8")+"\nexport {Agent,window,workspace}; export {tasks} from 'vscode';",
      loader:"ts",resolveDir:src},
    platform:"node",bundle:true,format:"esm",write:false,
    plugins:[{name:"test-vscode",setup(b){
      b.onResolve({filter:/^vscode$/},()=>({path:"host",namespace:"mock"}));
      b.onLoad({filter:/.*/,namespace:"mock"},()=>({contents:`
        export const window={},workspace={isTrusted:true,textDocuments:[]},commands={},env={};
        export class RelativePattern {}
        export const ProgressLocation={},tasks={},TaskRevealKind={},TaskPanelKind={},Uri={joinPath:(uri,name)=>({...uri,fsPath:uri.fsPath+"/"+name})},StatusBarAlignment={};
        export class Task {constructor(def,folder,name,source,execution){this.execution=execution;}}
        export class ShellExecution {constructor(command,opts){this.command=command;this.cwd=opts.cwd;}}
        export class ProcessExecution {}
        export class EventEmitter {}
      `}));
    }}],
  });
  const {Agent,window,workspace,tasks}=await import("data:text/javascript;base64,"+Buffer.from(output.outputFiles[0].contents).toString("base64"));
  const folder={uri:{fsPath:root,scheme:"file"},name:"project"};
  workspace.isTrusted=true;
  workspace.textDocuments=[];
  workspace.workspaceFolders=[folder];
  workspace.getWorkspaceFolder=()=>folder;
  workspace.findFiles=async()=>["cli.js","src/old.js","README.md",".env","../outside",".git/index"].map(file=>({scheme:"file",fsPath:path.join(root,file)}));
  const agent=new Agent({});
  agent.engine={call};
  agent.folder=folder;
  return {handle:req=>agent.handle(req),window,workspace,tasks};
}

test("standalone cleanup in Ask and Plan needs a native selection and confirmation, with zero model calls",{timeout:40000},async t=>{
  const {call,root}=fixture(t);
  await call({type:"open",folder:root});
  fs.mkdirSync(path.join(root,"src"));
  const files=["cli.js","src/old.js"];
  for(const file of files)fs.writeFileSync(path.join(root,file),"// "+file);
  const {handle,window,workspace}=await removalHost(root,call);
  await assert.rejects(handle({type:"removeFiles",files}),/Unsupported request/);
  let picks=0,confirms=0;
  window.showQuickPick=async(items,options)=>{
    assert.equal(options.canPickMany,true);
    assert.deepEqual(items.map(i=>i.label).sort(),["README.md",...files]);
    assert.ok(items.every(i=>!i.picked));
    return ++picks===1?undefined:items.filter(i=>files.includes(i.label));
  };
  window.showWarningMessage=async(title,opts,accept)=>{
    assert.ok(opts.modal && title.includes("Delete"));
    assert.equal(accept,"Delete reviewed files");
    for(const name of files)assert.ok(opts.detail.includes(name));
    return ++confirms===1?undefined:accept;
  };
  const requests=[];
  const {page,errors,click}=await openSidebar(t,req=>{requests.push(req.type);return handle(req);});
  const draft=page.getByLabel("Message KYRO");
  await draft.fill("Please remove cli.js");
  await click("Send");
  await click("Choose files to review");
  await page.waitForFunction(()=>pending.size===0);
  assert.equal(await draft.inputValue(),"Please remove cli.js");
  await draft.fill("delete this existing folder files");
  await click("Plan a feature");
  await click("Send");
  await click("Choose files to review");
  await page.getByText("Review file removal",{exact:true}).waitFor();
  for(const file of files)assert.ok((await page.locator("main").innerText()).includes("file_delete "+file));
  await click("Approve…");
  await page.waitForFunction(()=>pending.size===0);
  for(const file of files)assert.ok(fs.existsSync(path.join(root,file)));
  const {approval}=await call({type:"state"});
  const approve={type:"decide",id:approval.id,nonce:approval.nonce,accept:true};
  workspace.textDocuments=[{isDirty:true,uri:{scheme:"file"}}];
  await assert.rejects(handle(approve),/unsaved/);
  workspace.textDocuments=[];
  await assert.rejects(handle({...approve,nonce:"expired"}),/expired/);
  await click("Approve…");
  await page.getByText("Task report",{exact:true}).waitFor();
  assert.equal(confirms,2);
  window.showQuickPick=async items=>{
    assert.deepEqual(items.map(i=>i.label),["src"]);
    return items;
  };
  await click("Review empty folders");
  await page.getByText("Review empty folder removal",{exact:true}).waitFor();
  await click("Reject");
  await page.getByText(/Removal cancelled/).waitFor();
  for(const file of files)assert.ok(!fs.existsSync(path.join(root,file)));
  assert.ok(fs.statSync(path.join(root,"src")).isDirectory());
  assert.equal(fs.readFileSync(path.join(root,"README.md"),"utf8"),"# Test project");
  assert.ok(fs.existsSync(path.join(root,".env")));
  const report=await call({type:"result",id:approval.id});
  assert.equal(report.requests,0);
  assert.equal(report.status,"completed");
  assert.deepEqual(report.files.map(f=>f.status),["D","D"]);
  assert.match(await call({type:"diff",id:approval.id,file:"cli.js"}),/-\/\/ cli.js/);
  assert.ok(!requests.some(type=>["ask","plan","testKey","removeFiles"].includes(type)));
  assert.deepEqual(errors,[]);
});

test("a saved failed cleanup offers offline recovery without intercepting normal feature prompts",async t=>{
  const {call,configure}=fixture(t);
  await configure();
  const chat=await call({type:"chatState"});
  for(const [role,text] of [["user","delete this existing folder files"],["notice","The request timed out."]])
    await call({type:"chat",id:chat.id,workspace:chat.workspace,change:{kind:"append",role,text}});
  let pickCount=0;
  const {page,click,errors}=await openSidebar(t,req=>{
    if(req.type==="pickRemoval"){pickCount++;return false;}
    return call(req);
  });
  await click("Review files offline");
  await page.waitForFunction(()=>pending.size===0);
  assert.equal(pickCount,1);
  assert.deepEqual((await call({type:"state"})).events,[]);
  for(const request of ["Add a delete button","Remove a button from the page","Delete this folder and create a website"]){
    await page.getByLabel("Message KYRO").fill(request);
    await click("Send");
    await page.getByRole("button",{name:"Switch to Plan"}).waitFor();
  }
  await click("Switch to Plan");
  await click("Send");
  await page.getByRole("button",{name:"Approve plan"}).waitFor();
  assert.equal(pickCount,1);
  assert.deepEqual(errors,[]);
});

test("sub folder requests offer local empty folder review with no provider calls",{timeout:40000},async t=>{
  const {root,call,configure}=fixture(t);
  await configure();
  const dir=name=>path.join(root,name);
  for(const d of ["src","test","keep/nested",".hidden","node_modules","untracked","build"])
    fs.mkdirSync(dir(d),{recursive:true});
  fs.writeFileSync(dir("untracked/.keep"),"");
  const {handle,window}=await removalHost(root,call);
  await assert.rejects(handle({type:"emptyFolders"}),/Unsupported request/);
  await assert.rejects(handle({type:"removeEmptyFolders",folders:[]}),/Unsupported request/);
  const chat=await call({type:"chatState"});
  const goal="delete the sub folder in this folder";
  for(const [role,text] of [["user",goal],["notice","The request timed out."]])
    await call({type:"chat",id:chat.id,workspace:chat.workspace,change:{kind:"append",role,text}});
  let picks=0,confirmed=false;
  window.showQuickPick=async(items,options)=>{
    assert.deepEqual(items.map(i=>i.label),["keep/nested","src","test"]);
    assert.ok(options.canPickMany && items.every(i=>!i.picked));
    return ++picks===1?undefined:items.filter(i=>["src","test"].includes(i.label));
  };
  window.showWarningMessage=async(title,opts,accept)=>{
    assert.equal(title,"Delete the selected empty folders?");
    assert.equal(accept,"Delete reviewed empty folders");
    assert.ok(opts.modal && opts.detail.includes("src\ntest"));
    confirmed=true;
    return accept;
  };
  const requests=[];
  const {page,click,errors}=await openSidebar(t,req=>{requests.push(req.type);return handle(req);});
  await click("Review empty folders offline");
  await page.waitForFunction(()=>pending.size===0);
  assert.equal(picks,1);
  const input=page.getByLabel("Message KYRO");
  for(const text of ["delete empty subfolders","remove the sub-folders only","remove all empty subdirectories","delete src and test folders"]){
    await input.fill(text);
    await click("Send");
    await page.getByRole("button",{name:"Choose empty folders"}).waitFor();
  }
  await input.fill("delete the file in this folder only");
  await click("Send");
  await page.getByRole("button",{name:"Choose files to review"}).waitFor();
  await click("Plan a feature");
  await input.fill(goal);
  await click("Send");
  await click("Choose empty folders");
  await page.getByText("Review empty folder removal",{exact:true}).waitFor();
  const {approval}=await call({type:"state"});
  assert.deepEqual(approval.removals,["src","test"]);
  assert.match(approval.preview,/folder_delete src/);
  assert.ok(!confirmed && fs.existsSync(dir("src")) && fs.existsSync(dir("test")));
  await click("Approve…");
  await page.getByText("Task report",{exact:true}).waitFor();
  assert.ok(confirmed && !fs.existsSync(dir("src")) && !fs.existsSync(dir("test")));
  for(const d of ["keep/nested",".hidden","node_modules","untracked/.keep","build"])assert.ok(fs.existsSync(dir(d)));
  const report=await call({type:"result",id:approval.id});
  assert.equal(report.status,"completed");
  assert.equal(report.requests,0);
  assert.deepEqual(report.routing,[]);
  assert.ok(!requests.some(type=>["ask","plan","testKey","removeEmptyFolders"].includes(type)));
  assert.deepEqual(errors,[]);
});

test("empty folder review rejects links, root, stale folders, new contents and rejected approvals",async t=>{
  const {root,other,call}=fixture(t);
  await call({type:"open",folder:root});
  const folder=name=>path.join(root,name);
  fs.mkdirSync(folder("first"));
  fs.mkdirSync(folder("second"));
  fs.symlinkSync(other,folder("link"),process.platform==="win32"?"junction":"dir");
  const list=async()=> (await call({type:"emptyFolders"})).choices.sort((a,b)=>a.name.localeCompare(b.name));
  const start=folders=>call({type:"removeEmptyFolders",folders});
  const choices=await list();
  assert.deepEqual(choices.map(i=>i.name),["first","second"]);
  for(const name of [".","","..","../other",".git","node_modules/../.."])
    await assert.rejects(start([{...choices[0],name}]),/Invalid request/);
  const wait=async ready=>{
    for(let i=0;i<100;i++){
      const state=await call({type:"state"});
      if(ready(state))return state;
      await new Promise(resolve=>setTimeout(resolve,25));
    }
    assert.fail("Folder review did not settle");
  };
  for(const trial of ["reject","replace","write"]){
    await start(await list());
    const {approval}=await wait(s=>s.approval);
    if(trial==="replace"){
      fs.renameSync(folder("second"),folder("old"));
      fs.mkdirSync(folder("second"));
    }
    if(trial==="write")fs.writeFileSync(folder("second/.new"),"user content");
    await call({type:"decide",id:approval.id,nonce:approval.nonce,accept:trial!=="reject"});
    const state=await wait(s=>!s.active);
    assert.equal(state.outcome.status,trial==="reject"?"cancelled":"failed");
    assert.ok(fs.existsSync(folder("first")) && fs.existsSync(folder("second")));
  }
  assert.equal(fs.readFileSync(folder("second/.new"),"utf8"),"user content");
  assert.ok(fs.existsSync(other));
});

test("local removal rejects unsafe selections and rechecks every file before deleting any",async t=>{
  const {call,root,configure}=fixture(t);
  await configure();
  const remove=files=>call({type:"removeFiles",files});
  for(const bad of [[],[".env"],["../README.md"],["README.md","readme.md"],["secrets.json"],Array.from({length:21},(_,i)=>i+".js")])
    await assert.rejects(remove(bad),/Invalid request/);
  const file=path.join(root,"second.js");
  fs.writeFileSync(file,"original");
  const wait=async ready=>{
    for(let i=0;i<100;i++){
      const state=await call({type:"state"});
      if(ready(state))return state;
      await new Promise(resolve=>setTimeout(resolve,20));
    }
    assert.fail("Local review did not settle");
  };
  for(const accept of [false,true]){
    await remove(["README.md","second.js"]);
    const {approval}=await wait(s=>s.approval);
    if(accept)fs.writeFileSync(file,"user change");
    await call({type:"decide",id:approval.id,nonce:approval.nonce,accept});
    const state=await wait(s=>!s.active);
    assert.deepEqual(state.events,[]);
    assert.equal(state.outcome.status,accept?"failed":"cancelled");
    assert.match(state.outcome.error,accept?/changed on disk/:/Removal cancelled/);
    assert.equal(fs.readFileSync(path.join(root,"README.md"),"utf8"),"# Test project");
    assert.equal(fs.readFileSync(file,"utf8"),accept?"user change":"original");
  }
  fs.writeFileSync(file,"a\0b");
  await remove(["README.md","second.js"]);
  const rejected=await wait(s=>!s.active);
  assert.match(rejected.outcome.error,/binary/);
  assert.ok(fs.existsSync(path.join(root,"README.md")));
});

test("Ollama Cloud validates keys, isolates grants, falls back and runs a reviewed plan",{timeout:40000},async t=>{
  const {call,root,other}=fixture(t);
  const provider="ollama-cloud",native="gemma4:31b",id=provider+"/"+native;
  const state=()=>call({type:"state"});
  async function request(type,params){
    const {workspace,revision}=(await state()).routes;
    return call({type,workspace,revision,...params});
  }
  const update=change=>request("routes",{change});
  const check=params=>request("testKey",{provider,model:id,confirmed:true,...params});
  const s=await call({type:"open",folder:root});
  assert.equal(s.routes.providers.find(p=>p.id===provider)?.endpoint,"https://ollama.com/v1");
  const add={kind:"add",provider,model:"https://ollama.com/library/"+native+"-cloud",confirmed:true};
  await assert.rejects(update(add),/API key/);
  await assert.rejects(update({...add,model:"https://example.org/library/unknown",key:"offline-cloud-key"}),/official/);
  await update({...add,key:"offline-cloud-key"});
  const listed=await check({source:id});
  assert.equal(listed.ok,true,listed.message);
  assert.doesNotMatch(JSON.stringify(listed),/discard-balance|offline-cloud-key/);
  const denied=await check({key:"rejected-test-key"});
  assert.equal(denied.ok,false);
  assert.equal(denied.status,401);
  assert.doesNotMatch(JSON.stringify(denied),/rejected-test-key/);
  assert.equal((await check({model:"unlisted",source:id})).ok,false);
  await update({kind:"addKey",id,key:"offline-cloud-backup"});
  await update({kind:"add",provider:"ollama",model:native,confirmed:true});
  await assert.rejects(update({kind:"addKey",id:native,key:"invalid-local-key"}),/Local models do not use API keys/);
  const second=await call({type:"open",folder:other});
  assert.deepEqual(second.models.map(m=>m.id),[native]);
  await assert.rejects(check({source:id}),/Allow this provider/);
  const saved=await call({type:"open",folder:root});
  assert.deepEqual(saved.models.map(m=>m.id),[id,native]);
  assert.equal(saved.routes.items[0].keyCount,2);
  assert.doesNotMatch(JSON.stringify(saved),/offline-cloud/);
  const reply=await call({type:"ask",goal:"What does this project do?",model:id});
  assert.equal(reply.answer,"Cloud answered.",JSON.stringify(reply.events));
  assert.ok(reply.events.some(e=>e.keySlot===2));
  fs.writeFileSync(path.join(root,"sum.cjs"),"module.exports=()=>0;");
  const plan=await call({type:"plan",goal:"Implement a sum",model:id});
  assert.equal(plan.draft.spec.product,"A sum function");
  let current=await call({type:"run",id:plan.draft.id});
  const reviewed=[];
  for(let i=0;i<500 && !current.outcome;i++){
    if(current.approval){
      const {id,nonce,preview}=current.approval;
      reviewed.push(preview);
      await call({type:"decide",id,nonce,accept:true});
    }
    await new Promise(resolve=>setTimeout(resolve,30));
    current=await state();
  }
  assert.equal(current.outcome?.status,"completed",JSON.stringify(current.outcome));
  assert.equal(reviewed.length,3);
  assert.match(reviewed[2],/node --test/);
  assert.equal(fs.readFileSync(path.join(root,"sum.cjs"),"utf8"),"module.exports=(a,b)=>a+b;");
});

test("an invalid Ollama Cloud plan cannot reach approval",async t=>{
  const {call,root}=fixture(t);
  const {routes:{workspace,revision}}=await call({type:"open",folder:root});
  const s=await call({type:"routes",workspace,revision,change:{kind:"add",model:"gemma4:31b",
    provider:"ollama-cloud",confirmed:true,key:"offline-cloud-key"}});
  const model=s.models[0].id;
  await assert.rejects(call({type:"plan",goal:"invalid schema fixture",model}),/invalid-output/);
  const current=await call({type:"state"});
  assert.ok(!current.approval && !current.draft && !current.active);
  assert.ok(!fs.existsSync(path.join(root,"sum.cjs")));
});

test("Ask catches change requests and HTTP 402 keeps the draft, model and reason visible",{timeout:40000},async t=>{
  const {call,configure,root}=fixture(t);
  await configure();
  const goal="create a tic and cross game";
  const {page,click,errors}=await openSidebar(t,call);
  const draft=page.getByLabel("Message KYRO");
  await draft.fill(goal);
  await click("Send");
  await page.getByText(/Ask is read-only/).waitFor();
  assert.deepEqual((await call({type:"chatState"})).lines,[]);
  await click("Ask anyway");
  await page.locator(".chat.notice").filter({hasText:/HTTP 402/}).waitFor();
  assert.match(await page.locator("main").innerText(),/Google Gemini.*gemini-3.1-flash-lite/);
  assert.doesNotMatch(await page.locator("main").innerText(),/Local workspace summary|private billing details/);
  assert.equal(await draft.inputValue(),goal);
  await click("Send");
  await click("Switch to Plan");
  assert.equal(await page.getByLabel("Mode",{exact:true}).inputValue(),"plan");
  assert.equal(await draft.inputValue(),goal);
  assert.equal((await call({type:"state"})).events.filter(e=>e.event==="failure").length,1);
  await click("Send");
  await page.locator(".chat.notice").filter({hasText:/HTTP 402/}).nth(1).waitFor();
  assert.equal(await draft.inputValue(),goal);
  assert.ok(!(await call({type:"state"})).draft);
  // Reopen an existing conversation saved by the previous extension version.
  const chat=await call({type:"chatState"});
  for(const [role,text] of [["user",goal],["notice","budget"],["assistant","Local workspace summary\n\nProject structure"]]){
    await call({type:"chat",id:chat.id,workspace:chat.workspace,change:{kind:"append",role,text}});
  }
  await page.evaluate(()=>window.postMessage({event:"reset"},"*"));
  await click("Use request in Plan");
  assert.equal(await draft.inputValue(),goal);
  assert.equal(await page.getByLabel("Mode",{exact:true}).inputValue(),"plan");
  assert.doesNotMatch(await page.locator("main").innerText(),/Local workspace summary/);
  assert.deepEqual(fs.readdirSync(root).sort(),[".env","README.md"]);
  assert.deepEqual(errors,[]);
});

async function freeRouter(t,withAlternate=false){
  const {call,root,configure}=fixture(t);
  const s=withAlternate?await configure():await call({type:"open",folder:root});
  const {workspace,revision}=s.routes;
  await call({type:"routes",workspace,revision,change:{kind:"add",model:"openrouter/free",provider:"openrouter",
    confirmed:true,key:"offline-router-key"}});
  return {call,root};
}

test("a pinned free router retries an explicit schema rejection once and still validates the plan",async t=>{
  const {call,root}=await freeRouter(t);
  const plan=await call({type:"plan",goal:"Implement a sum",model:"openrouter/free"});
  assert.equal(plan.draft.spec.product,"A sum function");
  assert.deepEqual(plan.events.map(e=>[e.event,e.model]),[
    ["selected","openrouter/free"],["failure","openrouter/free"],["retry","openrouter/free"]]);
  assert.equal(plan.events[1].httpStatus,400);
  assert.equal(plan.events[2].reason,"local-schema-validation");
  assert.deepEqual(fs.readdirSync(root).sort(),[".env","README.md"]);
});

test("OpenRouter policy errors stop immediately and invalid retry results cannot reach approval",async t=>{
  const {call}=await freeRouter(t);
  const plan=goal=>call({type:"plan",goal,model:"openrouter/free"});
  await assert.rejects(plan("Create a blocked plan"),/denied/);
  assert.deepEqual((await call({type:"state"})).events.map(e=>e.event),["selected","failure"]);
  await assert.rejects(plan("Test unusable fallback"),/invalid-output/);
  const current=await call({type:"state"});
  assert.equal(current.events.filter(e=>e.event==="retry").length,1);
  assert.ok(!current.approval && !current.draft && !current.active);
  assert.equal(current.routes.items[0].retry,0);
  assert.ok((await plan("Implement a sum")).draft);
});

test("Plan shows the actual model and HTTP status, keeps the draft and avoids duplicate prompts",{timeout:40000},async t=>{
  const {call}=await freeRouter(t,true);
  const {page,click,errors}=await openSidebar(t,call);
  const goal="Create a playable Tic-Tac-Toe game";
  const draft=page.getByLabel("Message KYRO");
  const models=page.getByLabel("Model",{exact:true});
  await models.selectOption("openrouter/free");
  await page.waitForFunction(()=>chat.model==="openrouter/free");
  await click("Plan a feature");
  await draft.fill(goal);
  for(let i=0;i<2;i++){
    await click("Send");
    await page.locator(".chat.notice").filter({hasText:/OpenRouter.*openrouter\/free.*HTTP 400/}).nth(i).waitFor();
    assert.equal(await draft.inputValue(),goal);
    assert.equal(await models.inputValue(),"openrouter/free");
    const current=await call({type:"state"});
    assert.deepEqual(current.events.map(e=>e.event),["selected","failure"]);
  }
  assert.equal(await page.locator(".chat.user").count(),1);
  assert.doesNotMatch(await page.locator("main").innerText(),/private provider details|offline-router-key/);
  assert.match(await page.locator("main").innerText(),/Test selected key/);
  await click("Use Auto");
  await page.waitForFunction(()=>chat.model==="");
  assert.equal(await draft.inputValue(),goal);
  assert.equal(await page.getByLabel("Mode",{exact:true}).inputValue(),"plan");
  assert.equal((await call({type:"chatState"})).model,"");
  assert.deepEqual(errors,[]);
});


async function autoCloud(t,local=false){
  const {call,root}=await freeRouter(t);
  async function update(change){
    const {workspace,revision}=(await call({type:"state"})).routes;
    return call({type:"routes",workspace,revision,change});
  }
  if(local)await update({kind:"add",provider:"ollama",model:"tiny:1b",confirmed:true});
  await update({kind:"add",provider:"ollama-cloud",model:"gemma4:31b",key:"offline-cloud-key",confirmed:true});
  return {call,root,update};
}

test("Auto shows a rejected request, local connection failure and Cloud switch in the plan and report",{timeout:50000},async t=>{
  const {call,root}=await autoCloud(t,true);
  const {page,click,errors}=await openSidebar(t,call);
  await click("Plan a feature");
  await page.getByLabel("Message KYRO").fill("Create a playable Tic-Tac-Toe game");
  await click("Send");
  await page.getByRole("button",{name:"Approve plan"}).waitFor();
  const timeline=page.locator("details.routing[open]");
  const check=async()=>{
    const text=await timeline.innerText();
    assert.match(text,/Failed .*OpenRouter.*HTTP 400/);
    assert.match(text,/unsupported request parameter/);
    assert.doesNotMatch(text,/private provider details/);
    assert.match(text,/Failed .*Ollama \(local\).*tiny:1b\s+network.*No HTTP status/);
    assert.match(text,/Switched to .*Ollama Cloud.*gemma4:31b/);
    assert.doesNotMatch(text,/private provider|offline-.*key/);
  };
  await check();
  assert.deepEqual(fs.readdirSync(root).sort(),[".env","README.md"]);
  await click("Approve plan");
  for(const text of ["file_create tic-tac-toe/index.html","file_create tic-tac-toe/game.test.mjs","node --test"]){
    await page.locator("pre").filter({hasText:text}).waitFor();
    if(text.endsWith(".html"))assert.ok(!fs.existsSync(path.join(root,"tic-tac-toe")));
    await click("Approve…");
  }
  await page.getByText("Task report",{exact:true}).waitFor();
  await check();
  assert.match(await page.locator("main").innerText(),/1 passing Node tests/);
  assert.deepEqual(errors,[]);
});

test("Auto continues with no HTTP status and respects a revoked project grant",async t=>{
  const {call,update}=await autoCloud(t);
  await update({kind:"revoke",provider:"ollama-cloud"});
  const request={type:"plan",model:"",goal:"Missing provider status"};
  await assert.rejects(call(request),/configuration/);
  assert.deepEqual((await call({type:"state"})).events.map(e=>e.event),["selected","failure"]);
  await update({kind:"allow",provider:"ollama-cloud"});
  const plan=await call(request);
  assert.equal(plan.draft.spec.product,"A sum function");
  assert.equal(plan.events[1].reason,"configuration");
  assert.equal(plan.events[1].httpStatus,undefined);
  assert.equal(plan.events[2].provider,"ollama-cloud");
});

test("Auto displays all failed providers, including an error inside HTTP 200, without leaking response bodies",{timeout:40000},async t=>{
  const {call}=await autoCloud(t);
  const {page,click,errors}=await openSidebar(t,call);
  await click("Plan a feature");
  const draft=page.getByLabel("Message KYRO");
  await draft.fill("All providers fail");
  await click("Send");
  await page.getByRole("button",{name:"Manage models"}).waitFor();
  const text=await page.locator("details.routing[open]").innerText();
  assert.match(text,/OpenRouter.*HTTP 200.*Provider error 400/);
  assert.match(text,/Failed .*Ollama Cloud.*HTTP 503/);
  assert.doesNotMatch(await page.locator("main").innerText(),/private .*details|offline-.*key/);
  assert.equal(await draft.inputValue(),"All providers fail");
  assert.equal((await call({type:"state"})).draft,undefined);
  assert.deepEqual(errors,[]);
});

const firstCloud="ollama-cloud/glm-5.3-flash",nextCloud="ollama-cloud/gemma4:31b";
const addFirstCloud={kind:"add",provider:"ollama-cloud",model:"glm-5.3-flash",key:"first-cloud-key",confirmed:true};

test("Auto checks the fourth model after OpenRouter 400, local failure and Cloud 402",{timeout:40000},async t=>{
  const {call,update}=await autoCloud(t,true);
  await update(addFirstCloud);
  await update({kind:"position",id:firstCloud,position:3});
  const {page,click,errors}=await openSidebar(t,call);
  await click("Plan a feature");
  await page.getByLabel("Message KYRO").fill("Ordered fallback");
  await click("Send");
  await page.getByRole("button",{name:"Approve plan"}).waitFor();
  const current=await call({type:"state"});
  assert.equal(current.draft.spec.product,"A sum function");
  assert.deepEqual(current.events.map(e=>[e.event,e.position,e.model,e.httpStatus]),[
    ["selected",1,"openrouter/free",undefined],["failure",1,"openrouter/free",400],
    ["switch",2,"tiny:1b",undefined],["failure",2,"tiny:1b",undefined],
    ["switch",3,firstCloud,undefined],["failure",3,firstCloud,402],["switch",4,nextCloud,undefined],
  ]);
  const text=await page.locator("main").innerText();
  assert.match(text,/Failed .*#3.*Ollama Cloud.*glm-5.3-flash.*HTTP 402/);
  assert.match(text,/Plan from #4.*Ollama Cloud.*gemma4:31b/);
  assert.doesNotMatch(text,/first-cloud-key|offline-cloud-key|private provider/);
  assert.deepEqual(errors,[]);
});

test("model numbers interleave providers, persist across folders and keep the original credentials",async t=>{
  const {call,root,update}=await autoCloud(t);
  const getIds=s=>s.routes.items.map(m=>m.id);
  await update(addFirstCloud);
  const pos=(id,position)=>update({kind:"position",id,position});
  const expected=[firstCloud,"openrouter/free",nextCloud];
  assert.deepEqual(getIds(await pos(firstCloud,1)),expected);
  for(const value of [0,4,1.5])await assert.rejects(pos(firstCloud,value));
  const other=path.join(path.dirname(root),"other");
  const second=await call({type:"open",folder:other});
  assert.deepEqual(getIds(second),expected);
  assert.deepEqual(second.models,[]);
  assert.deepEqual(getIds(await call({type:"open",folder:root})),expected);
  const result=await call({type:"plan",goal:"Ordered fallback",model:""});
  assert.deepEqual(result.events.filter(e=>e.event!=="failure").map(e=>e.model),expected);
  assert.equal(result.events[1].httpStatus,402);
  assert.equal(result.events[3].httpStatus,400);
  assert.equal(result.draft.spec.product,"A sum function");
  await call({type:"cancel",id:result.draft.id});
  assert.deepEqual(getIds(await pos(firstCloud,3)),["openrouter/free",nextCloud,firstCloud]);
});

test("a 402 never retries a rejected key or overrides an explicit shared restriction or a pin",async t=>{
  const {call,update}=await autoCloud(t);
  await update(addFirstCloud);
  await update({kind:"position",id:firstCloud,position:1});
  await update({kind:"toggle",id:"openrouter/free"});
  const reject=async(goal,model="")=>{
    await assert.rejects(call({type:"plan",goal,model}),/budget/);
    const current=await call({type:"state"});
    assert.deepEqual(current.events.map(e=>[e.event,e.model]),[["selected",firstCloud],["failure",firstCloud]]);
    assert.ok(!current.draft);
  };
  await reject("Ordered fallback",firstCloud);
  await reject("Shared limit");
  await update({kind:"replace",id:nextCloud,key:"first-cloud-key"});
  await reject("Ordered fallback");
  await update({kind:"addKey",id:nextCloud,key:"offline-cloud-key"});
  const backup=await call({type:"plan",goal:"Ordered fallback",model:""});
  assert.equal(backup.events.at(-1).model,nextCloud);
  assert.equal(backup.events.at(-1).keySlot,2);
  assert.ok(backup.draft);
});

test("the Models picker validates a position and checks the newly entered backup key",async t=>{
  // Run the actual QuickPick callbacks against the worker with an offline VS Code UI.
  const {build}=await import("esbuild");
  const output=await build({
    stdin:{contents:'export {configure} from "./providers.ts"; export {window} from "vscode";',
      resolveDir:fileURLToPath(new URL("../src/",import.meta.url))},
    bundle:true,format:"esm",write:false,
    plugins:[{name:"test-window",setup(b){
      b.onResolve({filter:/^vscode$/},()=>({path:"window",namespace:"mock"}));
      b.onLoad({filter:/.*/,namespace:"mock"},()=>({contents:"export const window={},ProgressLocation={Notification:1};"}));
    }}],
  });
  const {configure,window}=await import("data:text/javascript;base64,"+Buffer.from(output.outputFiles[0].contents).toString("base64"));
  const {call}=await freeRouter(t);
  const notices=[],menus=[];
  const picks=["add","Ollama Cloud",nextCloud,"position",nextCloud,"addKey"];
  const inputs=["gemma4:31b","offline-cloud-key","1","rejected-test-key"];
  window.showQuickPick=async options=>{
    if(options[0].action==="add")menus.push(options.slice(1).map(i=>i.label));
    const pick=picks.shift();
    const item=options.find(i=>i.action===pick || i.label===pick);
    assert.ok(item,"Missing option "+pick);
    return item;
  };
  window.showInputBox=async options=>{
    const input=inputs.shift();
    if(input==="1"){
      assert.equal(options.value,"2");
      for(const invalid of ["","0","-1","1.5","3"])assert.ok(options.validateInput(invalid));
    }
    assert.equal(options.validateInput?.(input),undefined);
    return input;
  };
  window.withProgress=async(_options,run)=>run();
  window.showWarningMessage=async(message,options,yes)=>{
    if(options?.modal)return yes;
    notices.push(message);
  };
  window.showInformationMessage=message=>notices.push(message);
  await configure({call});
  assert.match(notices[0],/Key saved.*Key accepted.*Model listed/);
  await configure({call});
  assert.deepEqual(menus.at(-2),["#1  openrouter/free","#2  "+nextCloud]);
  assert.deepEqual(menus.at(-1),["#1  "+nextCloud,"#2  openrouter/free"]);
  assert.match(notices.at(-1),/Key saved.*HTTP 401.*API key rejected/);
  assert.doesNotMatch(JSON.stringify({notices,menus}),/offline-cloud-key|rejected-test-key/);
  const first=(await call({type:"state"})).routes.items[0];
  assert.equal(first.keyCount,2);
  assert.equal(first.selected,0);
  assert.equal(picks.length+inputs.length,0);
});

test("Auto starts the approved build on #1 without any backup requests",async t=>{
  const {call,update,root}=await autoCloud(t,true);
  await update({kind:"position",id:nextCloud,position:1});
  const plan=await call({type:"plan",model:"",goal:"Implement a sum"});
  assert.deepEqual(plan.events.map(e=>[e.event,e.position]),[["selected",1]]);
  assert.ok(!fs.existsSync(path.join(root,"sum.cjs")));
  let state=await call({type:"run",id:plan.draft.id});
  for(let i=0;i<400 && !state.outcome;i++){
    if(state.approval){
      const {id,nonce}=state.approval;
      await call({type:"decide",id,nonce,accept:true});
    }
    await new Promise(resolve=>setTimeout(resolve,30));
    state=await call({type:"state"});
  }
  assert.equal(state.outcome?.status,"completed");
  const report=await call({type:"result",id:plan.draft.id});
  assert.equal(report.requests,3); // plan, implementation and tests
  assert.deepEqual(report.routing.map(e=>[e.event,e.position]),[["selected",1]]);
  assert.ok(fs.existsSync(path.join(root,"sum.cjs")));
});

test("review nested contents locally and preserve unrelated files",{timeout:40000},async t=>{
  const {call,root,configure}=fixture(t);
  await configure();
  const subtree=path.join(root,"src");
  fs.mkdirSync(path.join(subtree,"nested"),{recursive:true});
  fs.writeFileSync(path.join(subtree,"nested","file.js"),"hello");
  const {handle,window}=await removalHost(root,call);
  window.showQuickPick=async items=>items.filter(i=>i.label==="src");
  window.showWarningMessage=async(title,opts,accept)=>{
    assert.equal(accept,"Delete reviewed folders and files");
    assert.match(opts.detail,/src\/nested\/file.js/);
    return accept;
  };
  const {page,click,errors}=await openSidebar(t,handle);
  await page.getByLabel("Message KYRO").fill("elete the sub folder with the file in the exitinsing new_project given");
  await click("Send");
  await click("Choose folders and contents");
  await page.getByText("Review folders and contents",{exact:true}).waitFor();
  const {approval}=await call({type:"state"});
  assert.deepEqual(approval.removals,["src/nested/file.js","src/nested","src"]);
  assert.ok(fs.existsSync(subtree));
  await click("Approve…");
  await page.getByText("Task report",{exact:true}).waitFor();
  assert.equal(fs.existsSync(subtree),false);
  assert.ok(fs.existsSync(path.join(root,"README.md")));
  assert.equal((await call({type:"result",id:approval.id})).requests,0);
  assert.deepEqual(errors,[]);
});

test("tree cleanup refuses protected entries and changes before approval",async t=>{
  const {call,root}=fixture(t);
  await call({type:"open",folder:root});
  const dir=path.join(root,"src");
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir,"a.js"),"original");
  const {choices}=await call({type:"emptyFolders",includeContents:true});
  const req={type:"removeEmptyFolders",folders:choices,includeContents:true};
  const wait=async ready=>{
    for(let i=0;i<200;i++){
      const state=await call({type:"state"});
      if(ready(state))return state;
      await new Promise(resolve=>setTimeout(resolve,20));
    }
    assert.fail("Review timeout");
  };
  await call(req);
  const {approval}=await wait(s=>s.approval);
  fs.writeFileSync(path.join(dir,"b.js"),"new");
  await call({type:"decide",accept:true,id:approval.id,nonce:approval.nonce});
  assert.match((await wait(s=>!s.active)).outcome.error,/changed/);
  fs.writeFileSync(path.join(dir,".env"),"private");
  await call(req);
  assert.match((await wait(s=>!s.active)).outcome.error,/protected/);
  assert.equal(fs.readFileSync(path.join(dir,"a.js"),"utf8"),"original");
});

test("create nested folders and launch a reviewed terminal command without a model",{timeout:40000},async t=>{
  const {call,root}=fixture(t);
  await call({type:"open",folder:root});
  const {handle,window,tasks}=await removalHost(root,call);
  const launched=[];
  tasks.executeTask=async task=>launched.push(task.execution);
  window.showInputBox=async opts=>opts.value;
  window.showWarningMessage=async(title,opts,accept)=>accept;
  const {page,click,errors}=await openSidebar(t,handle);
  await page.getByLabel("Message KYRO").fill("create a folder named abc/child");
  await click("Send");
  await click("Review new folder");
  await page.locator("pre").filter({hasText:"folder_create abc/child"}).waitFor();
  assert.ok(!fs.existsSync(path.join(root,"abc")));
  await click("Approve…");
  await page.getByText("Task report",{exact:true}).waitFor();
  assert.ok(fs.statSync(path.join(root,"abc/child")).isDirectory());
  await click("← Back");
  window.showWarningMessage=async()=>undefined;
  await handle({type:"localAction",kind:"shell",value:"node --version"});
  assert.equal(launched.length,0);
  window.showWarningMessage=async(title,opts,accept)=>accept;
  await page.getByLabel("Message KYRO").fill("run node --version");
  await click("Send");
  await click("Review shell command");
  await page.getByText(/Command launched/).waitFor();
  assert.equal(launched[0].command,"node --version");
  assert.equal(launched[0].cwd,root);
  assert.deepEqual(errors,[]);
});

test("task permission needs native consent and covers the scoped build and tests",{timeout:40000},async t=>{
  const {call,configure,root}=fixture(t);
  await configure();
  const {handle,window}=await removalHost(root,call);
  const {page,click,errors}=await openSidebar(t,handle);
  await click("Plan a feature");
  await page.getByLabel("Message KYRO").fill("Implement a sum");
  await click("Send");
  const permissions=page.getByLabel("Task permissions");
  await permissions.waitFor();
  assert.equal(await permissions.inputValue(),"review");
  await permissions.selectOption("task");
  let confirmations=0;
  window.showWarningMessage=async(title,opts,accept)=>{
    assert.equal(accept,"Allow this task");
    assert.match(opts.detail,/sum.cjs/);
    assert.match(opts.detail,/node --test/);
    return ++confirmations===1?undefined:accept;
  };
  await click("Approve plan");
  await page.waitForFunction(()=>pending.size===0);
  assert.ok((await call({type:"state"})).draft);
  assert.ok(!fs.existsSync(path.join(root,"sum.cjs")));
  await permissions.selectOption("task");
  await click("Approve plan");
  await page.getByText("Task report",{exact:true}).waitFor();
  assert.match(await page.locator("main").innerText(),/1 passing Node tests/);
  assert.equal(confirmations,2);
  assert.deepEqual(errors,[]);
});

test("a saved missing dependency offers independent checks while preserving the failed test and implementation",{timeout:50000},async t=>{
  const {root,call,configure}=fixture(t);
  await configure();
  const module=path.join(root,"node_modules","kyro-dom-fixture");
  fs.mkdirSync(module,{recursive:true});
  fs.writeFileSync(path.join(module,"index.js"),"module.exports={}");
  const {page,click,errors}=await openSidebar(t,call);
  await click("Plan a feature");
  await page.getByLabel("Message KYRO").fill("Legacy test setup");
  await click("Send");
  await click("Approve plan");
  for(const label of ["file_create sum.cjs","file_create sum.test.cjs","node --test"]){
    await page.locator("pre").filter({hasText:label}).waitFor();
    if(label==="node --test")fs.renameSync(module,path.join(root,"disabled-fixture"));
    await click("Approve…");
  }
  await page.getByText("Current test setup",{exact:true}).waitFor();
  assert.match(await page.locator("main").innerText(),/Missing test dependency kyro-dom-fixture/);
  const failed=(await call({type:"state"})).outcome.id;
  const before=fs.readFileSync(path.join(root,"sum.test.cjs"),"utf8");
  await click("Review new tests");
  await page.getByText(/Verify and reuse/).waitFor();
  const {draft}=await call({type:"state"});
  assert.deepEqual(draft.spec.reuse.map(f=>f.path),["sum.cjs"]);
  assert.match(draft.spec.testFile,/^sum\.kyro-[a-f0-9]{8}\.test\.cjs$/);
  await click("Approve plan");
  for(const label of ["file_create "+draft.spec.testFile,"node --test"]){
    await page.locator("pre").filter({hasText:label}).waitFor();
    await click("Approve…");
  }
  await page.getByText("Task report",{exact:true}).waitFor();
  assert.match(await page.locator("main").innerText(),/1 passing Node tests/);
  assert.equal((await call({type:"result",id:failed})).status,"failed");
  assert.equal(fs.readFileSync(path.join(root,"sum.test.cjs"),"utf8"),before);
  assert.equal(fs.readFileSync(path.join(root,"sum.cjs"),"utf8"),"module.exports=(a,b)=>a+b;");
  assert.deepEqual(errors,[]);
});

async function apiRoutes(t,first){
  const {call,root}=fixture(t);
  await call({type:"open",folder:root});
  for(const provider of [first,first==="openai"?"xai":"openai"]){
    const id=provider==="openai"?"gpt-fixture":"grok-fixture";
    const {workspace,revision}=(await call({type:"state"})).routes;
    const model=(provider==="openai"?"https://platform.openai.com/docs/models/":"https://docs.x.ai/developers/models/")+id;
    const change={kind:"add",provider,model,key:"offline-"+provider+"-key",confirmed:true};
    const saved=await call({type:"routes",workspace,revision,change});
    const check=await call({type:"testKey",workspace,revision:saved.routes.revision,provider,model:id,source:id,confirmed:true});
    assert.equal(check.ok,true,check.message);
    assert.doesNotMatch(JSON.stringify({saved,check}),/offline-.*-key/);
  }
  return {call,root};
}

for(const provider of ["openai","xai"])test(provider+" answers, plans and runs approved tools without contacting the backup",async t=>{
  const {call}=await apiRoutes(t,provider);
  const reply=await call({type:"ask",model:"",goal:"Who is answering this project question?"});
  assert.equal(reply.answer,provider+" answered.");
  const plan=await call({type:"plan",model:"",goal:"Implement a sum"});
  assert.deepEqual(plan.events.map(e=>e.provider),[provider]);
  let state=await call({type:"run",id:plan.draft.id});
  for(let i=0;i<400 && !state.outcome;i++){
    if(state.approval){
      const {id,nonce}=state.approval;
      await call({type:"decide",id,nonce,accept:true});
    }
    await new Promise(resolve=>setTimeout(resolve,30));
    state=await call({type:"state"});
  }
  assert.equal(state.outcome?.status,"completed");
  const report=await call({type:"result",id:plan.draft.id});
  assert.equal(report.requests,3);
  assert.deepEqual(report.routing.map(e=>e.provider),[provider]);
});

for(const [goal,events] of [
  ["Translate aliases",["selected"]],
  ["Repair a plan",["selected","failure","retry"]],
  ["Reject unsafe plan",["selected","failure","retry","failure","switch"]],
])test(goal+" with strict validation and bounded fallback",async t=>{
  const {call,root}=await apiRoutes(t,"openai");
  const plan=await call({type:"plan",model:"",goal});
  assert.deepEqual(plan.events.map(e=>e.event),events);
  assert.equal(plan.events.at(-1).provider,events.includes("switch")?"xai":"openai");
  assert.equal(plan.draft.spec.testFile,"sum.test.cjs");
  assert.ok(!fs.existsSync(path.join(root,"sum.cjs")));
});

test("project-wide cleanup with spelling mistakes and failed reports uses only reviewed local choices",async t=>{
  const {call,root,configure}=fixture(t);
  await configure();
  const goal="delete every thing under thi sproject";
  for(const text of [goal,"remove all identified application source and test files.","Delete all source code files including game logic and board management."]){
    const state=await call({type:"plan",goal:text,model:""});
    assert.equal(state.cleanup,true);
    assert.deepEqual(state.events,[]);
    assert.ok(!state.draft);
  }
  const requests=[];
  const {page,click,errors}=await openSidebar(t,req=>{
    requests.push(req);
    if(req.type==="pickRemoval")return false;
    if(req.type==="history")return [{goal,status:"failed",updated:0,id:"old"}];
    if(req.type==="result")return {cleanup:true,fixable:true,retryable:true,status:"failed",tokens:1,requests:1,
      steps:[{id:"CHECK",status:"failed",error:"Assertion failed"}],files:[],detail:"old"};
    return call(req);
  });
  await click("Plan a feature");
  await page.getByLabel("Message KYRO").fill(goal);
  await click("Send");
  await click("Choose files to review");
  await page.waitForFunction(()=>pending.size===0);
  await click("Choose folders and contents");
  await page.waitForFunction(()=>pending.size===0);
  await click("History");
  await page.getByText(goal,{exact:false}).first().click();
  await page.getByText(/Empty files still exist/).waitFor();
  assert.equal(await page.getByText(/Plan a fix|Review retry/).count(),0);
  await click("Choose files to review");
  await page.waitForFunction(()=>pending.size===0);
  assert.deepEqual(requests.filter(r=>r.type==="pickRemoval").map(r=>r.includeContents),[false,true,false]);
  assert.ok(!requests.some(r=>["ask","plan","fix","run"].includes(r.type)));
  assert.equal(fs.readFileSync(path.join(root,"README.md"),"utf8"),"# Test project");
  assert.deepEqual(errors,[]);
});

test("a generated deletion plan cannot become a runnable draft",async t=>{
  const {call,configure}=fixture(t);
  await configure();
  await assert.rejects(call({type:"plan",model:"",goal:"Legacy removal proposal"}),/Use Local/);
  const state=await call({type:"state"});
  assert.ok(!state.draft && !state.active && !state.approval);
});

for(const taskAccess of [false,true])test("repair a failing Node check in VS Code with "+(taskAccess?"task permission":"action review"),{timeout:40000},async t=>{
  const {call,root,configure}=fixture(t);
  await configure();
  const {draft}=await call({type:"plan",goal:"Repair arithmetic fixture",model:""});
  const id=draft.id;
  let state=await call({type:"run",id,taskAccess});
  const approvals=[];
  const tests=path.join(root,"sum.test.cjs");
  let locked;
  for(let i=0;i<700 && !state.outcome;i++){
    if(state.approval){
      approvals.push(state.approval.preview);
      if(fs.existsSync(tests))locked??=fs.readFileSync(tests,"utf8");
      await call({type:"decide",id,nonce:state.approval.nonce,accept:true});
    }
    await new Promise(resolve=>setTimeout(resolve,35));
    state=await call({type:"state"});
  }
  const report=await call({type:"result",id});
  assert.equal(report.status,"completed",JSON.stringify(report.steps));
  assert.match(report.steps.at(-1).result,/1 passing Node tests.*one repair.*Expected 5, received -1/);
  assert.equal(report.requests,4);
  assert.equal(approvals.length,taskAccess?0:5);
  if(!taskAccess){
    assert.match(approvals[3],/file_modify sum.cjs/);
    assert.equal(approvals[2],approvals[4]);
    assert.equal(fs.readFileSync(tests,"utf8"),locked);
  }
  assert.equal(fs.readFileSync(path.join(root,"sum.cjs"),"utf8"),"module.exports=(a,b)=>a+b;");
});


test("model compatibility is explicit, isolated, and uses only the selected key",async t=>{
  const {call,root,other,configure}=fixture(t);
  const {routes}=await configure();
  const id=routes.items[0].id;
  const chat=await call({type:"chatState"});
  await call({type:"chat",workspace:chat.workspace,id:chat.id,change:{kind:"append",role:"user",text:"PRIVATE-CONTEXT"}});
  const check=({workspace,revision},confirmed=true)=>call({type:"testModel",workspace,revision,model:id,provider:"gemini",confirmed});
  const update=async({workspace,revision},change)=>(await call({type:"routes",workspace,revision,change})).routes;
  const saved=await update(routes,{kind:"addKey",id,key:"offline-second-key"});
  await assert.rejects(check(saved,false),/Invalid request/);
  await assert.rejects(check(routes),/Settings changed/);
  const failed=await check(saved);
  assert.equal(failed.ok,false);
  assert.match(failed.message,/Ask failed.*503/);
  const selected=await update(saved,{kind:"selectKey",id,index:1});
  const passed=await check(selected);
  assert.equal(passed.ok,true,passed.message);
  assert.match(passed.message,/Ask, Plan, Build proposal passed/);
  assert.doesNotMatch(JSON.stringify([passed,failed]),/private provider|offline-|PRIVATE-CONTEXT/);
  assert.deepEqual((await call({type:"state"})).routes.recent,[]);
  assert.deepEqual(fs.readdirSync(root).sort(),[".env","README.md"]);
  await assert.rejects(check((await call({type:"open",folder:other})).routes),/allow this model/);
});


const screenshotPrompts=[
  "hey deelte the proejct structur of this project",
  "hey deelte the project structur of this project",
  "hey deellte the project structure of this project",
  "hey delete the project structur of this project",
  "hey dlelte the project structure of this project",
  "delete all project files and folders",
  "please remove the entire project",
  "delete everything in this workspace",
];

for(const [provider,id,endpoint] of [
  ["groq","openai/gpt-oss-20b","https://api.groq.com/openai/v1"],
  ["openrouter","openrouter/free","https://openrouter.ai/api/v1"],
  ["gemini","gemini-3.1-flash-lite","https://generativelanguage.googleapis.com/v1beta/openai"],
  ["ollama","tiny:1b","http://127.0.0.1:11434/v1"],
  ["ollama-cloud","ollama-cloud/gemma4:31b","https://ollama.com/v1"],
  ["openai","gpt-fixture","https://api.openai.com/v1"],
  ["xai","grok-fixture","https://api.grok.com/v1"],
])test(provider+" pinned operator covers Ask, Plan, build, tests and local deletion",{timeout:45000},async t=>{
  const {call,root}=fixture(t,{provider,id,endpoint});
  const {routes}=await call({type:"open",folder:root});
  await call({type:"routes",revision:routes.revision,workspace:routes.workspace,change:{kind:"add",
    provider,model:id,confirmed:true,...(provider!=="ollama" && {key:"offline-"+provider+"-key"})}});
  for(const type of ["ask","plan"])for(const goal of screenshotPrompts){
    const checked=await call({type,goal,model:id});
    assert.equal(checked.cleanup,true,goal);
    assert.deepEqual(checked.events,[]);
    assert.ok(!checked.draft && !checked.approval);
  }
  const answer=await call({type:"ask",goal:"Which file explains this project?",model:id});
  assert.equal(answer.answer,"README.md",JSON.stringify(answer.events));
  const plan=await call({type:"plan",goal:"Build a sum function",model:id});
  assert.equal(plan.draft.spec.testFile,"sum.test.cjs");
  if(["openrouter","groq"].includes(provider))assert.equal(plan.events.at(-1).event,"retry");
  async function complete(initial){
    let state=initial;
    const approvals=[];
    for(let i=0;i<500 && state.active;i++){
      if(state.approval){
        const {id,nonce,removals}=state.approval;
        approvals.push(removals);
        await call({type:"decide",id,nonce,accept:true});
      }
      await new Promise(r=>setTimeout(r,20));
      state=await call({type:"state"});
    }
    assert.equal(state.outcome?.status,"completed",JSON.stringify(state.outcome));
    return approvals;
  }
  const built=await complete(await call({type:"run",id:plan.draft.id}));
  assert.equal(built.length,3);
  const report=await call({type:"result",id:plan.draft.id});
  assert.match(report.steps.at(-1).result,/1 passing Node tests/);
  assert.ok(report.routing.every(r=>r.provider===provider));
  const files=["sum.cjs","sum.test.cjs"];
  assert.ok(files.every(f=>fs.existsSync(path.join(root,f))));
  const removed=await complete(await call({type:"removeFiles",files}));
  assert.deepEqual(removed,[files]);
  const state=await call({type:"state"});
  assert.equal((await call({type:"result",id:state.outcome.id})).requests,0);
  assert.deepEqual(fs.readdirSync(root).sort(),[".env","README.md"]);
});

test("screenshot prompts never reach the planner, even on a pinned route with a saved failure", {timeout:40000},async t=>{
  const {root,call}=await freeRouter(t);
  const chat=await call({type:"chatState"});
  for(const [role,text] of [["user",screenshotPrompts[0]],["notice","Invalid output"],["notice","Models are cooling down."]])
    await call({type:"chat",id:chat.id,workspace:chat.workspace,change:{kind:"append",role,text}});
  await call({type:"chat",id:chat.id,workspace:chat.workspace,change:{kind:"model",model:"openrouter/free"}});
  const files=["game.js","game.test.js","index.js"];
  for(const file of files)fs.writeFileSync(path.join(root,file),"// "+file);
  const {handle,window,workspace}=await removalHost(root,call);
  workspace.findFiles=async()=>files.map(f=>({scheme:"file",fsPath:path.join(root,f)}));
  window.showQuickPick=async items=>{assert.ok(items.every(i=>!i.picked));return items;};
  window.showWarningMessage=async(_,opts,confirm)=>{assert.ok(files.every(f=>opts.detail.includes(f)));return confirm;};
  const requests=[];
  const {page,click,errors}=await openSidebar(t,req=>{requests.push(req.type);return handle(req);});
  await page.locator("main").getByRole("button",{name:"Choose files to review"}).waitFor();
  for(const mode of ["ask","plan"]){
    await page.getByLabel("Mode",{exact:true}).selectOption(mode);
    for(const text of screenshotPrompts){
      await page.getByLabel("Message KYRO").fill(text);
      await click("Send");
      await page.locator("footer").getByRole("button",{name:"Choose files to review"}).waitFor();
    }
  }
  await page.locator("footer").getByRole("button",{name:"Choose files to review"}).click();
  await page.getByText("Review file removal",{exact:true}).waitFor();
  assert.ok(files.every(f=>fs.existsSync(path.join(root,f))));
  await click("Approve\u2026");
  await page.getByText("Task report",{exact:true}).waitFor();
  assert.deepEqual(fs.readdirSync(root).sort(),[".env","README.md"]);
  assert.ok(!requests.some(r=>["ask","plan","fix","run","testKey","testModel"].includes(r)));
  assert.deepEqual(errors,[]);
});


test("a mixed request keeps deletion local and sends only the reviewed build clause",async t=>{
  const {call,root,configure}=fixture(t);
  await configure();
  const requests=[];
  const {page,click,errors}=await openSidebar(t,req=>{requests.push(req);return call(req);});
  const input=page.getByLabel("Message KYRO");
  await input.fill("dlelte this project structure and create a sum function");
  await click("Send");
  await page.getByText(/Delete and build are separate/).waitFor();
  assert.ok(!requests.some(r=>["plan","ask","pickRemoval"].includes(r.type)));
  await click("Switch to Plan");
  assert.equal(await input.inputValue(),"create a sum function");
  await click("Send");
  await page.getByRole("button",{name:"Approve plan"}).waitFor();
  assert.deepEqual(requests.filter(r=>r.type==="plan").map(r=>r.goal),["create a sum function"]);
  assert.deepEqual(fs.readdirSync(root).sort(),[".env","README.md"]);
  assert.deepEqual(errors,[]);
});

test("a pinned invalid plan shows the exact local check, explains the pin and keeps the draft",{timeout:40000},async t=>{
  const {call,root}=await freeRouter(t,true);
  const {page,click,errors}=await openSidebar(t,call);
  const goal="Invalid plan with repeated targets";
  await page.getByLabel("Model",{exact:true}).selectOption("openrouter/free");
  await page.waitForFunction(()=>chat.model==="openrouter/free");
  await click("Plan a feature");
  const draft=page.getByLabel("Message KYRO");
  await draft.fill(goal);
  await click("Send");
  const notice=page.locator(".chat.notice");
  await notice.waitFor();
  assert.match(await notice.innerText(),/Multiple tasks edit the same file.*pinned.*Use Auto/);
  assert.match(await page.locator("details.routing").innerText(),/Multiple tasks edit the same file/);
  assert.doesNotMatch(await page.locator("main").innerText(),/private provider details|offline-router-key/);
  assert.match(await page.evaluate(()=>providerNotice("timeout",[
    ...state.events,{event:"failure",model:chat.model,reason:"timeout",localTimeout:true,httpStatus:200},
  ])),/did not finish in time.*Multiple tasks edit the same file.*Use Auto/);
  assert.equal((await call({type:"state"})).events.filter(e=>e.event==="failure").length,2);
  await click("Use Auto");
  await page.waitForFunction(()=>chat.model==="");
  assert.equal(await draft.inputValue(),goal);
  assert.deepEqual(fs.readdirSync(root).sort(),[".env","README.md"]);
  assert.deepEqual(errors,[]);
});

test("pinned OpenRouter to-do build recovers, inspects later files and verifies a real CLI",{timeout:75000},async t=>{
  const {call,root}=fixture(t,"todo");
  const {routes:{workspace,revision}}=await call({type:"open",folder:root});
  await call({type:"routes",workspace,revision,change:{kind:"add",model:"openrouter/free",provider:"openrouter",
    confirmed:true,key:"offline-router-key"}});
  const {page,click,errors}=await openSidebar(t,call);
  page.setDefaultTimeout(20000);
  await page.getByLabel("Model",{exact:true}).selectOption("openrouter/free");
  await page.waitForFunction(()=>chat.model==="openrouter/free");
  await click("Plan a feature");
  await page.getByLabel("Message KYRO").fill("create a to do list");
  await click("Send");
  await click("Approve plan");
  for(const target of ["src/storage.mjs","src/todo.mjs","bin/todo.mjs","package.json","test/todo.test.mjs","node --test"]){
    await page.locator("pre").filter({hasText:target}).waitFor();
    if(target!=="node --test")assert.equal(fs.existsSync(path.join(root,target)),false);
    await click("Approve…");
  }
  await page.getByText("Task report",{exact:true}).waitFor();
  const state=await call({type:"state"});
  const report=await call({type:"result",id:state.outcome.id});
  assert.equal(report.status,"completed",JSON.stringify(report.steps));
  assert.equal(report.requests,8);
  assert.deepEqual(report.steps.map(step=>step.status),Array(6).fill("completed"));
  assert.deepEqual(report.routing.map(e=>e.event),["selected","failure","retry"]);
  assert.equal(report.routing[1].outputIssue,"response-format");
  assert.equal(report.failures.length,0);
  await click("← Back");
  assert.equal(await page.locator("details.routing[open]").count(),0);
  assert.match(await page.locator("main").innerText(),/Task completed/);
  await click("View task report");
  await page.getByText("Task report",{exact:true}).waitFor();
  await click("← Back");
  await click("New chat");
  await page.waitForFunction(()=>!chat.lines.length);
  assert.equal(await page.getByRole("button",{name:"View task report"}).count(),0);
  assert.equal((await call({type:"state"})).outcome,undefined);
  assert.deepEqual(errors,[]);
});

test("OpenRouter HTTP 200 truncation retries a shorter plan and never approves partial results",{timeout:40000},async t=>{
  const {call,root}=await freeRouter(t,true);
  const {page,click,errors}=await openSidebar(t,call);
  const draft=page.getByLabel("Message KYRO");
  await page.getByLabel("Model",{exact:true}).selectOption("openrouter/free");
  await page.waitForFunction(()=>chat.model==="openrouter/free");
  await click("Plan a feature");
  await draft.fill("always truncated");
  await click("Send");
  await page.locator(".chat.notice").filter({hasText:/output token limit/}).first().waitFor();
  const state=await call({type:"state"});
  assert.deepEqual(state.events.filter(e=>e.event==="failure").map(e=>[e.model,e.outputIssue]),
    [["openrouter/free","output-limit"],["openrouter/free","output-limit"]]);
  assert.ok(!state.draft && !state.active && !state.approval);
  assert.equal(await draft.inputValue(),"always truncated");
  assert.match(await page.locator("main").innerText(),/shorter, complete JSON plan/);
  assert.doesNotMatch(await page.locator("main").innerText(),/private partial/);
  await draft.fill("create a to do list");
  await click("Send");
  await page.getByRole("button",{name:"Approve plan",exact:true}).waitFor();
  const recovered=await call({type:"state"});
  assert.equal(recovered.draft.spec.product,"A to-do list");
  assert.match(await page.locator("main").innerText(),/shorter plan passed validation/);
  assert.equal(await page.locator("details.routing[open]").count(),0);
  assert.deepEqual(recovered.events.map(e=>e.event),["selected","failure","retry"]);
  assert.equal(recovered.events.at(-1).reason,"compact-plan");
  assert.deepEqual(fs.readdirSync(root).sort(),[".env","README.md"]);
  assert.deepEqual(errors,[]);
});
