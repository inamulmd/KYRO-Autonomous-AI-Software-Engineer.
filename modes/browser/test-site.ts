import test,{type TestContext} from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import {tmpdir} from "node:os";
import {createBrowserDemo} from "./demo.js";
import {buildSite,preview} from "./site.js";
import {proposeWidthFix,verifyBrowser} from "./verify.js";
import {TaskStore} from "../task-store.js";
import type {Observation} from "./inspect.js";

function fixture(t:TestContext) {
  const base=fs.mkdtempSync(path.join(tmpdir(),"kyro-site-test-"));
  const root=createBrowserDemo(base);
  const store=new TaskStore(path.join(base,"state"));
  t.after(()=>{store.close();fs.rmSync(base,{recursive:true,force:true});});
  return {root,store,config:path.join(root,"kyro.browser.json"),css:path.join(root,"style.css")};
}

test("reject external URLs, sensitive files, traversal, credentials, unsupported steps and linked assets",t=>{
  const {root,config,css}=fixture(t);
  const valid=buildSite(root).flow;
  const invalid=[
    {...valid,files:[...valid.files,"../secret.js"]},
    {...valid,files:[...valid.files,"credentials.js"]},
    {...valid,steps:[{action:"goto",path:"https://example.invalid/"},...valid.steps.slice(1)]},
    {...valid,steps:[...valid.steps.slice(0,1),{action:"evaluate",script:"alert()"},...valid.steps.slice(1)]},
    {...valid,steps:valid.steps.slice(0,-1)},
    {...valid,steps:[valid.steps[0],{action:"fill",selector:"#name",value:"password=example"},valid.steps.at(-1)]},
  ];
  for (const value of invalid) {
    fs.writeFileSync(config,JSON.stringify(value));
    assert.throws(()=>buildSite(root),/Invalid kyro.browser/);
  }
  fs.writeFileSync(config,JSON.stringify(valid));
  fs.linkSync(css,path.join(root,"duplicate.css"));
  assert.throws(()=>buildSite(root),/regular/);
});

test("the local server only exposes the approved snapshot and shuts down",async t=>{
  const {root,css}=fixture(t);
  fs.writeFileSync(path.join(root,"private.html"),"Never serve this");
  const site=buildSite(root);
  const server=await preview(site);
  const headers={"x-kyro-preview":server.token};
  try {
    assert.equal((await fetch(server.origin)).status,403);
    assert.equal((await fetch(server.origin+"/private.html",{headers})).status,404);
    assert.equal((await fetch(server.origin+"/kyro.browser.json",{headers})).status,404);
    assert.equal((await fetch(server.origin+"/",{headers,method:"POST"})).status,403);
    fs.writeFileSync(css,"changed");
    assert.match(await (await fetch(server.origin+"/style.css",{headers})).text(),/width: 640px/);
    assert.throws(()=>site.check(),/changed/);
  } finally {await server.close();}
  await assert.rejects(fetch(server.origin));
});

test("repair requires a measured width in one loaded stylesheet and no other errors",t=>{
  const {root}=fixture(t);
  const site=buildSite(root);
  const mobile:Observation={viewport:"mobile",steps:5,elements:[],issues:["Horizontal overflow | 270px"],
    layout:{width:390,overflow:270,target:"#order",fixedWidth:640,stylesheet:"style.css"},screenshots:[]};
  const reports=[{...mobile,viewport:"desktop",issues:[]},mobile];
  const fix=proposeWidthFix(site,reports);
  assert.equal(fix?.file,"style.css");
  assert.match(fix!.after,/width: min\(100%, 640px\)/);
  assert.equal(proposeWidthFix(site,[{...mobile,issues:[...mobile.issues,"Page error"]}]),undefined);
  assert.equal(proposeWidthFix(site,[{...mobile,layout:{...mobile.layout!,stylesheet:"other.css"}}]),undefined);
  site.files.set("style.css",Buffer.from("#order{width:400px;width:640px}"));
  assert.equal(proposeWidthFix(site,reports),undefined);
  site.files.set("style.css",Buffer.from("#order{width:640px}#order{width:640px}"));
  assert.equal(proposeWidthFix(site,reports),undefined);
});

test("rejection, cancellation and changed inputs stop before Chromium starts",async t=>{
  const {root,store,css}=fixture(t);
  for (const reason of ["reject","cancel","drift"]) {
    const control=new AbortController();
    await assert.rejects(verifyBrowser(root,{store,owner:"cli",signal:control.signal,approve:async()=>{
      if (reason==="cancel") control.abort();
      if (reason==="drift") fs.appendFileSync(css,"/* changed */");
      return reason!=="reject";
    }}),reason==="reject" ? /rejected/ : reason==="drift" ? /changed/ : /abort/i);
  }
  assert.equal(fs.existsSync(path.join(store.directory,"browser")),false);
  assert.deepEqual(store.list("cli").map(item=>item.status).sort(),["cancelled","failed","failed"]);
});
