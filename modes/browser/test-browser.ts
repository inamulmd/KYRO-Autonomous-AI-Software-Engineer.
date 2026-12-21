import test,{type TestContext} from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import {tmpdir} from "node:os";
import {createBrowserDemo} from "./demo.js";
import {verifyBrowser} from "./verify.js";
import {TaskStore} from "../task-store.js";
import {buildSite} from "./site.js";
import {inspectSite} from "./inspect.js";

function fixture(t:TestContext) {
  const base=fs.mkdtempSync(path.join(tmpdir(),"kyro-browser-test-"));
  const root=createBrowserDemo(base);
  const store=new TaskStore(path.join(base,"state"));
  t.after(()=>{store.close();fs.rmSync(base,{recursive:true,force:true});});
  const controller=new AbortController();
  return {base,root,store,controller,css:path.join(root,"style.css"),
    options:{store,owner:"cli",signal:controller.signal}};
}

test("Chromium reproduces mobile overflow, repairs only CSS, repeats the flow and supports rollback",async t=>{
  const {root,store,css,options}=fixture(t);
  const original=fs.readFileSync(css,"utf8");
  const config=fs.readFileSync(path.join(root,"kyro.browser.json"));
  const approvals:string[][]=[];
  const result=await verifyBrowser(root,{...options,approve:async actions=>{
    approvals.push(actions.map(a=>a.path));return true;
  }});
  assert.deepEqual(approvals,[["browser"],["style.css","browser"]]);
  assert.equal(result.repairs,1);
  assert.equal(result.rounds[0]![0]!.issues.length,0);
  const mobile=result.rounds[0]![1]!;
  assert.equal(mobile.layout!.overflow,270);
  assert.equal(mobile.layout!.target,"#order");
  assert.equal(mobile.elements[0]!.width,640);
  for (const report of result.rounds[1]!) {
    assert.deepEqual(report.issues,[]);
    assert.equal(report.layout!.overflow,0);
    assert.equal(report.steps,5);
    assert.equal(report.elements.at(-1)!.selector,"#confirmation");
    for (const name of report.screenshots) {
      const png=fs.readFileSync(path.join(result.directory,"retest",name));
      assert.equal(png.toString("ascii",1,4),"PNG");
      assert.equal(png.readUInt32BE(16),report.viewport==="mobile" ? 390 : 1280);
    }
  }
  assert.equal(result.rounds[1]![1]!.elements[0]!.width,350);
  assert.deepEqual(fs.readFileSync(path.join(root,"kyro.browser.json")),config);
  assert.match(fs.readFileSync(css,"utf8"),/width: min\(100%, 640px\)/);
  assert.match(store.summary("cli",result.id),/Horizontal overflow/);
  assert.equal(store.inspect("cli",result.id).status,"completed");
  const healthy=await verifyBrowser(root,{...options,approve:async()=>true});
  assert.equal(healthy.repairs,0);
  const review=store.changes("cli",result.id);
  assert.match(review.diff("style.css"),/min\(100%, 640px\)/);
  await review.rollback(["style.css"],async()=>true,options.signal);
  assert.equal(fs.readFileSync(css,"utf8"),original);
});

test("declining the measured repair preserves the original file and failed evidence",async t=>{
  const {root,css,options,store}=fixture(t);
  const before=fs.readFileSync(css);
  await assert.rejects(verifyBrowser(root,{...options,approve:async actions=>actions.length===1}),/rejected/);
  assert.deepEqual(fs.readFileSync(css),before);
  const [record]=store.list("cli");
  assert.equal(record!.status,"failed");
  assert.match(store.summary("cli",record!.id),/Horizontal overflow/);
});

test("console errors, network failures and incorrect confirmation text prevent a pass",async t=>{
  const {base,root,options}=fixture(t);
  fs.appendFileSync(path.join(root,"order.js"),'\nconsole.error("fixture console"); fetch("/missing.js");');
  const site=buildSite(root);
  site.flow.steps.splice(-1,1,{action:"expect",selector:"#confirmation",text:"Wrong confirmation"});
  const reports=await inspectSite(site,base,options.signal);
  for (const report of reports) {
    assert.match(report.issues.join("\n"),/Console error .*fixture console/);
    assert.match(report.issues.join("\n"),/HTTP 404 .*missing.js/);
    assert.match(report.issues.join("\n"),/Step 5 failed/);
    assert.equal(report.steps,4);
  }
});
