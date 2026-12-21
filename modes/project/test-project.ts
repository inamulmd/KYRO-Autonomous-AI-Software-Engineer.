import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { tmpdir } from "node:os";
import { TaskStore } from "../task-store.js";
import { createProject, type ProjectOptions } from "./create.js";
import { parseProject, repository } from "./template.js";
import { destination } from "./destination.js";
import { launchAndVerify, verify } from "./runtime.js";

delete process.env.KYRO_MODEL_POOL;
process.env.DOTENV_CONFIG_PATH = process.platform==="win32" ? "NUL" : "/dev/null";

function fixture(t:TestContext) {
  const root = fs.mkdtempSync(path.join(tmpdir(),"kyro-project-"));
  const store = new TaskStore(path.join(root,"db"));
  const dir = path.join(root,"Example API");
  const request = parseProject("/new node-ts demo-api "+dir);
  const controller = new AbortController();
  const options: ProjectOptions = {
    store, owner:"cli", signal:controller.signal, offline:true,
    approve:async()=>assert.fail("Unexpected approval"),
  };
  t.after(()=>{store.close(); fs.rmSync(root,{recursive:true,force:true});});
  return {root,dir,store,controller,request,options};
}

test("external Node TypeScript app installs offline, compiles, serves expected JSON and exits", {timeout:150000}, async t=>{
  const {dir,store,request,options}=fixture(t);
  let approvals=0;
  options.approve=async actions=>{
    approvals++;
    assert.equal(fs.existsSync(dir),false);
    assert.equal(actions.length,10);
    assert.ok(actions.every(a=>a.workspace===dir && a.taskId===actions[0]!.taskId && Object.isFrozen(a.details)));
    assert.ok(actions.some(a=>a.details.command?.includes("--offline") && a.details.command.includes("--ignore-scripts")));
    assert.ok(actions.some(a=>a.path==="src/server.ts" && a.details.after?.includes("demo-api")));
    return true;
  };
  const result=await createProject(request,options);
  assert.equal(approvals,1);
  const saved=store.inspect("cli",result.id);
  assert.equal(saved.data.kind,"project");
  assert.equal(saved.status,"completed");
  assert.equal(saved.data.requests,0);
  assert.equal(saved.data.tools,10);
  assert.ok(saved.data.steps.every(s=>s.status==="completed"));
  assert.ok(saved.data.actions.every(a=>a.status==="executed" && a.userApproved));
  assert.equal(store.list("telegram:1:2").length,0);
  assert.ok(fs.existsSync(path.join(dir,"dist/server.js")));
  assert.ok(fs.existsSync(path.join(dir,"node_modules/typescript/package.json")));
  assert.match(result.evidence,/GET \/health 200/);
  const url=result.evidence.split(" ")[0]!;
  await assert.rejects(fetch(url+"/health",{signal:AbortSignal.timeout(2000)}));
  await assert.rejects(createProject(request,options),/completely empty/);
  assert.equal(approvals,1);
  await assert.rejects(launchAndVerify(dir,request.name,options.signal,"wrong-hash"),/changed before launch/);
});

test("refuse invalid destinations, nested KYRO workspaces, names, stacks and nonempty folders",async t=>{
  const {root,dir,request,options}=fixture(t);
  for (const input of ["relative",path.parse(dir).root,path.join(repository,"nested"),root+path.sep+".."+path.sep+"api"]) {
    assert.throws(()=>destination(input));
  }
  for (const name of ["bad;name","../escape","UPPER","space here"]) {
    await assert.rejects(createProject({...request,name},options),/lowercase/);
  }
  await assert.rejects(createProject({...request,stack:"unknown"},options),/Supported stack/);
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir,".hidden"),"untouched");
  await assert.rejects(createProject(request,options),/completely empty/);
  assert.equal(fs.readFileSync(path.join(dir,".hidden"),"utf8"),"untouched");
  const link=path.join(root,"link");
  fs.symlinkSync(dir,link,process.platform==="win32" ? "junction" : "dir");
  assert.throws(()=>destination(path.join(link,"nested")),/links or junctions/);
});

test("declined and cancelled approvals leave the destination untouched",async t=>{
  const {dir,controller,store,request,options}=fixture(t);
  await assert.rejects(createProject(request,{...options,approve:async()=>false}),/rejected/);
  assert.equal(fs.existsSync(dir),false);
  fs.mkdirSync(dir);
  await assert.rejects(createProject(request,{...options,approve:async()=>{controller.abort();return true;}}),/abort/i);
  assert.deepEqual(fs.readdirSync(dir),[]);
  assert.deepEqual(store.list("cli").map(r=>r.status).sort(),["cancelled","failed"]);
});

test("destination change during approval and source drift before installation fail closed",async t=>{
  const {dir,request,options,store}=fixture(t);
  fs.mkdirSync(dir);
  await assert.rejects(createProject(request,{...options,approve:async()=>{
    fs.writeFileSync(path.join(dir,"user.txt"),"keep");
    return true;
  }}),/completely empty/);
  assert.deepEqual(fs.readdirSync(dir),["user.txt"]);
  const other=dir+" other";
  await assert.rejects(createProject({...request,destination:other},{...options,approve:async()=>true,
    notify:(_,stage)=>{
      if (stage.startsWith("Install")) fs.appendFileSync(path.join(other,"src/server.ts"),"// change");
    }}),/changed since approval/);
  assert.equal(fs.existsSync(path.join(other,"node_modules")),false);
  assert.ok(store.list("cli").every(t=>t.status==="failed"));
});

test("HTTP verification rejects a 200 response for the wrong application",async t=>{
  t.mock.method(globalThis,"fetch",async()=>Response.json({name:"other",status:"ok"}));
  await assert.rejects(verify(3456,"demo-api",new AbortController().signal),/verification failed/);
});
