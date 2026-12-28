import test,{type TestContext} from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import fs from "node:fs";
import {tmpdir} from "node:os";
import {spawnSync} from "node:child_process";
import {TaskStore} from "../task-store.js";
import {Planner} from "../planner/planner.js";
import {ModelGateway,RoutingSession} from "../../ai/model-gateway.js";
import type {Infer} from "../agent/agent.js";
import {review,specificationSchema,verifyTests,type Draft} from "./specification.js";

process.env.DOTENV_CONFIG_PATH=process.platform==="win32" ? "NUL" : "/dev/null";
process.env.OPENROUTER_API_KEY="dummy-spec-credential";
delete process.env.KYRO_MODEL_POOL;
const goal="Add checkout pricing with a 10 percent discount and reject negative prices.";
const draft:Draft={
  product:"Show discounted totals in cents and reject invalid purchases.",
  design:"Use integer cents in an ESM pricing module and validate input at checkout.",
  requirements:[
    {id:"R1",description:"Apply the discount",acceptance:"1000 cents costs 900 cents"},
    {id:"R2",description:"Validate the price",acceptance:"Negative amounts throw RangeError"},
  ],
  tasks:[
    {id:"T2",description:"Implement checkout validation",dependencies:["T1"],requirements:["R2"],files:["checkout.mjs"]},
    {id:"T1",description:"Implement discount calculation",dependencies:[],requirements:["R1"],files:["pricing.mjs"]},
  ],
  testFile:"checkout.test.mjs",
};
const spec=specificationSchema.parse({...draft,parent:null,feedback:null,revision:1,artifacts:false});
const checks=`import test from "node:test";
import assert from "node:assert/strict";
import {checkout} from "./checkout.mjs";
test("R1 discount",()=>assert.equal(checkout(1000),900));
test("R2 negatives",()=>assert.throws(()=>checkout(-1),RangeError));
`;
const changes=[
  ["pricing.mjs","export const price = cents => Math.round(cents * 0.9);"],
  ["checkout.mjs",'import {price} from "./pricing.mjs"; export function checkout(n){if(n<0) throw new RangeError(); return price(n);}'],
  ["checkout.test.mjs",checks],
];
function inference(files=changes):Infer {
  let index=0;
  return async messages=>{
    if (messages.length>1) return {text:"Step complete.",calls:[]};
    const [file,content]=files[index++]!;
    return {text:"",calls:[{toolName:"create_file",toolCallId:"write-"+index,input:{path:file,content}}]};
  };
}

function fixture(t:TestContext) {
  const root=fs.mkdtempSync(path.join(tmpdir(),"kyro-spec-"));
  const workspace=path.join(root,"work");
  fs.mkdirSync(workspace);
  const store=new TaskStore(path.join(root,"db"));
  t.after(()=>{ store.close(); fs.rmSync(root,{recursive:true,force:true}); });
  const planner=new Planner(store),requests:string[]=[];
  const routing=new RoutingSession(new ModelGateway({models:[
    {id:"openrouter/free",billing:"free",inputCost:0,outputCost:0,structured:true,tools:true},
  ]}));
  routing.bindWorkspace(workspace);
  t.mock.method(globalThis,"fetch",async (_url:string,init:RequestInit)=>{
    requests.push(String(init.body));
    const correction=String(init.body).includes("Fix the rate") ? {
      tasks:[{...draft.tasks[1],requirements:["R1","R2"]}],
      testFile:"replacement.test.js", requirements:[draft.requirements[0]],
    } : {};
    const content=JSON.stringify({...draft,...correction,design:draft.design+" Revision "+requests.length});
    return Response.json({id:"test",model:"fixture",created:1,object:"chat.completion",
      choices:[{index:0,message:{role:"assistant",content},finish_reason:"stop"}],
      usage:{prompt_tokens:65,completion_tokens:30,total_tokens:95}});
  });
  return {planner,store,routing,requests,workspace,root};
}

test("review and revise checkout, approve documents and files, then run real labeled Node tests",async t=>{
  const {planner,store,routing,workspace,requests}=fixture(t);
  const first=await planner.createSpecification(goal,routing);
  assert.match(review(first.specification!),/1000 cents costs 900/);
  assert.match(requests[0]!,/reject negative prices/);
  const plan=await planner.reviseSpecification(first.id,"Document integer rounding",routing);
  assert.equal(first.status,"cancelled");
  assert.match(requests[1]!,/Document integer rounding/);
  assert.equal(plan.specification!.parent,first.id);
  assert.equal(plan.specification!.revision,2);
  assert.match(plan.specification!.design,/Revision 2/);
  planner.includeArtifacts(plan.id);
  assert.deepEqual(fs.readdirSync(workspace),[]);
  const approvals:string[]=[];
  const result=await planner.runPlan(plan.id,async actions=>{
    approvals.push(...actions.map(a=>a.details.command ?? a.path));
    return true;
  },workspace,{infer:inference()});
  const summary=store.summary("cli",plan.id);
  assert.equal(result.status,"completed",summary);
  assert.deepEqual(approvals,["requirements.md","design.md","tasks.md","pricing.mjs","checkout.mjs","checkout.test.mjs",
    "node --test --test-reporter=tap checkout.test.mjs"]);
  assert.match(summary,/R1 Apply the discount[\s\S]*T1 completed .*pricing\.mjs/);
  assert.match(summary,/R2 Validate the price[\s\S]*T2 completed .*checkout\.mjs/);
  assert.match(summary,/2 passing Node tests covering R1, R2/);
  assert.match(fs.readFileSync(path.join(workspace,"tasks.md"),"utf8"),/Depends on T1/);
  assert.equal(store.inspect("cli",plan.id).data.specification?.revision,2);
  assert.throws(()=>store.inspect("telegram:1:2",plan.id),/unavailable/);
});

test("a failing criterion stops completion and a new draft uses failure evidence and user feedback",async t=>{
  const {planner,store,routing,workspace,requests}=fixture(t);
  const plan=await planner.createSpecification(goal,routing);
  const files=changes.map(row=>row.map(value=>value.replace("0.9","0.5")));
  const result=await planner.runPlan(plan.id,async()=>true,workspace,{infer:inference(files)});
  assert.equal(result.status,"failed");
  const summary=store.summary("cli",plan.id);
  assert.match(summary,/Acceptance failed.*R1 discount/);
  const followUp=new Planner(store);
  const revised=await followUp.reviseSpecification(plan.id,"Fix the rate without changing the expected total",routing);
  assert.match(requests.at(-1)!,/R1 discount/);
  assert.match(requests.at(-1)!,/Fix the rate/);
  assert.equal(revised.status,"pending");
  assert.equal(revised.specification!.parent,plan.id);
  assert.equal(store.inspect("cli",plan.id).status,"failed");
  assert.equal(revised.specification!.testFile,draft.testFile);
  assert.deepEqual(revised.specification!.requirements,draft.requirements);
  assert.ok(revised.specification!.testHash);
  const targets:string[]=[];
  const fixed=await followUp.runPlan(revised.id,async actions=>{
    targets.push(...actions.map(a=>a.path));return true;
  },workspace,{infer:async messages=>messages.length===1 ?
    {text:"",calls:[{toolName:"modify_file",toolCallId:"fix",input:{path:"pricing.mjs",content:changes[0]![1]!}}]} :
    {text:"Corrected the rate.",calls:[]}});
  assert.equal(fixed.status,"completed",store.summary("cli",fixed.id));
  assert.deepEqual(targets,["pricing.mjs","shell"]);
  assert.equal(fs.readFileSync(path.join(workspace,draft.testFile),"utf8"),checks);
  assert.deepEqual(fs.readdirSync(workspace).sort(),["checkout.mjs","checkout.test.mjs","pricing.mjs"]);
});

test("invalid graphs, uncovered requirements, command injection and misleading TAP output are rejected",()=>{
  const t1=spec.tasks[1]!,t2=spec.tasks[0]!;
  for (const change of [
    {tasks:[t1]},{tasks:[t1,t1]},{tasks:[t2,{...t1,dependencies:["T2"]}]},
    {tasks:[t1,{...t2,dependencies:["T9"]}]},{tasks:[t1,{...t2,files:t1.files}]},
    {testFile:"../outside.test.js"},{testFile:"bad&echo.test.js"},{testFile:"-option.test.js"},
    {product:"dummy-spec-credential"},{requirements:[spec.requirements[0],spec.requirements[0]]},
  ]) assert.equal(specificationSchema.safeParse({...spec,...change}).success,false,JSON.stringify(change));
  const report="ok 1 - R1 discount\nok 2 - R2 negatives\n# tests 2\n# pass 2\n# fail 0\n# cancelled 0\n# skipped 0\n# todo 0";
  assert.throws(()=>verifyTests(spec,report.replace("R2","R20")),/R2/);
  assert.throws(()=>verifyTests(spec,report.replace("skipped 0","skipped 1")),/skips/);
  assert.throws(()=>verifyTests(spec,"All passed"),/complete/);
});

test("unexpected file or shell proposals cannot bypass the reviewed scope",async t=>{
  const {planner,routing,workspace}=fixture(t);
  for (const call of [
    {toolName:"create_file",input:{path:"unrelated.js",content:"bad"}},
    {toolName:"execute_shell",input:{command:"echo unexpected"}},
  ]) {
    const plan=await planner.createSpecification(goal,routing);
    let approvals=0;
    const result=await planner.runPlan(plan.id,async()=>{approvals++;return true;},workspace,{
      infer:async()=>({text:"",calls:[{...call,toolCallId:"bad"}]})});
    assert.equal(result.status,"failed");
    assert.equal(approvals,0);
    assert.match(result.steps.find(s=>s.id==="T1")!.error!,/reviewed targets/);
    assert.deepEqual(fs.readdirSync(workspace),[]);
  }
});

test("rejecting or cancelling document creation writes nothing and never starts the agent",async t=>{
  const {planner,routing,workspace,store}=fixture(t);
  for (const cancel of [false,true]) {
    const controller=new AbortController();
    const plan=await planner.createSpecification(goal,routing);
    planner.includeArtifacts(plan.id);
    const result=await planner.runPlan(plan.id,async()=>{
      if (cancel) controller.abort();
      return false;
    },workspace,{signal:controller.signal,infer:async()=>assert.fail("unexpected inference")});
    assert.equal(result.status,cancel ? "cancelled" : "failed");
    assert.equal(store.inspect("cli",plan.id).status,result.status);
    assert.deepEqual(fs.readdirSync(workspace),[]);
  }
});

test("restart resumes the approved specification without rewriting the completed pricing step",async t=>{
  const {root,workspace,store,routing}=fixture(t);
  const child=spawnSync(process.execPath,["--import","tsx","--input-type=module","-e",`
    import path from "node:path";
    import {TaskStore} from "./modes/task-store.ts";
    import {Planner} from "./modes/planner/planner.ts";
    import {stepsFor} from "./modes/spec/specification.ts";
    const [root,workspace]=process.argv.slice(1);
    const data=JSON.parse(process.env.KYRO_SPEC_FIXTURE);
    const store=new TaskStore(path.join(root,"db"));
    const planner=new Planner(store);
    const plan=planner.createPlanFromSteps(data.goal,stepsFor(data.spec));
    plan.specification=data.spec;
    let turns=0;
    await planner.runPlan(plan.id,async()=>true,workspace,{infer:async()=>{
      if (++turns===2) process.exit(73);
      return turns===1 ? {text:"",calls:[{toolName:"create_file",toolCallId:"original",input:{
        path:"pricing.mjs",content:data.contents}}]} : {text:"Pricing created.",calls:[]};
    }});
  `,root,workspace],{windowsHide:true,encoding:"utf8",timeout:45000,
    env:{...process.env,KYRO_SPEC_FIXTURE:JSON.stringify({spec,goal,contents:changes[0]![1]})}});
  assert.equal(child.status,73,child.stderr || "Unexpected child exit");
  const [saved]=store.list("cli");
  assert.equal(saved!.status,"interrupted");
  const restored=new Planner(store);
  const {plan}=restored.restore(saved!.id);
  assert.deepEqual(plan.specification,spec);
  const approved:string[]=[];
  const result=await restored.runPlan(plan.id,async actions=>{approved.push(...actions.map(a=>a.path));return true;},
    workspace,{routing,infer:inference(changes.slice(1))});
  assert.equal(result.status,"completed",store.summary("cli",plan.id));
  assert.deepEqual(approved,["checkout.mjs","checkout.test.mjs","shell"]);
  assert.match(store.summary("cli",plan.id),/T1 completed .*pricing.mjs/);
});

test("a change during test approval blocks the check",async t=>{
  const {planner,store,routing,workspace}=fixture(t);
  const plan=await planner.createSpecification(goal,routing);
  const result=await planner.runPlan(plan.id,async actions=>{
    if (actions.some(a=>a.type==="tool_execute")) fs.appendFileSync(path.join(workspace,draft.testFile),"\n// changed");
    return true;
  },workspace,{infer:inference()});
  assert.equal(result.status,"failed");
  assert.match(store.summary("cli",plan.id),/File verification failed/);
  assert.equal(result.actions!.filter(a=>a.type==="tool_execute" && a.status==="executed").length,0);
});

test("an identical target is reused without writing or claiming a new change",async t=>{
  const {planner,store,routing,workspace}=fixture(t);
  const plan=await planner.createSpecification(goal,routing);
  const file=path.join(workspace,"pricing.mjs");
  fs.writeFileSync(file,changes[0]![1]!);
  const before=fs.statSync(file,{bigint:true}).mtimeNs;
  const approvals:string[]=[];
  const result=await planner.runPlan(plan.id,async actions=>{
    approvals.push(...actions.map(a=>a.path));return true;
  },workspace,{infer:inference()});
  assert.equal(result.status,"completed",store.summary("cli",plan.id));
  assert.equal(fs.statSync(file,{bigint:true}).mtimeNs,before);
  assert.deepEqual(approvals,["checkout.mjs","checkout.test.mjs","shell"]);
  assert.match(store.summary("cli",plan.id),/pricing\.mjs \(Verified unchanged/);
  assert.equal(store.changes("cli",plan.id).list().some(f=>f.file==="pricing.mjs"),false);
});

test("an existing-file proposal respects rejection and changes made during inference",async t=>{
  const {planner,store,routing,workspace}=fixture(t);
  const file=path.join(workspace,"pricing.mjs");
  fs.writeFileSync(file,"original");
  for(const concurrent of [false,true]){
    const plan=await planner.createSpecification(goal,routing);
    let approvals=0;
    const result=await planner.runPlan(plan.id,async actions=>{
      approvals++;
      assert.equal(actions[0]!.type,"file_modify");
      assert.equal(actions[0]!.details.before,"original");
      return false;
    },workspace,{infer:async(...args)=>{
      if(concurrent)fs.writeFileSync(file,"user edit");
      return inference()(...args);
    }});
    assert.equal(result.status,"failed");
    assert.equal(approvals,concurrent?0:1);
    assert.match(store.summary("cli",plan.id),concurrent?/changed during generation/:/Actions rejected/);
    assert.equal(fs.readFileSync(file,"utf8"),concurrent?"user edit":"original");
  }
});

test("reviewing a partially applied plan verifies hashes, skips prior writes and requires new approvals",async t=>{
  const {planner,store,routing,workspace,requests}=fixture(t);
  const plan=await planner.createSpecification(goal,routing);
  const infer=inference();
  let calls=0;
  await planner.runPlan(plan.id,async()=>true,workspace,{infer:async(...args)=>{
    if(++calls===1)return infer(...args);
    routing.record({event:"failure",model:"openrouter/free",reason:"overload"});
    routing.record({event:"paused",model:"openrouter/free",reason:"overload"});
    throw Error("Routing paused (overload)");
  }});
  assert.equal(store.inspect("cli",plan.id).status,"failed");
  const retry=new Planner(store);
  const next=new RoutingSession(routing.gateway);
  next.bindWorkspace(workspace);
  const draft=retry.retrySpecification(plan.id,next);
  assert.deepEqual(draft.specification!.reuse?.map(f=>f.path),["pricing.mjs"]);
  const approvals:string[]=[];
  const result=await retry.runPlan(draft.id,async actions=>{
    approvals.push(...actions.map(a=>a.path));return true;
  },workspace,{infer:inference(changes.slice(1))});
  assert.equal(result.status,"completed",store.summary("cli",draft.id));
  assert.deepEqual(approvals,["checkout.mjs","checkout.test.mjs","shell"]);
  assert.equal(requests.length,1);
  assert.equal(store.inspect("cli",plan.id).status,"failed");
  const stale=retry.retrySpecification(plan.id,next);
  fs.appendFileSync(path.join(workspace,"pricing.mjs"),"\n// user change");
  const stopped=await retry.runPlan(stale.id,async()=>assert.fail("unexpected approval"),workspace,
    {infer:async()=>assert.fail("unexpected inference")});
  assert.equal(stopped.status,"failed");
  assert.match(store.summary("cli",stale.id),/File changed.*pricing.mjs/);
  assert.equal(stopped.actions?.length,0);
});

test("a matching file is checked again after command approval",async t=>{
  const {planner,store,routing,workspace}=fixture(t);
  const file=path.join(workspace,"pricing.mjs");
  fs.writeFileSync(file,changes[0]![1]!);
  const plan=await planner.createSpecification(goal,routing);
  const result=await planner.runPlan(plan.id,async actions=>{
    if(actions.some(a=>a.type==="tool_execute"))fs.appendFileSync(file,"\n// changed");
    return true;
  },workspace,{infer:inference()});
  assert.equal(result.status,"failed");
  assert.match(store.summary("cli",plan.id),/File verification failed/);
  assert.equal(result.actions!.some(a=>a.type==="tool_execute" && a.status==="executed"),false);
});
