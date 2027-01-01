import {testSetupIssue,checkFailure} from "./acceptance.js";
import test,{type TestContext} from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import fs from "node:fs";
import {tmpdir} from "node:os";
import {spawnSync} from "node:child_process";
import {TaskStore} from "../task-store.js";
import {canRetrySpecification,Planner} from "../planner/planner.js";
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

function fixture(t:TestContext, modelDraft:Draft=draft) {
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
    const content=JSON.stringify({...modelDraft,...correction,design:modelDraft.design+" Revision "+requests.length});
    return Response.json({id:"test",model:"fixture",created:1,object:"chat.completion",
      choices:[{index:0,message:{role:"assistant",content},finish_reason:"stop"}],
      usage:{prompt_tokens:65,completion_tokens:30,total_tokens:95}});
  });
  return {planner,store,routing,requests,workspace,root};
}

test("a missing reviewed folder is an observation, then approved writes and real checks complete",async t=>{
  const folder="tic-tac-toe";
  const file=folder+"/index.html";
  const {workspace,planner,routing,store,requests}=fixture(t,{
    product:"Game board",design:"Static HTML",
    tasks:[{id:"T1",description:"Create the game board",dependencies:[],requirements:["R1"],files:[file]}],
    requirements:[{id:"R1",description:"Show a board",acceptance:"The page contains a board"}],
    testFile:folder+"/game.test.mjs",
  });
  const old=await planner.createSpecification("Create a game board",routing);
  await planner.runPlan(old.id,async()=>assert.fail(),workspace,{
    infer:async()=>{throw Error("list_files: not found: "+folder);},
  });
  const legacy=store.inspect("cli",old.id);
  assert.equal(canRetrySpecification(legacy),true);
  for(const rel of ["tic","other","../"+folder,folder+"/index.html"]){
    legacy.data.steps[0]!.error="list_files: not found: "+rel;
    assert.equal(canRetrySpecification(legacy),false);
  }
  const retry=new RoutingSession(routing.gateway);
  retry.bindWorkspace(workspace);
  const plan=planner.retrySpecification(old.id,retry);
  assert.notEqual(plan.id,old.id);
  assert.equal(plan.status,"pending");
  assert.equal(retry.requests,0);
  const calls=[
    {toolName:"list_files",input:{path:folder}},
    {toolName:"search_files",input:{root:folder,pattern:"*.html"}},
    {toolName:"analyze_codebase",input:{path:"./"+folder+"/"}},
    {toolName:"read_file",input:{path:file}},
  ].map((c,i)=>({...c,toolCallId:"probe-"+i}));
  let turn=0,approvals=0;
  const result=await planner.runPlan(plan.id,async()=>{
    if(!approvals++)assert.ok(!fs.existsSync(path.join(workspace,folder)));
    return true;
  },workspace,{infer:async messages=>{
    if(++turn===1)return {text:"",calls};
    if(turn===2){
      assert.equal(JSON.stringify(messages.at(-1)).match(/does not exist yet/g)?.length,4);
      assert.deepEqual(fs.readdirSync(workspace),[]);
    }
    const input=turn===2?{path:file,content:'<div id="board"></div>'}:
      {path:folder+"/game.test.mjs",content:`import test from "node:test";
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
test("R1 board",()=>assert.match(readFileSync(new URL("./index.html",import.meta.url),"utf8"),/board/));`};
    return {text:"",calls:[{toolName:"create_file",toolCallId:"write-"+turn,input}]};
  }});
  assert.equal(result.status,"completed",store.summary("cli",plan.id));
  assert.equal(approvals,3);
  const record=store.inspect("cli",plan.id);
  assert.ok(record.data.actions.slice(0,4).every(a=>a.type==="code_analysis" && !a.contentHash));
  assert.equal(requests.length,1);
});

test("an unrelated missing folder still stops execution and cannot trigger a plan retry",async t=>{
  const {workspace,planner,routing,store}=fixture(t);
  const plan=await planner.createSpecification(goal,routing);
  const result=await planner.runPlan(plan.id,async()=>assert.fail(),workspace,{infer:async()=>({text:"",
    calls:[{toolName:"list_files",input:{path:"other"},toolCallId:"other"}]})});
  assert.equal(result.steps.find(step=>step.status==="failed")?.error,"list_files: not found: other");
  assert.equal(canRetrySpecification(store.inspect("cli",plan.id)),false);
  assert.deepEqual(fs.readdirSync(workspace),[]);
});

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

test("a broken browser test gets one correction before any test approval",async t=>{
  const {planner,routing,workspace}=fixture(t);
  const plan=await planner.createSpecification(goal,routing);
  const broken="const {describe,it}=require('node:test');\nconst {JSDOM}=require('kyro-absent-dom');\ndescribe('game',()=>{\n beforeEach(()=>{});\n it('R1 board',()=>{});\n});";
  const issue=testSetupIssue(workspace,draft.testFile,broken)!;
  assert.match(issue,/kyro-absent-dom/);
  assert.match(issue,/beforeEach/);
  assert.match(issue,/top-level/);
  const real=inference();
  let attempt=0;
  const seen:string[]=[];
  const result=await planner.runPlan(plan.id,async actions=>{
    for(const a of actions)seen.push(a.path);
    return true;
  },workspace,{infer:async (messages,tools,signal)=>{
    if(++attempt===3)return {text:"",calls:[{toolName:"create_file",toolCallId:"invalid",input:{path:draft.testFile,content:broken}}]};
    if(attempt===4){
      assert.match(JSON.stringify(messages),/Missing test dependency/);
      assert.doesNotMatch(JSON.stringify(messages),/JSDOM/);
      assert.ok(!fs.existsSync(path.join(workspace,draft.testFile)));
    }
    return real(messages,tools,signal);
  }});
  assert.equal(result.status,"completed",result.steps.find(step=>step.error)?.error ?? "Expected completed plan");
  assert.equal(attempt,4);
  assert.deepEqual(seen,["pricing.mjs","checkout.mjs",draft.testFile,"shell"]);
  assert.equal(fs.readFileSync(path.join(workspace,draft.testFile),"utf8"),checks);
});

test("invalid tests stop before writing or running code when correction fails",async t=>{
  const {planner,routing,workspace,store}=fixture(t);
  const plan=await planner.createSpecification(goal,routing);
  const real=inference();
  let count=0;
  const result=await planner.runPlan(plan.id,async()=>true,workspace,{infer:async (msgs,tools,signal)=>{
    if(++count<=2)return real(msgs,tools,signal);
    return {text:"",calls:[{toolName:"create_file",toolCallId:"attempt"+count,input:{path:draft.testFile,
      content:"import {JSDOM} from 'kyro-absent-dom';"}}]};
  }});
  assert.equal(count,4);
  assert.equal(result.status,"failed");
  assert.match(result.steps.find(s=>s.id==="TESTS")!.error!,/Missing test dependency kyro-absent-dom/);
  assert.ok(canRetrySpecification(store.inspect("cli",plan.id)));
  assert.ok(!fs.existsSync(path.join(workspace,draft.testFile)));
  assert.equal(result.steps.at(-1)?.status,"skipped");
});

test("CHECK reports a missing import from actual Node output without copying the stack",t=>{
  const {workspace}=fixture(t);
  const file=path.join(workspace,"board.test.cjs");
  fs.writeFileSync(file,"require('kyro-absent-dom')");
  // The outer node:test process marks its children so recursive test runners skip execution.
  const env={...process.env};
  delete env.NODE_TEST_CONTEXT;
  const run=spawnSync(process.execPath,["--test","--test-reporter=tap","board.test.cjs"],{cwd:workspace,encoding:"utf8",env});
  assert.equal(run.status,1);
  const failure=checkFailure({command:"test",stdout:run.stdout,stderr:run.stderr,exitCode:run.status})!;
  assert.match(failure,/Missing dependency kyro-absent-dom/);
  assert.doesNotMatch(failure,/Require stack|node:internal/);
});

test("a reviewed feature cannot simulate deletion by emptying an existing file",async t=>{
  const {planner,routing,workspace}=fixture(t);
  const file=path.join(workspace,"pricing.mjs");
  fs.writeFileSync(file,"export const price = 12;");
  const plan=await planner.createSpecification(goal,routing);
  const result=await planner.runPlan(plan.id,async()=>assert.fail("no approval should be offered"),workspace,{
    infer:inference([["pricing.mjs","  \n"]])});
  assert.equal(result.status,"failed");
  assert.match(result.steps.find(step=>step.id==="T1")!.error!,/empty overwrite/);
  assert.equal(fs.readFileSync(file,"utf8"),"export const price = 12;");
  assert.deepEqual(fs.readdirSync(workspace),["pricing.mjs"]);
});

test("a syntax error is corrected before approval and actual source is supplied to the tests",async t=>{
  const {planner,routing,workspace}=fixture(t);
  const plan=await planner.createSpecification(goal,routing);
  let n=0;
  const real=inference();
  const result=await planner.runPlan(plan.id,async actions=>{
    assert.ok(actions.every(a=>a.details.after!=="export const price = ;"));
    return true;
  },workspace,{infer:async(messages,tools,signal)=>{
    n++;
    if(n===1)return {text:"",calls:[{toolName:"create_file",toolCallId:"syntax",input:{path:"pricing.mjs",content:"export const price = ;"}}]};
    if(n===2)assert.match(JSON.stringify(messages),/Syntax error in pricing.mjs/);
    if(n===4)assert.match(JSON.stringify(messages),/Actual implementation excerpts.*Math.round.*checkout/s);
    return real(messages,tools,signal);
  }});
  assert.equal(result.status,"completed",result.steps.find(s=>s.error)?.error ?? "Expected corrected implementation");
  assert.equal(n,4);
});

test("CLI tests cannot silently depend on missing named exports or start an interactive prompt",async t=>{
  const {testQualityIssue}=await import("./quality.js");
  const source="const rl = require('readline').createInterface({input:process.stdin}); let board=[]; function printBoard(){}; rl.question('?',printBoard);";
  const tests="const {test}=require('node:test');const game=require('./index.js');const {board,printBoard,checkWinner}=game;test('R1 display',()=>console.log(board.length));";
  const issue=testQualityIssue("game.test.js",tests,[{id:"R1"}],new Map([["index.js",source]]));
  assert.match(issue!,/board, printBoard, checkWinner.*no visible exports.*wait for input/);
  const result=checkFailure({command:"node",exitCode:1,stderr:"",stdout:
    "not ok 1 - R1 display\n  location: '/tmp/private/game.test.js:29:1'\n  error: \"Cannot read properties of undefined (reading 'length')\"\n  stack: private-trace"});
  assert.match(result!,/TypeError.*length.*undefined.*game.test.js:29/);
  assert.doesNotMatch(result!,/private/);
});

for(const mode of ["pass","reject","wrong","tamper","unchanged","edit-tests","cancel"] as const){
  test("bounded automatic repair with original checks: "+mode,async t=>{
    const {planner,routing,workspace,store}=fixture(t);
    const plan=await planner.createSpecification(goal,routing);
    const initial=inference(changes.map(pair=>pair.map(text=>text.replace("0.9","0.5"))));
    const controller=new AbortController();
    let n=0,checksRun=0;
    const testPath=path.join(workspace,draft.testFile);
    const result=await planner.runPlan(plan.id,async actions=>{
      if(actions[0]?.type==="tool_execute"){
        checksRun++;
        assert.equal(actions[0].details.command,"node --test --test-reporter=tap checkout.test.mjs");
        if(checksRun===2 && mode==="tamper")fs.appendFileSync(testPath,"\n// outside edit");
      }
      if(actions[0]?.stepId==="REPAIR"){
        assert.equal(actions[0].path,"pricing.mjs");
        if(mode==="cancel")controller.abort();
        return mode!=="reject";
      }
      return true;
    },workspace,{repairAcceptance:true,signal:controller.signal,infer:async(messages,tools,signal)=>{
      if(++n<=3)return initial(messages,tools,signal);
      assert.equal(n,4);
      assert.match(JSON.stringify(messages),/Expected 900, received 500.*R1 discount.*Locked tests.*checkout\(1000\)/s);
      const content=changes[0]![1]!.replace("0.9",mode==="wrong"?"0.4":mode==="unchanged"?"0.5":"0.9");
      return {text:"",calls:[{toolName:"modify_file",toolCallId:"repair",input:{
        path:mode==="edit-tests"?draft.testFile:"pricing.mjs",content}}]};
    }});
    const error=result.steps.at(-1)?.error ?? "";
    assert.equal(n,4,error);
    assert.equal(result.status,mode==="pass"?"completed":mode==="cancel"?"cancelled":"failed",error);
    assert.equal(checksRun,["pass","wrong","tamper"].includes(mode)?2:1,error);
    const saved=store.inspect("cli",plan.id).data;
    const commands=saved.actions.filter(a=>a.type==="tool_execute");
    assert.equal(commands[0]?.status,"failed");
    if(mode==="pass"){
      assert.equal(commands[1]?.status,"executed");
      assert.match(saved.steps.at(-1)?.result ?? "",/2 passing Node tests.*one repair/);
      assert.equal(store.changes("cli",plan.id).list().find(f=>f.file==="pricing.mjs")?.blocked,false);
    }
    if(mode==="tamper"){
      assert.equal(commands[1]?.status,"rejected");
      assert.match(error,/File verification failed/);
    }
    if(mode==="wrong")assert.match(error,/Recheck failed.*Expected 900, received 400/);
    if(mode==="unchanged")assert.match(error,/no implementation change/);
    if(mode!=="tamper")assert.equal(fs.readFileSync(testPath,"utf8"),checks);
  });
}

test("CLI checks are corrected before approval and run the executable with bounded input",async t=>{
  const {planner,workspace,routing}=fixture(t,{
    product:"Terminal counter",design:"Read a line and print its length",
    requirements:[{id:"R1",description:"Count characters",acceptance:"Entering abc prints 3"}],
    tasks:[{id:"T1",requirements:["R1"],description:"Implement CLI",files:["index.js"],dependencies:[]}],
    testFile:"cli.test.cjs",
  });
  const plan=await planner.createSpecification("Build a CLI counter",routing);
  const cli="const rl=require('node:readline').createInterface({input:process.stdin,output:process.stdout});rl.question('Input: ',s=>{console.log(s.length);rl.close()});";
  const prefix="const test=require('node:test'),assert=require('node:assert/strict');";
  const invalid=prefix+"const cli=require('./index.js');const {count}=cli;test('R1 length',()=>assert.equal(count('abc'),3));";
  const valid=prefix+"test('R1 length',()=>{const r=require('node:child_process').spawnSync(process.execPath,['index.js'],{input:'abc\\n',timeout:3000,encoding:'utf8'});assert.equal(r.status,0);assert.equal(r.stdout.trim(),'Input: 3')});";
  const files=[["index.js",cli],["cli.test.cjs",invalid],["cli.test.cjs",valid]];
  let n=0;
  const seen:string[]=[];
  const run=await planner.runPlan(plan.id,async actions=>{
    seen.push(...actions.map(a=>a.path));
    assert.ok(!actions.some(a=>a.details.after===invalid));
    return true;
  },workspace,{repairAcceptance:true,infer:async messages=>{
    if(n===2)assert.match(JSON.stringify(messages),/no visible exports.*CLI may wait for input/s);
    const [file,content]=files[n++]!;
    return {text:"",calls:[{toolCallId:"cli"+n,toolName:"create_file",input:{path:file,content}}]};
  }});
  assert.equal(run.status,"completed",run.steps.find(s=>s.error)?.error ?? "CLI verification");
  assert.deepEqual(seen,["index.js","cli.test.cjs","shell"]);
  assert.equal(fs.readFileSync(path.join(workspace,"cli.test.cjs"),"utf8"),valid);
});

test("generated checks detect missing literal exports, skipped coverage and trivial assertions",async()=>{
  const {testQualityIssue}=await import("./quality.js");
  const source=new Map([["counter.cjs","module.exports={count: s=>s.length};"]]);
  const check=(body:string)=>testQualityIssue("counter.test.cjs","const test=require('node:test');"+body,[{id:"R1"}],source);
  assert.match(check("const {size}=require('./counter.cjs');test('R1 size',()=>assert.equal(size('a'),1));")!,/missing exports.*size/);
  assert.match(check("test('R2 size',()=>assert.ok(size('a')));")!,/Missing labeled tests for R1/);
  assert.match(check("test.skip('R1 size',()=>{});")!,/skip/);
  assert.match(check("test('R1 size',()=>assert.ok(true));")!,/constant true/);
  assert.equal(check("const {count}=require('./counter.cjs');test('R1 size',()=>assert.equal(count('a'),1));"),undefined);
});

test("a saved failure reading a later target can be reviewed and retried without replanning",async t=>{
  const {workspace,planner,routing,store,requests}=fixture(t);
  const old=await planner.createSpecification(goal,routing);
  await planner.runPlan(old.id,async()=>assert.fail(),workspace,{
    infer:async()=>{throw Error("File not found: checkout.mjs");},
  });
  const record=store.inspect("cli",old.id);
  assert.equal(record.data.steps.find(s=>s.id==="T1")?.status,"failed");
  assert.equal(canRetrySpecification(record),true);
  const failed=record.data.steps.find(s=>s.id==="T1")!;
  for(const file of ["checkout.test.mjs","./checkout.mjs","outside.js","../checkout.mjs","checkout.mjs.bak"]){
    failed.error="File not found: "+file;
    assert.equal(canRetrySpecification(record),["checkout.test.mjs","./checkout.mjs"].includes(file));
  }
  const fresh=new RoutingSession(routing.gateway);
  fresh.bindWorkspace(workspace);
  const plan=planner.retrySpecification(old.id,fresh);
  assert.equal(requests.length,1);
  assert.equal(fresh.requests,0);
  let decisions=0;
  const generate=inference();
  const result=await planner.runPlan(plan.id,async()=>{decisions++;return true;},workspace,{
    infer:async(messages,tools,signal)=>{
      if(!decisions && messages.length===1)return {text:"",calls:[
        {toolName:"read_file",toolCallId:"future",input:{path:"checkout.mjs"}},
        {toolName:"read_file",toolCallId:"tests",input:{path:"checkout.test.mjs"}},
      ]};
      if(!decisions){
        assert.equal(JSON.stringify(messages.at(-1)).match(/does not exist yet/g)?.length,2);
        assert.deepEqual(fs.readdirSync(workspace),[]);
      }
      if(decisions===1)assert.match(JSON.stringify(messages),/Completed dependency excerpts.*Math.round/);
      return generate(messages.slice(0,1),tools,signal);
    },
  });
  assert.equal(result.status,"completed",store.summary("cli",plan.id));
  assert.equal(decisions,4);
  assert.equal(store.inspect("cli",old.id).status,"failed");
  assert.ok(result.actions!.slice(0,2).every(a=>a.type==="code_analysis" && !a.contentHash && !a.userApproved));
});

test("probing a future file never permits writing it early or completing the current step",async t=>{
  const {workspace,planner,routing}=fixture(t);
  const plan=await planner.createSpecification(goal,routing);
  const result=await planner.runPlan(plan.id,async()=>assert.fail(),workspace,{
    infer:async messages=>({text:"",calls:[messages.length===1 ?
      {toolName:"read_file",toolCallId:"probe",input:{path:"checkout.mjs"}}:
      {toolName:"create_file",toolCallId:"early",input:{path:"checkout.mjs",content:"export const wrong=true;"}}]}),
  });
  assert.equal(result.status,"failed");
  assert.match(result.steps.find(s=>s.id==="T1")?.error ?? "",/outside reviewed targets/);
  assert.deepEqual(fs.readdirSync(workspace),[]);
});

test("correct missing ESM imports in implementation and tests before any broken write is approved",async t=>{
  const {workspace,planner,routing,store}=fixture(t);
  const plan=await planner.createSpecification(goal,routing);
  const wrongSource=changes[1]![1]!.replace("{price}", "{calculate as price}");
  const wrongTests=checks.replace("{checkout}", "checkout");
  const proposals=[changes[0]!,["checkout.mjs",wrongSource],changes[1]!,
    ["checkout.test.mjs",wrongTests],changes[2]!];
  let i=0;
  const reviews:string[]=[];
  const result=await planner.runPlan(plan.id,async actions=>{
    for(const action of actions){
      assert.notEqual(action.details.after,wrongSource);
      assert.notEqual(action.details.after,wrongTests);
      reviews.push(action.path);
    }
    return true;
  },workspace,{infer:async messages=>{
    if(i===2)assert.match(JSON.stringify(messages),/imports calculate from pricing.mjs/);
    if(i===4)assert.match(JSON.stringify(messages),/imports default from checkout.mjs/);
    const [file,content]=proposals[i++]!;
    return {text:"",calls:[{toolName:"create_file",toolCallId:"proposal-"+i,input:{path:file,content}}]};
  }});
  assert.equal(result.status,"completed",store.summary("cli",plan.id));
  assert.equal(i,5);
  assert.deepEqual(reviews,["pricing.mjs","checkout.mjs","checkout.test.mjs","shell"]);
});

test("ESM checks respect aliases, defaults and unknown exports",async()=>{
  const {importIssue}=await import("./quality.js");
  const check=(source:string)=>importIssue("test/run.mjs",'import run, {load as read} from "../task.mjs";',
    new Map([["task.mjs",source]]));
  assert.equal(check('const read=()=>true; export {read as load}; export default read;'),undefined);
  assert.equal(check('export * from "./other.mjs"; export default ()=>true;'),undefined);
  assert.equal(check('export const {load}=obj; export default ()=>true;'),undefined);
  assert.match(check('export default ()=>true;')!,/imports load/);
  assert.match(check('export const load=()=>true;')!,/imports default/);
});

test("a noncanonical path cannot redirect an approved write through a parent folder",async t=>{
  const {workspace,planner,routing}=fixture(t);
  const plan=await planner.createSpecification(goal,routing);
  const result=await planner.runPlan(plan.id,async()=>assert.fail(),workspace,{infer:async()=>({text:"",calls:[
    {toolName:"create_file",toolCallId:"bad",input:{path:"src/../pricing.mjs",content:"export const price=1;"}},
  ]})});
  assert.match(result.steps.find(s=>s.id==="T1")?.error ?? "",/outside reviewed targets/);
  assert.deepEqual(fs.readdirSync(workspace),[]);
});
