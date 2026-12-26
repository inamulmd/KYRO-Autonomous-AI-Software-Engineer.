import test,{type TestContext} from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import {tmpdir} from "node:os";
import {spawnSync} from "node:child_process";
import {setTimeout as sleep} from "node:timers/promises";
import {TaskStore} from "../task-store.js";
import {Planner} from "../planner/planner.js";
import {ModelGateway} from "../../ai/model-gateway.js";
import {manage,submission} from "./commands.js";
import {enqueue,Worker} from "./worker.js";
import type {Infer} from "../agent/agent.js";

process.env.OPENROUTER_API_KEY="queue-test-credential";
process.env.DOTENV_CONFIG_PATH=process.platform==="win32" ? "NUL" : "/dev/null";
delete process.env.KYRO_MODEL_POOL;
const owner="cli";
const model={id:"openrouter/free",tools:true,billing:"free" as const,inputCost:0,outputCost:0};
const goal="Create a file named ready.txt";
function fixture(t:TestContext) {
  const base=fs.mkdtempSync(path.join(tmpdir(),"kyro-queue-"));
  const db=path.join(base,"db");
  const a=path.join(base,"one"),b=path.join(base,"one-more"),child=path.join(a,"inside");
  fs.mkdirSync(child,{recursive:true});
  fs.mkdirSync(b);
  const store=new TaskStore(db),other=new TaskStore(db);
  const gateway=new ModelGateway({models:[model]});
  const add=(workspace:string,priority=5,due=Date.now())=>enqueue(store,owner,{workspace,goal,priority,due},gateway);
  const status=(id:string)=>other.queue.inspect(owner,id).job.status;
  t.after(()=>{store.close();other.close();fs.rmSync(base,{recursive:true,force:true});});
  return {store,other,a,b,base,child,db,add,status,gateway};
}

function proposal() {
  return {text:"",calls:[{toolName:"create_file",toolCallId:"write",input:{path:"ready.txt",content:"verified"}}]};
}
const ok={text:"Verified.",calls:[]};
const infer:Infer=async messages=>messages.length===1 ? proposal() : ok;
async function until(predicate:()=>boolean) {
  const end=Date.now()+5000;
  while (!predicate()) {
    if (Date.now()>end) assert.fail("Condition was not reached");
    await sleep(15);
  }
}

test("two Agent jobs overlap in sibling directories, skip a higher priority child and block foreground work",async t=>{
  const {a,b,child,store,other,add,status,gateway}=fixture(t);
  const one=await add(a,9),nested=await add(child,8),two=await add(b,7);
  const gate=Promise.withResolvers<void>();
  const started:string[]=[];
  const worker=new Worker(store,owner,{gateway,infer,approve:async actions=>{
    started.push(actions[0]!.workspace);
    await gate.promise;
    return true;
  }});
  worker.poll();
  try {
    await until(()=>started.length===2);
    assert.equal(worker.running,2);
    assert.equal(status(one),"running");
    assert.equal(status(two),"running");
    assert.equal(status(nested),"queued");
    assert.equal(other.queue.claim(owner),undefined);
    assert.equal(fs.existsSync(path.join(child,"ready.txt")),false);
    const planner=new Planner(other);
    const plan=planner.createPlanFromSteps(goal,[{id:"one",description:goal,dependencies:[]}]);
    await assert.rejects(planner.runPlan(plan.id,async()=>true,child,{infer}),/locked/);
  } finally {gate.resolve();await worker.idle();}
  assert.equal(status(one),"completed");
  assert.equal(status(two),"completed");
  assert.equal(status(nested),"queued");
  worker.poll();
  await worker.idle();
  assert.equal(status(nested),"completed");
  for (const root of [a,b,child]) assert.equal(fs.readFileSync(path.join(root,"ready.txt"),"utf8"),"verified");
  const item=store.queue.inspect(owner,one);
  assert.match(await manage(other,owner,"show",one),/Awaiting approval/);
  assert.equal(other.inspect(owner,item.job.task!).status,"completed");
  assert.match(other.changes(owner,item.job.task!).diff("ready.txt"),/verified/);
  assert.equal(started.length,3);
});

test("claim skips an overlapping ancestor, enforces global slots and respects priority and scheduled time",async t=>{
  const {store,other,child,a,b,base,add}=fixture(t);
  const c=path.join(base,"three");fs.mkdirSync(c);
  const low=await add(a,1,10);
  const high=await add(child,7,10);
  const later=await add(b,9,100);
  const next=await add(c,5,10);
  const first=store.queue.claim(owner,20)!;
  assert.equal(first.id,high);
  const sibling=other.queue.claim(owner,20)!;
  assert.equal(sibling.id,next);
  assert.equal(other.queue.claim(owner,100),undefined);
  store.queue.finish(first,"completed","test");
  assert.throws(()=>store.queue.finish(first,"failed","stale"),/Lost/);
  const third=other.queue.claim(owner,20)!;
  assert.equal(third.id,low);
  other.queue.finish(sibling,"completed","test");
  assert.equal(store.queue.claim(owner,99),undefined);
  const scheduled=store.queue.claim(owner,100)!;
  assert.equal(scheduled.id,later);
  other.queue.finish(third,"completed","test");
  store.queue.finish(scheduled,"completed","test");
});

test("scheduled jobs persist across reopening, remain owner-scoped and can pause, resume or cancel before dispatch",async t=>{
  const {a,db,store,add,status}=fixture(t);
  const id=await add(a);
  const reopened=new TaskStore(db);
  try {
    assert.equal(reopened.queue.list(owner)[0]!.id,id);
    assert.deepEqual(reopened.queue.list("other"),[]);
    assert.throws(()=>reopened.queue.control("other",id,"cancel"),/unavailable/);
    assert.throws(()=>reopened.queue.inspect("other",id),/unavailable/);
    assert.equal(reopened.queue.control(owner,id,"pause"),"paused");
    assert.equal(store.queue.claim(owner),undefined);
    assert.equal(store.queue.control(owner,id,"resume"),"queued");
    assert.equal(reopened.queue.control(owner,id,"cancel"),"cancelled");
    assert.equal(status(id),"cancelled");
    assert.throws(()=>reopened.queue.control(owner,id,"resume"),/Cannot/);
  } finally {reopened.close();}
});

test("pause during inference holds the lease and blocks mutation until resume",async t=>{
  const {store,other,a,add,gateway,status}=fixture(t);
  const id=await add(a);
  let approvals=0;
  const worker=new Worker(store,owner,{gateway,approve:async()=>{approvals++;return true;},infer:async messages=>{
    if (messages.length>1) return ok;
    other.queue.control(owner,id,"pause");
    return proposal();
  }});
  worker.poll();
  try {
    await until(()=>status(id)==="paused");
    assert.equal(approvals,0);
    assert.equal(fs.existsSync(path.join(a,"ready.txt")),false);
    await assert.rejects(other.queue.exclusive(a,async()=>true),/locked/);
    other.queue.control(owner,id,"resume");
    await worker.idle();
    assert.equal(status(id),"completed");
    assert.equal(approvals,1);
  } finally {await worker.stop();}
});

test("cancel from another connection during approval prevents writes and releases the workspace",async t=>{
  const {store,other,a,add,status,gateway}=fixture(t);
  const id=await add(a);
  const worker=new Worker(store,owner,{gateway,infer,approve:async()=>{
    assert.equal(other.queue.control(owner,id,"cancel"),"cancelling");
    return true;
  }});
  worker.poll();
  await worker.idle();
  assert.equal(status(id),"cancelled");
  assert.equal(fs.existsSync(path.join(a,"ready.txt")),false);
  await other.queue.exclusive(a,async()=>true);
});

test("changed directory identity and provider expansion fail before inference",async t=>{
  const {store,a,b,base,add,status}=fixture(t);
  const first=await add(a),second=await add(b);
  fs.renameSync(a,path.join(base,"old"));
  fs.mkdirSync(a);
  const gateway=new ModelGateway({models:[{...model,id:"test/new:free"}]});
  let called=false;
  const worker=new Worker(store,owner,{gateway,infer:async()=>{called=true;return ok;},approve:async()=>false});
  worker.poll();
  await worker.idle();
  assert.equal(called,false);
  assert.equal(status(first),"failed");
  assert.equal(status(second),"failed");
  assert.match(await manage(store,owner,"show",first),/workspace changed/);
  assert.match(await manage(store,owner,"show",second),/authorization unavailable/);
});

test("a dead worker cannot replay a claimed job and its workspace stays locked until review",async t=>{
  const {a,child,db,add,status,store}=fixture(t);
  const first=await add(a),second=await add(child);
  const run=spawnSync(process.execPath,["--import","tsx","--input-type=module","--eval",
    'import {TaskStore} from "./modes/task-store.ts";const db=new TaskStore(process.argv[1]);console.log(db.queue.claim("cli").id);',db],
    {encoding:"utf8",windowsHide:true,timeout:20000});
  assert.equal(run.status,0,run.stderr);
  assert.equal(run.stdout.trim(),first);
  assert.equal(status(first),"needs_review");
  assert.equal(store.queue.claim(owner),undefined);
  assert.throws(()=>store.queue.control(owner,first,"resume"),/Cannot/);
  store.queue.control(owner,first,"cancel");
  const job=store.queue.claim(owner)!;
  assert.equal(job.id,second);
  store.queue.finish(job,"cancelled","test");
});

test("queue input requires an absolute directory, bounded priority, UTC date and credential-free goal",async t=>{
  const {store,a,add,gateway}=fixture(t);
  assert.equal(submission(goal,{workspace:a,priority:"9",at:"2027-01-02T12:30Z"}).due,Date.UTC(2027,0,2,12,30));
  for (const at of ["2027-02-31T10:00Z","bad","2027-01-01T12:30"]) assert.throws(()=>submission(goal,{workspace:a,at}),/UTC/);
  assert.throws(()=>submission(goal,{workspace:a,priority:"10"}),/priority/);
  await assert.rejects(add("."),/Invalid/);
  await assert.rejects(add(a,10),/Invalid/);
  await assert.rejects(enqueue(store,owner,{workspace:a,goal:"Read queue-test-credential"},gateway),/Invalid/);
  await assert.rejects(enqueue(store,owner,{workspace:a,goal,profile:"missing"},gateway),/Unknown/);
  assert.deepEqual(store.queue.list(owner),[]);
});

test("CLI enqueue and a separate drain process run an SDK read-only flow against an isolated store", {timeout:45000},t=>{
  const {base,a}=fixture(t);
  fs.writeFileSync(path.join(a,"sample.txt"),"queue evidence");
  // Simulate the transport only. Exercise Commander, SQLite, routing, the real Agent and file tool.
  const boot=`
    import os from "node:os";
    if (os.homedir()!==process.env.HOME) throw Error("Isolated home required");
    globalThis.fetch=async(url,init)=>{
      const body=JSON.parse(init.body);
      const follow=body.messages.some(m=>m.role==="tool");
      if (follow && !init.body.includes("queue evidence")) throw Error("Missing tool evidence");
      const chunk=(delta,finish_reason=null)=>"data: "+JSON.stringify({id:"sample",model:"openrouter/free",
        object:"chat.completion.chunk",created:1,choices:[{index:0,delta,finish_reason}]})+"\\n\\n";
      const call={index:0,id:"read",type:"function",function:{name:"read_file",arguments:JSON.stringify({path:"sample.txt"})}};
      const delta=follow ? {role:"assistant",content:"Verified read."} : {role:"assistant",tool_calls:[call]};
      return new Response(chunk(delta)+chunk({},follow ? "stop" : "tool_calls")+"data: [DONE]\\n\\n",
        {headers:{"content-type":"text/event-stream"}});
    };
    await import("./index.ts");
  `;
  const run=(...args:string[])=>{
    const result=spawnSync(process.execPath,["--import","tsx","--input-type=module","--eval",boot,"--","queue",...args],{
      env:{...process.env,HOME:base,USERPROFILE:base},encoding:"utf8",windowsHide:true,timeout:20000,
    });
    assert.equal(result.status,0,result.stderr+" "+result.stdout);
    return result.stdout;
  };
  const queued=run("add","Read sample.txt","--workspace",a,"--priority","9");
  const id=queued.match(/job_[\w-]+/)![0];
  assert.match(run("work","--drain"),/completed/);
  const db=new TaskStore(path.join(base,".kyro"));
  try {
    const {job}=db.queue.inspect(owner,id);
    assert.equal(job.status,"completed");
    assert.equal(job.priority,9);
    const task=db.inspect(owner,job.task!).data;
    assert.equal(task.requests,2);
    assert.equal(task.actions[0]?.type,"code_analysis");
    assert.equal(task.steps[0]?.result,"Verified read.");
  } finally {db.close();}
});

test("worker shutdown cancels a pending inference and cannot silently enable broader fallback",async t=>{
  const {store,other,gateway,a,b,add,status}=fixture(t);
  const limited=new ModelGateway({models:[model],autoProviderSwitch:false});
  const restricted=await enqueue(store,owner,{workspace:b,goal},limited);
  const active=await add(a);
  let started=0;
  const worker=new Worker(store,owner,{gateway,approve:async()=>false,infer:async(_messages,_tools,signal)=>{
    started++;
    await new Promise<void>(resolve=>signal.addEventListener("abort",()=>resolve(),{once:true}));
    return proposal();
  }});
  worker.poll();
  await until(()=>started===1 && status(restricted)==="failed");
  await worker.stop();
  assert.match(await manage(store,owner,"show",restricted),/policy widened/);
  assert.equal(status(active),"cancelled");
  assert.equal(fs.existsSync(path.join(a,"ready.txt")),false);
  await other.queue.exclusive(a,async()=>true);
});
