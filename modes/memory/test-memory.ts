import test, {type TestContext} from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import {tmpdir} from "node:os";
import {spawnSync} from "node:child_process";
import {DatabaseSync} from "node:sqlite";
import {TaskStore} from "../task-store.js";
import {ProjectMemory,categories} from "./store.js";
import {memoryCommand} from "./commands.js";

function fixture(t:TestContext) {
  const root=fs.mkdtempSync(path.join(tmpdir(),"kyro-memory-"));
  const a=path.join(root,"first","app"), b=path.join(root,"second","app");
  for (const file of [a,b]) fs.mkdirSync(file,{recursive:true});
  const directory=path.join(root,"state");
  const store=new TaskStore(directory);
  t.after(()=>{store.close();fs.rmSync(root,{recursive:true,force:true});});
  const send=(query:string,workspace=a,owner="cli")=>memoryCommand(store.memory,owner,workspace,query);
  return {root,a,b,directory,store,memory:store.memory,send};
}

test("a separate KYRO process restores relevant decisions only for the same workspace and owner",t=>{
  const {a,b,directory}=fixture(t);
  const child=spawnSync(process.execPath,["--import","tsx","--input-type=module","-e",`
    import {TaskStore} from "./modes/task-store.ts";
    import {memoryCommand} from "./modes/memory/commands.ts";
    const [directory,a,b]=process.argv.slice(1);
    const store=new TaskStore(directory);
    memoryCommand(store.memory,"cli",a,"add decision Queue invoice delivery using an outbox");
    memoryCommand(store.memory,"cli",a,"add decision Cache thumbnails in the gallery");
    memoryCommand(store.memory,"cli",a,"add session Debug invoice transient issue");
    memoryCommand(store.memory,"cli",b,"add decision Send invoice immediately");
    memoryCommand(store.memory,"telegram:1:2",a,"add decision Print invoice privately");
    store.close();
  `,directory,a,b],{windowsHide:true,timeout:30000,encoding:"utf8"});
  assert.equal(child.status,0,child.stderr || child.error?.message || "Unexpected process exit");
  const restarted=new TaskStore(directory);
  try {
    const memory=restarted.memory;
    const send=(query:string,workspace=a,owner="cli")=>memoryCommand(memory,owner,workspace,query);
    const query="Change invoice delivery";
    assert.match(memory.context("cli",a,query),/outbox/);
    assert.doesNotMatch(memory.context("cli",a,query),/gallery|transient|immediately|privately/);
    assert.match(send("find invoice",b),/immediately/);
    assert.doesNotMatch(send("list",b),/outbox/);
    assert.equal(send("list",a,"telegram:1:3"),"No memory in this workspace.");
    assert.equal(memory.list("cli",a).length,2);
    assert.match(send("find invoice",a,"telegram:1:2"),/privately/);
    assert.ok(!fs.readFileSync(path.join(directory,"tasks.sqlite")).includes("transient issue"));
  } finally { restarted.close(); }
});

test("all seven categories support inspection, edit, invalidation and deletion",t=>{
  const {memory,a,b,send}=fixture(t);
  for (const kind of categories) {
    const saved=send("add "+kind+" Invoice rounding uses cents");
    const id=saved.split(" ")[1]!;
    assert.match(send("show "+id),/Source cli user.*created/);
    assert.equal(memory.list("cli",a)[0]!.category,kind);
    assert.throws(()=>send("edit "+id+" overwritten",b),/unavailable/);
    assert.throws(()=>send("delete "+id,a,"telegram:42:23"),/unavailable/);
    assert.throws(()=>send("show "+id,b),/unavailable/);
    send("expire "+id);
    assert.match(send("list"),/stale/);
    assert.equal(memory.context("cli",a,"invoice"),"");
    assert.equal(send("find cents"),"No active matches.");
    send("edit "+id+" Store amounts in pennies");
    assert.match(send("find pennies"),/active/);
    send("delete "+id);
    assert.equal(memory.list("cli",a).length,0);
  }
  assert.throws(()=>send("add unknown note"),/category/);
  assert.throws(()=>send("add decision demo","relative"),/absolute/);
});

test("automatic expiry excludes stale records until the owner reviews and edits them",t=>{
  const {a}=fixture(t);
  const db=new DatabaseSync(":memory:");
  t.after(()=>db.close());
  let now=1000;
  const memory=new ProjectMemory(db,()=>now);
  const failure=memory.add("cli",a,"failure","Timeout during delivery");
  memory.add("cli",a,"decision","Batch delivery");
  memory.add("cli",a,"session","Review delivery");
  now+=14*86_400_000;
  const context=memory.context("cli",a,"delivery");
  assert.doesNotMatch(context,/Timeout/);
  assert.match(context,/Batch/);
  now+=76*86_400_000;
  assert.deepEqual(memory.find("cli",a,"delivery").map(e=>e.category),["session"]);
  memory.change("cli",a,failure,"edit","Investigate delivery retry");
  assert.match(memory.context("cli",a,"delivery"),/retry/);
  assert.equal(memory.list("cli",a)[0]!.created,1000);
});

test("a replaced workspace cannot inherit memory and aliases of one workspace share its scope",t=>{
  const {a,root,memory,send}=fixture(t);
  send("add decision Store invoices offline");
  const link=path.join(root,"alias");
  fs.symlinkSync(a,link,process.platform==="win32" ? "junction" : "dir");
  assert.match(send("list",link),/offline/);
  fs.renameSync(a,path.join(root,"old"));
  assert.equal(memory.context("cli",a,"invoices"),"");
  fs.mkdirSync(a);
  assert.equal(send("list"),"No memory in this workspace.");
});

test("reject credential-shaped notes on create and edit without echoing them or storing them in SQLite",t=>{
  const {memory,a,directory}=fixture(t);
  process.env.GROQ_API_KEY="fake-memory-credential";
  t.after(()=>{delete process.env.GROQ_API_KEY;});
  const id=memory.add("cli",a,"decision","Keep a clean history");
  for (const unsafe of ["fake-memory-credential","Bearer dummyvalue","github_pat_dummyvalue",
    "password=hidden","pwd=unsafe","ftp://demo:unsafe@host","secret_key:unsafe","postgres://name:unsafe@host","ghp_dummykey","-----BEGIN PRIVATE KEY-----",
    "123456789:dummytelegramkey","secret: unsafe","api_key = unsafe","one\ntwo","xyz".repeat(20)]) {
    for (const attempt of [()=>memory.add("cli",a,"session",unsafe),()=>memory.add("cli",a,"decision",unsafe),
      ()=>memory.change("cli",a,id,"edit",unsafe)]) {
      assert.throws(attempt,(err:Error)=>err.message.includes("without credentials") && !err.message.includes(unsafe));
    }
    assert.ok(!fs.readFileSync(path.join(directory,"tasks.sqlite")).includes(unsafe));
  }
  assert.equal(memory.list("cli",a)[0]!.body,"Keep a clean history");
  process.env.GROQ_API_KEY="a clean history";
  assert.equal(memory.list("cli",a)[0]!.body,"[withheld]");
  assert.equal(memory.context("cli",a,"history"),"");
});

test("context favors relevant entries, applies scoped preferences and respects the UTF-8 limit",t=>{
  const {a,b,memory,send}=fixture(t);
  send("add preference Prefer short examples");
  send("add instruction Preserve public interfaces");
  send("add solution Regenerate thumbnails after upload");
  assert.match(memory.context("cli",a,"invoice"),/short examples/);
  assert.match(memory.context("cli",a,"invoice"),/public interfaces/);
  assert.doesNotMatch(memory.context("cli",a,"invoice"),/thumbnails/);
  assert.equal(memory.context("cli",b,"invoice"),"");
  for (let i=0;i<12;i++) send("add decision Invoice delivery "+i+" "+"\u20ac".repeat(120));
  const context=memory.context("cli",a,"Invoice delivery");
  assert.ok(Buffer.byteLength(context)<=1500);
  assert.match(context,/Invoice delivery/);
  assert.ok(context.split("\n").length<=5);
  assert.match(send("list 2"),/Page 2 of 2/);
  assert.equal(memory.context("cli",a,"Invoice delivery"),context);
});
