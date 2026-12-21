import test,{type TestContext} from "node:test";
import assert from "node:assert/strict";
import {execFileSync} from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import {tmpdir} from "node:os";
import {Planner} from "../planner/planner.js";
import {TaskStore} from "../task-store.js";
import type {Approval,Call} from "../agent/agent.js";
import {GitRepository} from "./repository.js";
import {reviewActions} from "./review.js";

delete process.env.KYRO_MODEL_POOL;
process.env.DOTENV_CONFIG_PATH=process.platform==="win32" ? "NUL" : "/dev/null";
const yes=async()=>true;
const signal=new AbortController().signal;
const file="cart totals.txt";
const before="User staged line\nUser unstaged line\r\n";
const after=before+"Agent addition\n";
const change=(name:string,content:string):Call=>({toolCallId:name,toolName:"modify_file",input:{path:name,content}});
const add=(name:string):Call=>({toolCallId:name,toolName:"create_file",input:{path:name,content:"Agent created\n"}});
const remove=(name:string):Call=>({toolCallId:name,toolName:"delete_file",input:{path:name}});

function fixture(t:TestContext) {
  const base=fs.mkdtempSync(path.join(tmpdir(),"kyro-git-"));
  const root=path.join(base,"sample app"),state=path.join(base,"db");
  fs.mkdirSync(root);
  const git=(...args:string[])=>execFileSync("git",["-c","core.autocrlf=false","-c","user.name=KYRO Fixture",
    "-c","user.email=test@example.invalid","-c","commit.gpgSign=false",...args],{
    cwd:root,windowsHide:true,timeout:15000,encoding:"utf8",env:{
      ...Object.fromEntries(Object.entries(process.env).filter(([k])=>!/^GIT_/i.test(k))),
      GIT_CONFIG_NOSYSTEM:"1",GIT_CONFIG_GLOBAL:process.platform==="win32" ? "NUL" : "/dev/null",
    },
  });
  const write=(name:string,body:string)=>fs.writeFileSync(path.join(root,name),body);
  const read=(name:string)=>fs.readFileSync(path.join(root,name),"utf8");
  let store=new TaskStore(state);
  t.after(()=>{store.close();fs.rmSync(base,{recursive:true,force:true});});
  git("init","-q","-b","main");
  git("config","core.autocrlf","false");
  write(file,"Original\n");
  write("old.txt","Keep this baseline\n");
  git("add","--",file,"old.txt");
  git("commit","-qm","Fixture baseline");
  write(file,"User staged line\n");
  git("add","--",file);
  write(file,before);
  write("draft.txt","Unrelated work\n");
  const run=async (calls:Call[],approve:Approval=yes,more:Call[]=[] )=>{
    const planner=new Planner(store);
    const plan=planner.createPlanFromSteps("Update cart totals",[{id:"one",description:"Update cart totals",dependencies:[]}]);
    const turns=[calls,more];
    return planner.runPlan(plan.id,approve,root,{infer:async()=>({text:"File changes verified",calls:turns.shift() ?? []})});
  };
  return {root,base,git,read,write,run,repo:new GitRepository(root),get store(){return store;},
    reopen:()=>{store.close();store=new TaskStore(state);}};
}

test("review and undo a multi-file Agent run after restart without changing pre-existing Git work",async t=>{
  const f=fixture(t);
  const staged=f.git("ls-files","--stage");
  const start=f.git("status","--porcelain=v1","-z");
  const diff=f.repo.diff(file);
  assert.match(diff,/Staged[\s\S]*\+User staged line/);
  assert.match(diff,/Working tree[\s\S]*\+User unstaged line/);
  assert.match(f.repo.diff("draft.txt"),/\+Unrelated work/);
  assert.match(f.repo.status().summary,/MM cart totals.txt/);
  let preview="";
  const result=await f.run([change(file,after),add("invoice.txt"),remove("old.txt")],async actions=>{
    preview=reviewActions(actions);
    return true;
  });
  assert.equal(result.status,"completed",result.steps[0]!.error ?? "");
  assert.match(preview,/\+Agent addition/);
  assert.match(preview,/-Keep this baseline/);
  assert.equal(f.read(file),after);
  assert.ok(!fs.existsSync(path.join(f.root,"old.txt")));
  f.reopen();
  assert.throws(()=>f.store.changes("telegram:42:9",result.id),/unavailable/);
  const review=f.store.changes("cli",result.id);
  assert.match(review.summary(),/Suggested commit message/);
  const changes=review.diff(file);
  assert.match(changes,/\+Agent addition/);
  assert.doesNotMatch(changes,/\+User (un)?staged/);
  assert.match(review.diff("invoice.txt"),/\+Agent created/);
  assert.deepEqual(await review.rollback([file],async()=>false,signal),[]);
  assert.equal(f.read(file),after);
  const restored=await review.rollback([file,"invoice.txt","old.txt"],async reverse=>{
    assert.match(reverse,/-Agent addition/);
    assert.match(reverse,/\+Keep this baseline/);
    return true;
  },signal);
  assert.equal(restored.length,3);
  assert.equal(f.read(file),before);
  assert.equal(f.read("old.txt"),"Keep this baseline\n");
  assert.equal(f.read("draft.txt"),"Unrelated work\n");
  assert.equal(f.git("status","--porcelain=v1","-z"),start);
  assert.equal(f.git("ls-files","--stage"),staged);
  assert.deepEqual(f.store.changes("cli",result.id).list(),[]);
});

test("per-file selection applies only chosen operations and stops the task",async t=>{
  const f=fixture(t);
  const approve:Approval=async()=>assert.fail("Expected a file selection");
  approve.selectFiles=async actions=>[actions[1]!.id];
  const result=await f.run([change(file,after),add("selected.txt"),remove("old.txt")],approve);
  assert.equal(result.status,"failed");
  assert.match(result.steps[0]!.error!,/selected files only/);
  assert.deepEqual(result.actions!.map(a=>a.status),["rejected","executed","rejected"]);
  assert.equal(f.read(file),before);
  assert.equal(f.read("selected.txt"),"Agent created\n");
  assert.equal(f.read("old.txt"),"Keep this baseline\n");
  assert.deepEqual(f.store.changes("cli",result.id).list().map(c=>c.file),["selected.txt"]);
});

test("post-task edits block the entire selected rollback before any file is touched",async t=>{
  const f=fixture(t);
  const result=await f.run([add("first.txt"),change(file,after)]);
  const review=f.store.changes("cli",result.id);
  const later="Manual changes after KYRO\n";
  await assert.rejects(review.rollback(["first.txt",file],async()=>{
    f.write(file,later);
    return true;
  },signal),/changed after KYRO/);
  assert.equal(f.read("first.txt"),"Agent created\n");
  assert.equal(f.read(file),later);
  assert.ok(review.list().find(c=>c.file===file)!.blocked);
  await review.rollback(["first.txt"],yes,signal);
  assert.equal(f.read(file),later);
  assert.ok(!fs.existsSync(path.join(f.root,"first.txt")));
});

test("repeated changes restore the first observed content and reject intervening human edits",async t=>{
  const f=fixture(t);
  const final={...change(file,"Second agent edit\n"),toolCallId:"second"};
  const result=await f.run([change(file,after)],yes,[final]);
  const review=f.store.changes("cli",result.id);
  assert.equal(review.list().length,1);
  await review.rollback([file],yes,signal);
  assert.equal(f.read(file),before);
  const planner=new Planner(f.store);
  const plan=planner.createPlanFromSteps("Update cart",[{id:"only",description:"Update cart",dependencies:[]}]);
  let turn=0;
  const interrupted=await planner.runPlan(plan.id,yes,f.root,{infer:async()=>{
    if (++turn===2) f.write(file,"A human edit between writes");
    return {text:"Done",calls:turn===1 ? [change(file,after)] : turn===2 ? [final] : []};
  }});
  const conflict=f.store.changes("cli",interrupted.id);
  assert.equal(conflict.list()[0]!.blocked,true);
  await assert.rejects(conflict.rollback([file],yes,signal),/conflict/);
  assert.equal(f.read(file),"Second agent edit\n");
});

test("local branches and isolated worktrees require approval and preserve a dirty checkout",async t=>{
  const f=fixture(t);
  const branch="feature/discounts";
  const dest=path.join(f.base,"review copy");
  assert.equal(await f.repo.createBranch("declined",async()=>false),false);
  assert.doesNotMatch(f.repo.branches(),/declined/);
  await assert.rejects(f.repo.createBranch("--invalid",yes),/Invalid/);
  await assert.rejects(f.repo.createBranch("existing",yes,f.root),/unused sibling/);
  await f.repo.createBranch("review",yes);
  assert.match(f.repo.branches(),/review/);
  assert.ok(await f.repo.createBranch(branch,async message=>message.includes(dest),dest));
  assert.match(f.repo.branches(),/feature\/discounts/);
  assert.equal(new GitRepository(dest).status().branch,branch);
  assert.equal(fs.readFileSync(path.join(dest,file),"utf8"),"Original\n");
  assert.equal(f.repo.status().branch,"main");
  assert.equal(f.read(file),before);
  assert.equal(f.read("draft.txt"),"Unrelated work\n");
});

test("Git review hides credential paths and rollback refuses linked or replaced paths",async t=>{
  const f=fixture(t);
  f.write(".env","EXAMPLE=hidden");
  assert.doesNotMatch(f.repo.status().summary,/\.env/);
  assert.throws(()=>f.repo.diff(".env"),/reviewable/);
  assert.throws(()=>f.repo.diff("../outside"),/reviewable/);
  const result=await f.run([add("linked.txt")]);
  fs.linkSync(path.join(f.root,"linked.txt"),path.join(f.root,"other.txt"));
  const review=f.store.changes("cli",result.id);
  await assert.rejects(review.rollback(["linked.txt"],yes,signal),/Linked/);
  assert.equal(f.read("other.txt"),"Agent created\n");
});
