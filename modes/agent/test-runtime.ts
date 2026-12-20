import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { tmpdir } from "node:os";
import { TaskRun, type Call, type Infer, type RunOptions, type Approval } from "./agent.js";
import { Planner } from "../planner/planner.js";

// Isolate SDK fixtures from local routing preferences.
delete process.env.KYRO_MODEL_POOL;
process.env.DOTENV_CONFIG_PATH = process.platform === "win32" ? "NUL" : "/dev/null";

function workspace(t: TestContext) {
  const root = fs.mkdtempSync(path.join(tmpdir(), "kyro-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function call(toolName: string, input: unknown, toolCallId = "one"): Call {
  return {toolName, input, toolCallId};
}
const create = (name = "a.txt") => call("create_file", {path:name, content:"KYRO"}, name);
const yes: Approval = async () => true;
const goal = "Create a file named a.txt";
function script(...rounds: Call[][]): Infer {
  return async () => ({ text: "Done.", calls: rounds.shift() ?? [] });
}
function task(t: TestContext, infer: Infer, approve = yes, options: RunOptions = {}) {
  const root = workspace(t);
  const run = new TaskRun(goal, root, approve, {infer, ...options});
  return {root, run, start: () => run.step(goal, goal), file: path.join(root, "a.txt")};
}

test("01 read-only returns fixture data through the matching tool result", async t => {
  const root = workspace(t);
  fs.writeFileSync(path.join(root,"data.txt"), "evidence");
  const run = new TaskRun("Read data.txt", root, async () => assert.fail(), {
    readOnly:true, infer: async messages => {
      if (messages.length === 1) return { text:"", calls:[call("read_file",{path:"data.txt"})] };
      const last = messages.at(-1)!;
      assert.equal(last.role, "tool");
      assert.deepEqual(last.content, [{type:"tool-result",toolCallId:"one",toolName:"read_file",
        output:{type:"text", value:"evidence"}}]);
      return {text:"evidence",calls:[]};
    }
  });
  assert.equal(await run.step(run.goal, run.goal), "evidence");
  assert.deepEqual(fs.readdirSync(root), ["data.txt"]);
});

test("02 approved create writes exact bytes once and cannot be replayed", async t => {
  const {run, start, file} = task(t, script([create()]), async actions => {
    assert.ok(Object.isFrozen(actions[0]!.details));
    return true;
  });
  await start();
  assert.equal(fs.readFileSync(file,"utf8"), "KYRO");
  const [record] = run.tracker.getActions();
  assert.equal(record!.status, "executed");
  await assert.rejects(run.executor.executeApproved(record!.id, run.signal, 100), /transition/);
  assert.equal(run.tracker.getActions().length, 1);
});

test("03 rejection leaves no file and is terminal", async t => {
  const {run, start, file} = task(t, script([create()]), async () => false);
  await assert.rejects(start(), /rejected/);
  assert.ok(!fs.existsSync(file));
  const action = run.tracker.getActions()[0]!;
  assert.equal(action.status,"rejected");
  assert.throws(() => run.tracker.updateStatus(action.id,"approved"), /transition/);
});

test("04 same plan cannot run twice, even with concurrent requests", async () => {
  const planner = new Planner();
  const plan = planner.createPlanFromSteps(goal, [{id:"a",description:goal,dependencies:[]}]);
  let count = 0;
  const start = () => planner.executePlan(plan.id, async () => { count++; return "done"; });
  const results = await Promise.allSettled([start(),start()]);
  assert.equal(count,1);
  assert.equal(results.filter(r => r.status === "rejected").length,1);
});

test("05 late approval is ignored", async t => {
  let resolve!: (decision: boolean) => void;
  const {start, file, run} = task(t, script([create()]), () =>
    new Promise(done => {resolve = done;}), {approvalMs:10});
  await assert.rejects(start(), /Approval timed out/);
  resolve(true);
  await new Promise(done => setImmediate(done));
  assert.equal(run.tracker.getActions()[0]?.status,"expired");
  assert.ok(!fs.existsSync(file));
});

test("06 exit 7 stops the batch before a later file and records failure", async t => {
  const command = process.platform === "win32" ? "exit /b 7" : "exit 7";
  const {start, file, run} = task(t, script([call("execute_shell",{command}),create()]));
  await assert.rejects(start(), /exit code 7/);
  const actions = run.tracker.getActions();
  assert.deepEqual(actions.map(a=>a.status),["failed","cancelled"]);
  assert.equal(actions[0]?.shell?.exitCode,7);
  assert.ok(!fs.existsSync(file));
});

test("07 exclusive creation preserves a conflicting file and reports failure", async t => {
  const {start, file, run} = task(t, script([create()]), async () => {
    fs.writeFileSync(file, "user edit");
    return true;
  });
  await assert.rejects(start(), /EEXIST/);
  assert.equal(fs.readFileSync(file, "utf8"), "user edit");
  assert.equal(run.tracker.getActions()[0]?.status, "failed");
});

test("07 text alone cannot complete a Planner write", async t => {
  const planner = new Planner();
  const plan = planner.createPlanFromSteps(goal, [{id:"a",description:goal,dependencies:[]}]);
  const result = await planner.runPlan(plan.id, yes, workspace(t), {infer:script()});
  assert.equal(result.status,"failed");
  assert.match(result.steps[0]!.error!,/evidence/);
});

test("08 three approval rounds preserve tool order and evidence", async t => {
  const command = process.platform === "win32" ? "type a.txt" : "cat a.txt";
  let count = 0;
  const {run, start} = task(t, script([create(),call("execute_shell",{command})],
    [create("b.txt")],[create("c.txt")]), async () => {count++;return true;});
  await start();
  const actions = run.tracker.getActions();
  assert.equal(actions[1]!.shell?.stdout, "KYRO");
  assert.equal(count,3);
  assert.equal(actions.length,4);
  assert.ok(actions.every(a => a.evidence && a.status === "executed"));
});

test("09 cancellation while waiting prevents all subsequent calls", async t => {
  const controller = new AbortController();
  let calls = 0;
  const {start, file, run} = task(t, async () => {calls++;return {calls:[create()],text:""};},
    async () => { controller.abort(); return true; }, {signal:controller.signal});
  await assert.rejects(start(), /abort/i);
  assert.equal(calls, 1);
  assert.ok(!fs.existsSync(file));
  assert.equal(run.tracker.getActions()[0]?.status,"cancelled");
});

test("10 direct Agent and Planner approval paths produce equivalent results", async t => {
  for (const approved of [true,false]) {
    const decide = async () => approved;
    const {run, start, file} = task(t, script([create()]), decide);
    const planner = new Planner();
    const plan = planner.createPlanFromSteps(goal, [{id:"a",description:goal,dependencies:[]}]);
    const root = workspace(t);
    if (approved) await start();
    else await assert.rejects(start(),/rejected/);
    const result = await planner.runPlan(plan.id,decide,root,{infer:script([create()])});
    assert.equal(result.status,approved ? "completed" : "failed");
    assert.equal(result.actions![0]!.status,run.tracker.getActions()[0]!.status);
    assert.equal(fs.existsSync(path.join(root,"a.txt")),fs.existsSync(file));
  }
});

test("11 malformed second input rejects the whole turn before staging", async t => {
  const {start, file, run} = task(t,script([create(),call("modify_file",{path:123})]));
  await assert.rejects(start(),/invalid_type/);
  assert.equal(run.tracker.getActions().length,0);
  assert.ok(!fs.existsSync(file));
});

test("12 provider deadline stops a stalled adapter", async t => {
  const {start, file} = task(t, () => new Promise(() => {}), yes, {providerMs:10});
  await assert.rejects(start(), /Provider timed out/);
  assert.ok(!fs.existsSync(file));
});

test("read-only policy, sensitive files and escaping paths are blocked", async t => {
  for (const name of ["../outside",".ENV.local",".git/config"]) {
    const {start} = task(t,script([create(name)]),async () => assert.fail());
    await assert.rejects(start(),/workspace|excluded/i);
  }
  const {start,file} = task(t,script([create()]),yes,{readOnly:true});
  await assert.rejects(start(), /Read-only/);
  assert.ok(!fs.existsSync(file));
});

test("task budget spans turns and rejects repeated tool identifiers", async t => {
  const action = call("list_files",{path:"."});
  const {start} = task(t,script([action],[action]));
  await assert.rejects(start(),/duplicate/);
  const limited = task(t,script([action]),yes,{maxTurns:1});
  await assert.rejects(limited.start(),/budget/);
});

test("SDK stream completes a validated tool turn with no network", async t => {
  process.env.OPENROUTER_API_KEY = "offline";
  let requests = 0;
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    const event = (delta: object, finish_reason: string | null = null) =>
      "data: " + JSON.stringify({id:"mock",model:"mock",created:1,object:"chat.completion.chunk",
        choices:[{index:0,delta,finish_reason}]}) + "\n\n";
    const tool = {index:0,id:"sdk",type:"function",function:{
      name:"create_file",arguments:JSON.stringify({path:"sdk.txt",content:"test"})
    }};
    const body = ++requests === 1 ?
      event({role:"assistant",tool_calls:[tool]}) + event({},"tool_calls") :
      event({role:"assistant",content:"Verified."}) + event({},"stop");
    if (requests === 2) assert.match(String(init.body), /Verified 4 bytes/);
    return new Response(body + "data: [DONE]\n\n", {headers:{"content-type":"text/event-stream"}});
  });
  const root = workspace(t);
  const run = new TaskRun("Create a file named sdk.txt",root,yes);
  assert.equal(await run.step(run.goal,run.goal),"Verified.");
  assert.equal(requests,2);
  assert.equal(fs.readFileSync(path.join(root,"sdk.txt"),"utf8"),"test");
});

test("a changed target between staging and approval cannot be overwritten", async t => {
  const {start,file,run} = task(t, script([call("modify_file",{path:"a.txt",content:"new"})]),
    async () => { fs.writeFileSync(file,"intervening edit"); return true; });
  fs.writeFileSync(file,"original");
  await assert.rejects(start(), /changed since/);
  assert.equal(fs.readFileSync(file,"utf8"),"intervening edit");
  assert.equal(run.tracker.getActions()[0]!.status,"failed");
});

test("replacing an approved parent with a junction cannot redirect a write", async t => {
  const root = workspace(t);
  const outside = workspace(t);
  const link = path.join(root,"folder");
  const run = new TaskRun(goal, root, async () => {
    fs.symlinkSync(outside,link,process.platform === "win32" ? "junction" : "dir");
    return true;
  }, {infer:script([create("folder/a.txt")])});
  await assert.rejects(run.step(goal,goal), /Linked paths/);
  assert.deepEqual(fs.readdirSync(outside),[]);
});

test("unrelated evidence and wrong exact contents cannot verify a requested file", async t => {
  const other = task(t,script([create("unrelated.txt")]));
  await assert.rejects(other.start(), /Missing verified create/);
  const {run} = task(t,script([create()]));
  await assert.rejects(run.step(goal, goal + ' containing exactly "different"'), /contents differ/);
});

test("incomplete SDK stream never submits an action for approval", async t => {
  process.env.OPENROUTER_API_KEY = "offline";
  t.mock.method(globalThis, "fetch", async () => {
    const delta = {role:"assistant",tool_calls:[{index:0,id:"partial",type:"function",
      function:{name:"create_file",arguments:'{"path":'}}]};
    const chunk = {id:"mock",model:"mock",created:1,object:"chat.completion.chunk",
      choices:[{index:0,delta,finish_reason:"length"}]};
    return new Response("data: " + JSON.stringify(chunk) + "\n\ndata: [DONE]\n\n",
      {headers:{"content-type":"text/event-stream"}});
  });
  const root = workspace(t);
  let approvals = 0;
  const run = new TaskRun(goal,root,async () => { approvals++; return true; });
  await assert.rejects(run.step(goal,goal));
  assert.equal(approvals,0);
  assert.deepEqual(fs.readdirSync(root),[]);
});
