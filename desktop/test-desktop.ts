import test,{type TestContext} from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import {tmpdir} from "node:os";
import path from "node:path";
import {pathToFileURL} from "node:url";
import {chromium} from "playwright";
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
  const app=new Desktop(store,infer);
  t.after(async()=>{await app.close();store.close();fs.rmSync(dir,{recursive:true,force:true});});
  return {app,root,store};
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
  app.open(root);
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
  assert.throws(()=>app.open(root),/Finish/);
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
  app.open(other);
  await assert.rejects(app.dispatch({type:"result",id:review.id}),/outside/);
});

test("desktop opens a project, reviews a feature, runs real Node tests and shows the final diff",{timeout:90000},async t=>{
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
  t.mock.method(globalThis,"fetch",async()=>Response.json({
    id:"test",model:"fixture",created:1,object:"chat.completion",usage:{prompt_tokens:60,completion_tokens:22,total_tokens:82},
    choices:[{index:0,message:{role:"assistant",content:JSON.stringify(draft)},finish_reason:"stop"}],
  }));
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
  await page.locator("#goal").fill("Implement parcel totals and test a two plus three example.");
  await click("Send request");
  await page.getByText("Plan ready").waitFor().catch(async error=>{
    console.log(await page.locator("#error").textContent(),errors,await page.locator("#activity").textContent());
    throw error;
  });
  await click("Settings");
  assert.ok(await page.getByRole("button",{name:"Approve plan",exact:true}).isDisabled());
  await click("View plan");
  await snapshot("plan");
  assert.ok(!fs.existsSync(path.join(root,"total.mjs")));
  await click("Approve plan");
  for(const token of ["+export function","+import test","node --test"]){
    await page.locator(".diff").filter({hasText:token}).waitFor();
    if(token==="+export function")await snapshot("approval");
    await click("Approve actions");
  }
  await page.getByText("Execution report").waitFor();
  assert.match(await page.locator("#content").innerText(),/1 passing Node tests covering R1/);
  await snapshot("report");
  assert.equal(store.list("cli")[0]!.status,"completed");
  await page.locator("button.item").filter({hasText:"total.mjs"}).click();
  assert.match(await page.locator(".diff").innerText(),/\+export function total/);
  await click("Terminal");
  await page.locator("#command").fill("node --version");
  await page.locator("#command").press("Enter");
  await click("Approve actions");
  await page.locator("#log").filter({hasText:/v\d+\.\d+\.\d+/}).waitFor();
  assert.deepEqual(errors,[]);
});
