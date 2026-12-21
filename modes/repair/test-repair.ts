import test, {type TestContext} from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import {tmpdir} from "node:os";
import path from "node:path";
import {TaskStore} from "../task-store.js";
import {ModelGateway,RoutingSession} from "../../ai/model-gateway.js";
import {repairProject} from "./repair.js";
import {classify} from "./checks.js";
import {scaffold} from "../project/template.js";
import type {ProjectOptions} from "../project/create.js";

process.env.DOTENV_CONFIG_PATH=process.platform==="win32" ? "NUL" : "/dev/null";
delete process.env.KYRO_MODEL_POOL;
delete process.env.OPENROUTER_API_KEY;

const tests = `import {test} from "node:test";
import assert from "node:assert/strict";
import {add, twice} from "../dist/math.js";
test("sum",()=>assert.equal(add(3,4),7));
test("double",()=>assert.equal(twice(6),12));
`;
function fixture(t:TestContext,expression="a + b;") {
  const base=fs.mkdtempSync(path.join(tmpdir(),"kyro-repair-"));
  const root=path.join(base,"project");
  const store=new TaskStore(path.join(base,"db"));
  t.after(()=>{store.close();fs.rmSync(base,{recursive:true,force:true});});
  fs.mkdirSync(path.join(root,"src"),{recursive:true});
  fs.mkdirSync(path.join(root,"test"));
  const source=path.join(root,"src/math.ts");
  const suite=path.join(root,"test/math.test.mjs");
  fs.writeFileSync(source,"export function add(a:number,b:number) { "+expression+" }\nexport function twice(n:number) { return n*2; }\n");
  fs.writeFileSync(suite,tests);
  fs.writeFileSync(path.join(root,"package.json"),JSON.stringify({name:"math",type:"module",scripts:{test:"node --test"}}));
  fs.writeFileSync(path.join(root,"tsconfig.json"),JSON.stringify({
    compilerOptions:{target:"ES2022",module:"NodeNext",rootDir:"src",outDir:"dist",strict:true,types:[]},include:["src/**/*.ts"],
  }));
  const controller=new AbortController();
  const options:ProjectOptions={store,owner:"cli",signal:controller.signal,approve:async()=>true,offline:true};
  return {root,store,source,suite,controller,options};
}

function model(t:TestContext,edit:{file?:string;before:string;after:string}) {
  process.env.OPENROUTER_API_KEY="offline-repair-credential";
  t.after(()=>{delete process.env.OPENROUTER_API_KEY;});
  const calls:string[]=[];
  t.mock.method(globalThis,"fetch",async (_url:string,init:RequestInit)=>{
    calls.push(String(init.body));
    const content=JSON.stringify({diagnosis:"Correct arithmetic",file:"src/math.ts",...edit});
    return Response.json({id:"fixture",model:"fixture",created:1,object:"chat.completion",
      choices:[{index:0,message:{role:"assistant",content},finish_reason:"stop"}],
      usage:{prompt_tokens:85,completion_tokens:24,total_tokens:109}});
  });
  const routing=new RoutingSession(new ModelGateway({models:[
    {id:"openrouter/free",billing:"free",inputCost:0,outputCost:0,structured:true},
  ]}));
  return {calls,routing};
}

test("a real failing assertion drives an approved local implementation fix and both original tests pass",async t=>{
  const {root,source,suite,store,options}=fixture(t);
  const approvals:string[][]=[];
  options.approve=async actions=>{
    approvals.push(actions.map(a=>a.path));
    assert.ok(actions.every(a=>a.workspace===root && Object.isFrozen(a.details)));
    return true;
  };
  t.mock.method(globalThis,"fetch",async()=>assert.fail("Local diagnosis needs no network"));
  const result=await repairProject(root,options);
  assert.equal(result.repairs,1);
  assert.deepEqual(approvals,[["checks"],["src/math.ts","checks"]]);
  assert.equal(fs.readFileSync(suite,"utf8"),tests);
  assert.match(fs.readFileSync(source,"utf8"),/return\s+a \+ b/);
  assert.match(result.evidence,/2 unit tests passed/);
  const saved=store.inspect("cli",result.id);
  assert.equal(saved.status,"completed");
  assert.equal(saved.data.requests,0);
  assert.equal(saved.data.kind,"repair");
  assert.match(saved.data.steps[0]!.result!,/unit failure/);
  assert.match(saved.data.steps[1]!.description,/discards/);
  assert.ok(!fs.readdirSync(root).some(n=>n.startsWith(".kyro-check-")));
});

test("mocked SDK diagnosis gets compiler output and corrects a TypeScript type error",async t=>{
  const {root,options,store}=fixture(t,"const sum: number = String(a+b); return sum;");
  fs.writeFileSync(path.join(root,"src/warehouse.ts"),"// PRIVATE_WAREHOUSE_CONTEXT\n"+
    "// stale warehouse stock\n".repeat(4200)+"export const warehouseCapacity=100;\n");
  const {routing,calls}=model(t,{before:"String(a+b)",after:"a+b"});
  const result=await repairProject(root,{...options,routing});
  assert.match(calls[0]!,/TS2322/);
  assert.match(calls[0]!,/src\/math\.ts/);
  assert.match(calls[0]!,/test\/math\.test\.mjs/);
  assert.doesNotMatch(calls[0]!,/PRIVATE_WAREHOUSE_CONTEXT|warehouseCapacity/);
  assert.ok(Buffer.byteLength(calls[0]!)<20_000);
  assert.doesNotMatch(calls[0]!,/offline-repair-credential/);
  assert.equal(calls.length,1);
  assert.equal(store.inspect("cli",result.id).data.tokens,109);
  assert.match(result.evidence,/2 unit tests passed/);
});

test("real runtime exception is diagnosed, repaired and verified with both original tests",async t=>{
  const {root,options,suite}=fixture(t,'throw new TypeError("bad addition");');
  const {routing,calls}=model(t,{before:'throw new TypeError("bad addition");',after:"return a+b;"});
  const result=await repairProject(root,{...options,routing});
  assert.match(calls[0]!,/bad addition/);
  assert.match(calls[0]!,/runtime/);
  assert.match(result.evidence,/2 unit tests passed/);
  assert.equal(fs.readFileSync(suite,"utf8"),tests);
});

test("refuse model proposals against original tests",async t=>{
  const {root,options,suite}=fixture(t,"return a-b;");
  const {routing}=model(t,{file:"test/math.test.mjs",before:"7",after:"-1"});
  await assert.rejects(repairProject(root,{...options,routing}),/outside editable/);
  assert.equal(fs.readFileSync(suite,"utf8"),tests);
});

test("reject a proposal targeting an unrelated source outside the repair excerpts",async t=>{
  const {root,options}=fixture(t,"const sum: number = String(a+b); return sum;");
  const extra=path.join(root,"src/warehouse.ts");
  const original="export const warehouseCapacity=100;";
  fs.writeFileSync(extra,original);
  const {routing,calls}=model(t,{file:"src/warehouse.ts",before:"100",after:"99"});
  await assert.rejects(repairProject(root,{...options,routing}),/outside editable/);
  assert.equal(calls.length,1);
  assert.doesNotMatch(calls[0]!,/warehouseCapacity/);
  assert.equal(fs.readFileSync(extra,"utf8"),original);
});

test("reject stale and rejected patches before writing",async t=>{
  for (const stale of [false,true]) {
    const {root,options,source,suite}=fixture(t);
    const original=fs.readFileSync(source);
    options.approve=async actions=>{
      if (actions.length===1) return true;
      if (stale) fs.appendFileSync(suite,"// external change");
      return stale;
    };
    await assert.rejects(repairProject(root,options),stale ? /inputs changed/ : /rejected/);
    assert.deepEqual(fs.readFileSync(source),original);
  }
});

test("a newly failing test stops further corrections immediately",async t=>{
  const {root,options,suite}=fixture(t,"return a-b;");
  const {routing,calls}=model(t,{before:"return a-b; }\nexport function twice(n:number) { return n*2;",
    after:"return a+b; }\nexport function twice(n:number) { return n*3;"});
  await assert.rejects(repairProject(root,{...options,routing}),/Regression.*double/);
  assert.equal(calls.length,1);
  assert.equal(fs.readFileSync(suite,"utf8"),tests);
});

for (const capped of [false,true]) {
  test(capped ? "repair cap stops retries" : "unchanged failure stops retries",async t=>{
    const {root,options}=fixture(t,"return a-b;");
    const {routing,calls}=model(t,{before:"a-b",after:capped ? "a*b" : "a - b"});
    await assert.rejects(repairProject(root,{...options,routing,maxRepairs:capped?1:3}),capped ? /limit reached/ : /Repeated failure/);
    assert.equal(calls.length,1);
  });
}

test("request budget exhaustion blocks model access, and cancellation blocks commands",async t=>{
  const {root,options,controller}=fixture(t,"return a-b;");
  const {routing,calls}=model(t,{before:"a-b",after:"a+b"});
  routing.tokenLimit=10;
  routing.reportedTokens=10;
  await assert.rejects(repairProject(root,{...options,routing}),/token budget/);
  assert.equal(calls.length,0);
  options.approve=async()=>{controller.abort();return true;};
  await assert.rejects(repairProject(root,options),/abort/i);
});

test("local configuration correction retains strict compiler options",async t=>{
  const {root,options}=fixture(t,"return a+b;");
  const config=path.join(root,"tsconfig.json");
  const original=fs.readFileSync(config,"utf8");
  fs.writeFileSync(config,original.replace('"module":"NodeNext"','"module":"CommonJS","moduleResolution":"NodeNext"'));
  const result=await repairProject(root,options);
  assert.equal(result.repairs,1);
  assert.equal(JSON.parse(fs.readFileSync(config,"utf8")).compilerOptions.strict,true);
});

test("classifies build, runtime, configuration and dependency failures",()=>{
  assert.equal(classify("no emitted outputs","build"),"build");
  assert.equal(classify("Error: Cannot find module 'pkg'","unit"),"dependency");
  assert.equal(classify("TypeError: broken","unit"),"runtime");
  assert.equal(classify("tsconfig.json(1,2): error TS1005","build"),"configuration");
});

test("missing pinned dependencies trigger a separate approved install and real HTTP verification", {timeout:150000},async t=>{
  const {root,options,store}=fixture(t);
  const dir=path.join(root,"app");
  fs.mkdirSync(path.join(dir,"src"),{recursive:true});
  for (const [name,body] of Object.entries(scaffold({stack:"node-ts",name:"app",destination:dir}))) {
    fs.writeFileSync(path.join(dir,name),body);
  }
  let install=false;
  options.approve=async actions=>{
    if (actions.some(a=>a.details.command?.includes("npm ci --ignore-scripts"))) install=true;
    return true;
  };
  const result=await repairProject(dir,options);
  assert.ok(install);
  assert.equal(result.repairs,1);
  assert.match(result.evidence,/three HTTP/);
  assert.match(store.inspect("cli",result.id).data.steps[0]!.result!,/dependency failure/);
});

test("healthy source stays byte-identical, original dist remains untouched and no model runs",async t=>{
  const {root,source,options,store}=fixture(t,"return a+b;");
  const original=fs.readFileSync(source);
  fs.mkdirSync(path.join(root,"dist"));
  const stale=path.join(root,"dist/math.js");
  fs.writeFileSync(stale,"throw Error('stale build should never run')");
  const result=await repairProject(root,options);
  assert.equal(result.repairs,0);
  const record=store.inspect("cli",result.id);
  assert.equal(record.data.requests,0);
  assert.equal(record.data.actions.length,1);
  assert.deepEqual(fs.readFileSync(source),original);
  assert.match(fs.readFileSync(stale,"utf8"),/stale build/);
});

test("skipping a check cannot pass verification",async t=>{
  const {root,suite,options}=fixture(t);
  fs.writeFileSync(suite,tests.replace('test("sum"','test.skip("sum"'));
  await assert.rejects(repairProject(root,options),/skipped or pending/);
});

test("a forbidden test suppression never reaches mutation approval",async t=>{
  const {root,source,options}=fixture(t,"return a-b;");
  const original=fs.readFileSync(source);
  const {routing}=model(t,{before:"a-b",after:"a+b; // @ts-ignore"});
  let approvals=0;
  options.approve=async()=>{approvals++;return true;};
  await assert.rejects(repairProject(root,{...options,routing}),/test-altering correction refused/);
  assert.equal(approvals,1);
  assert.deepEqual(fs.readFileSync(source),original);
});
