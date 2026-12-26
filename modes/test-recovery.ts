import test, {type TestContext} from "node:test";
import assert from "node:assert/strict";
import {spawnSync} from "node:child_process";
import fs from "node:fs";
import {tmpdir} from "node:os";
import path from "node:path";
import {fileURLToPath} from "node:url";
import {Planner} from "./planner/planner.js";
import {TaskStore} from "./task-store.js";
import {RoutingSession,modelGateway,ModelGateway} from "../ai/model-gateway.js";

delete process.env.KYRO_MODEL_POOL;
process.env.OPENROUTER_API_KEY = "test-router-credential";
process.env.DOTENV_CONFIG_PATH = process.platform==="win32" ? "NUL" : "/dev/null";

function crash(t:TestContext,point:string) {
  const root = fs.mkdtempSync(path.join(tmpdir(),"kyro-restart-"));
  const work = path.join(root,"work");
  fs.mkdirSync(work);
  const child = spawnSync(process.execPath,["--import","tsx",fileURLToPath(new URL("crash-fixture.ts",import.meta.url)),root,point],{
    encoding:"utf8", windowsHide:true, timeout:20_000, env:{...process.env,KYRO_CRASH_FIXTURE:"1"},
  });
  assert.equal(child.status,73,child.stderr || child.error?.message || "Unexpected child exit");
  const store = new TaskStore(path.join(root,"db"));
  t.after(()=>{store.close(); fs.rmSync(root,{recursive:true,force:true});});
  const [item] = store.list("cli");
  assert.ok(item);
  return {store,work,id:item.id,planner:new Planner(store),status:item.status};
}
const failApproval = async()=>assert.fail("Replayed operation");
const create = (file:string) => ({text:"",calls:[
  {toolName:"create_file",toolCallId:"new-"+file,input:{path:file,content:"finished"}},
]});

test("restart restores the approved plan and executes only the remaining step",async t=>{
    const {store,work,id,planner,status}=crash(t,"step");
    assert.equal(status,"interrupted");
    assert.equal(store.list("telegram:1:2").length,0);
    assert.throws(()=>store.recover("telegram:1:2",id),/unavailable/);
    const saved=store.inspect("cli",id).data;
    assert.equal(saved.steps[0]?.status,"completed");
    assert.ok(saved.actions.every(a=>a.userApproved && a.status==="executed"));
    assert.doesNotMatch(JSON.stringify(saved),/echo once|private-file-body|test-router-credential/);
    const {workspace}=planner.restore(id);
    assert.equal(workspace,work);
    const routing=new RoutingSession(modelGateway());
    let approvals=0;
    const result=await planner.runPlan(id,async actions=>{
      approvals++;
      assert.deepEqual(actions.map(a=>a.path),["next.txt"]);
      assert.throws(()=>store.recover("cli",id),/cannot resume/);
      return true;
    },work,{routing,infer:async messages=>{
      assert.match(JSON.stringify(messages),/First step verified/);
      assert.match(JSON.stringify(messages),/Exit code 0/);
      return messages.length===1 ? create("next.txt") : {text:"Verified.",calls:[]};
    }});
    assert.equal(result.status,"completed",JSON.stringify(result.steps));
    assert.equal(result.actions?.length,3);
    assert.equal(approvals,1);
    assert.equal(routing.localLocked,true);
    assert.equal(routing.requests,3);
    assert.equal(routing.reportedTokens,42);
    const end=store.inspect("cli",id);
    assert.equal(end.status,"completed");
    assert.equal(end.data.maxTurns,9);
    assert.equal(end.data.turns,5);
    assert.equal(end.data.tools,3);
    assert.throws(()=>store.recover("cli",id),/cannot resume/);
    assert.equal(fs.readFileSync(path.join(work,"count.txt"),"utf8").trim(),"once");
    assert.equal(fs.readFileSync(path.join(work,"next.txt"),"utf8"),"finished");
});

test("a verified command repeated under a different call ID is blocked after restart",async t=>{
  const {work,id,planner}=crash(t,"turn");
  planner.restore(id);
  const plan=await planner.runPlan(id,failApproval,work,{infer:async()=>({text:"",calls:[
    {toolName:"execute_shell",toolCallId:"new-id",input:{command:"echo once >> count.txt"}},
  ]})});
  assert.equal(plan.status,"failed");
  assert.match(plan.steps[0]?.error ?? "",/Repeated operation/);
  assert.equal(fs.readFileSync(path.join(work,"count.txt"),"utf8").trim(),"once");
});

test("a crash between a write and evidence commit reconciles bytes, then requires fresh approval",async t=>{
  const {work,store,id,planner}=crash(t,"file");
  assert.equal(store.inspect("cli",id).data.actions[0]?.status,"running");
  planner.restore(id);
  let turns=0;
  const result=await planner.runPlan(id,async actions=>{
    assert.deepEqual(actions.map(a=>a.path),["next.txt"]);
    return true;
  },work,{infer:async()=>++turns===2 ? create("next.txt") : {text:"Verified.",calls:[]}});
  assert.equal(result.status,"completed",JSON.stringify(result.steps));
  assert.equal(result.actions?.[0]?.evidence,"Verified 17 bytes");
  assert.equal(fs.existsSync(path.join(work,"count.txt")),false);
  assert.ok(store.inspect("cli",id).data.actions.some(a=>a.type==="tool_execute" && a.status==="expired"));
});

test("an uncertain shell result blocks recovery and an archived cancellation cannot resume",t=>{
  const {work,store,id,planner,status}=crash(t,"shell");
  assert.equal(status,"needs_review");
  assert.throws(()=>planner.restore(id),/Shell outcome unknown/);
  assert.equal(fs.readFileSync(path.join(work,"count.txt"),"utf8").trim(),"once");
  store.cancel("cli",id);
  assert.throws(()=>planner.restore(id),/cancelled/);
});

test("workspace drift and a stale competing resume fail before inference",async t=>{
  const {work,store,id,planner}=crash(t,"turn");
  planner.restore(id);
  const other=new Planner(store);
  other.restore(id);
  const file=path.join(work,"done.txt");
  fs.writeFileSync(file,"user changes");
  await assert.rejects(planner.runPlan(id,failApproval,work,{infer:async()=>assert.fail()}),/verification failed/);
  assert.equal(fs.readFileSync(file,"utf8"),"user changes");
  fs.writeFileSync(file,"private-file-body");
  store.cancel("cli",id);
  await assert.rejects(other.runPlan(id,failApproval,work,{infer:async()=>assert.fail()}),/already claimed/);
});

test("prior approvals that never started expire, and a rejection stays final",async t=>{
  const {work,store,id,planner}=crash(t,"approved");
  planner.restore(id);
  let approvals=0;
  const result=await planner.runPlan(id,async()=>{approvals++; return false;},work,{infer:async()=>create("done.txt")});
  assert.equal(approvals,1);
  assert.equal(result.status,"failed");
  assert.deepEqual(fs.readdirSync(work),[]);
  const saved=store.inspect("cli",id).data;
  assert.ok(saved.actions.some(a=>a.userApproved && a.status==="expired"));
  assert.equal(saved.actions.at(-1)?.status,"rejected");
  assert.throws(()=>store.recover("cli",id),/cannot resume/);
});

test("provider pause survives restart with original quota reset and bounded attempts",async t=>{
  const {work,store,id,planner}=crash(t,"pause");
  const saved=store.inspect("cli",id).data;
  assert.equal(saved.requests,1);
  assert.equal(saved.history.at(-1)?.event,"paused");
  const reset=saved.cooldowns.providers[0]![1];
  assert.ok(reset>Date.now());
  const gateway=new ModelGateway({profiles:{limited:{models:["openrouter/free"],maxRequests:9}},models:[
    {id:"openrouter/free",billing:"free",inputCost:0,outputCost:0,tools:true},
  ]});
  const routing=new RoutingSession(gateway);
  const controller=new AbortController();
  let paused=false;
  routing.hooks.pause=async error=>{
    paused=true;
    assert.equal(error.retryAt,reset);
    controller.abort(new Error("Cancelled by owner"));
    return false;
  };
  let network=0;
  t.mock.method(globalThis,"fetch",async()=>{network++; throw Error("unexpected request");});
  planner.restore(id);
  const result=await planner.runPlan(id,failApproval,work,{routing,signal:controller.signal});
  assert.ok(paused);
  assert.equal(result.status,"cancelled");
  assert.equal(network,0);
  assert.equal(routing.policy?.name,"limited");
  assert.equal(routing.requestLimit,4);
  assert.equal(routing.requests,1);
  assert.equal(store.inspect("cli",id).status,"cancelled");
  assert.throws(()=>store.recover("cli",id),/cancelled/);
});
