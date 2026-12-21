import test, {type TestContext} from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import {tmpdir} from "node:os";
import {RepositoryIndex} from "./index.js";
import {architecture, hints, retrieve} from "./retrieve.js";
import {RepositorySession} from "./commands.js";
import {scan} from "./syntax.js";

function workspace(t:TestContext) {
  const root=fs.mkdtempSync(path.join(tmpdir(),"kyro-index-"));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const write=(file:string,text:string)=>{
    const target=path.join(root,file);
    fs.mkdirSync(path.dirname(target),{recursive:true});
    fs.writeFileSync(target,text);
    return target;
  };
  return {root,write,index:new RepositoryIndex(root)};
}

const tasks=[
  ["Prevent negative invoice totals after rounding","billing/ledger","invoiceTotal","rounding adjustment"],
  ["Expire inactive sessions earlier","identity/session","expireSession","inactive browser window"],
  ["Reject duplicate webhook deliveries","events/inbox","deduplicateWebhook","duplicate deliveries"],
  ["Reserve warehouse stock before checkout","stock/allocate","reserveStock","warehouse checkout"],
  ["Retry outgoing mail on timeout","messages/send","retryMail","outgoing transport timeout"],
  ["Handle leap year in calendar calculation","schedule/dates","isLeapYear","calendar calculation"],
] as const;

test("prepared requests retrieve the implementation and its original test within 1200 bytes",t=>{
  const {index,write}=workspace(t);
  for (const [i,[,module,symbol,terms]] of tasks.entries()) {
    write("src/"+module+".ts", "// other behavior\n".repeat(90)+
      "export function "+symbol+"() {\n  // "+terms+"\n  return 3;\n}\n"+"// additional code\n".repeat(150));
    // The test name and body do not repeat the request. Resolve its JS import to TypeScript.
    write("test/case-"+i+".test.ts",'import { '+symbol+' as subject } from "../src/'+module+'.js";\n'+
      'test("behavior", () => expect(subject()).toBe(3));');
  }
  write("README.md",tasks.map(([query])=>query).join("\n"));
  write("src/misc.ts","export const notes = "+JSON.stringify(tasks.map(([query])=>query))+";");
  write("test/unrelated.test.ts","// general billing sessions mail calendar");
  write("AGENTS.md","Keep tests deterministic.");
  index.refresh();
  let hits=0,complete=0,peak=0;
  for (const [i,[query,module,symbol]] of tasks.entries()) {
    const result=retrieve(index,query,1200);
    assert.equal(result.bytes,Buffer.byteLength(JSON.stringify(result.sections)));
    assert.ok(result.bytes<=1200);
    peak=Math.max(peak,result.bytes);
    const top=result.sections.slice(0,2).map(s=>s.path);
    const found=["src/"+module+".ts","test/case-"+i+".test.ts"].filter(file=>top.includes(file)).length;
    hits+=found;
    if (found===2) complete++;
    else t.diagnostic(query+" retrieved "+top.join(", "));
    assert.ok(result.sections.some(s=>s.text.includes(symbol)),query);
    assert.deepEqual(result,retrieve(index,query,1200));
  }
  t.diagnostic("Recall@2 "+hits+"/"+tasks.length*2+", complete pairs "+complete+"/"+tasks.length+", peak "+peak+" UTF-8 bytes");
  assert.equal(complete,tasks.length);
});

test("scanner makes progress on # and regular expressions, omits comments and tracks references",()=>{
  const data=scan('const pattern = /(?:# duration_ms|duration_ms:).*$/gm;\n#\n// function phantom() {}\n'+
    'import type { Format } from "./types.js";\nexport function calculateTax() {}\n'+
    'calculateTax(); const txt="calculateTax()";\nconst value = `value: ${calculateTax()}`;');
  assert.deepEqual(data.declarations.map(d=>d.name),["pattern","calculateTax","txt","value"]);
  assert.deepEqual(data.references.get("calculateTax"),[6,7]);
  assert.deepEqual(data.imports,["./types.js"]);
});

test("incremental refresh changes search, references and reverse imports and prunes removed files",t=>{
  const {index,write}=workspace(t);
  const source=write("src/service/index.ts","export function originalName() {}");
  write("src/route.ts",'import { originalName } from "./service";\noriginalName();');
  write("src/config.ts",'const options=require("./route");');
  assert.equal(index.refresh().indexed,3);
  assert.equal(index.refresh().reused,3);
  assert.deepEqual(index.get("src/service/index.ts")!.importedBy,["src/route.ts"]);
  assert.deepEqual(index.get("src/config.ts")!.importsLocal,["src/route.ts"]);
  assert.equal(index.references("originalName").length,3);
  write("src/service/index.ts","export function replacementName() {return 7;}");
  assert.equal(index.refresh().indexed,1);
  assert.equal(index.search("replacementname")[0]!.line,1);
  assert.equal(index.references("originalName").length,2);
  fs.unlinkSync(source);
  assert.equal(index.refresh().removed,1);
  assert.deepEqual(index.get("src/route.ts")!.importsLocal,[]);
  assert.equal(index.matches("replacement").size,0);
  assert.match(architecture(index),/2 files/);
});

test("instructions, ignore rules, credentials, linked paths and workspace boundaries",t=>{
  const {index,write,root}=workspace(t);
  const other=workspace(t);
  write("AGENTS.md","Use standard formatting");
  write("src/AGENTS.md","Keep functions pure");
  write("other/AGENTS.md","Unrelated rule");
  write(".gitignore","private/\n*.generated.ts\nexcluded.ts\n");
  write("src/.gitignore","secret-dir/\n!excluded.ts\n");
  write("private/password.ts","excluded content");
  write("src/secret-dir/a.ts","excluded content");
  write("src/excluded.ts","export const retained=42;");
  write("src/billing.ts","export const invoiceRate = 1;\nconst secret='super-private-credential';");
  write("keys.ts","const material = \"-----BEGIN RSA "+"PRIVATE KEY-----\";");
  write(".env","API_KEY=excluded");
  write("credentials.json","excluded");
  write("node_modules/lib/index.ts","excluded");
  write("dist/index.js","excluded");
  write("src/large.ts","x".repeat(270000));
  write("src/binary.ts","hidden\0text");
  const linked=other.write("outside.ts","externalWorkspaceOnly");
  fs.linkSync(linked,path.join(root,"hardlink.ts"));
  fs.symlinkSync(other.root,path.join(root,"linked"),process.platform==="win32"?"junction":"dir");
  index.refresh();
  assert.deepEqual([...index.files()].map(f=>f.path).sort(),["AGENTS.md","other/AGENTS.md","src/AGENTS.md","src/billing.ts","src/excluded.ts"]);
  assert.deepEqual(index.search("super-private-credential"),[]);
  const selected=retrieve(index,"invoice rate");
  assert.deepEqual(selected.sections.filter(s=>s.kind==="instruction").map(s=>s.path),["src/AGENTS.md","AGENTS.md"]);
  assert.match(hints(index,"invoice rate"),/src\/billing.ts/);
  assert.doesNotMatch(hints(index,"invoice rate"),/super-private|Keep functions pure|other\/AGENTS/);
  const session=new RepositorySession();
  assert.match(session.inspect(root,"refs invoiceRate"),/src\/billing.ts:1/);
  assert.doesNotMatch(session.inspect(other.root,"search invoiceRate"),/billing/);
  write(".gitignore","src/\nprivate/\n");
  index.refresh();
  assert.equal(index.get("src/billing.ts"),undefined);
});

test("bounded output counts escaped and multibyte characters and ignores unsupported paths",t=>{
  const {index,write}=workspace(t);
  write("src/item.ts",'export const currency = "'+"\u20ac".repeat(500)+'";');
  write("test/item.test.ts",'import {currency} from "../src/item.js";');
  index.refresh();
  for (const budget of [128,256,512,997]) {
    const result=retrieve(index,"currency",budget);
    assert.ok(result.bytes<=budget);
    assert.equal(result.bytes,Buffer.byteLength(JSON.stringify(result.sections)));
    assert.doesNotMatch(JSON.stringify(result.sections),/\ufffd/);
  }
  assert.throws(()=>retrieve(index,"currency",0),/budget/);
});

test("long lines keep the matching word and intact Unicode characters",t=>{
  const {index,write}=workspace(t);
  write("src/details.ts","// "+"\u{1f600}".repeat(1200)+" invoiceAmount "+"x".repeat(300));
  index.refresh();
  const result=retrieve(index,"invoice",256);
  assert.ok(result.bytes<=256);
  assert.match(result.sections[0]!.text,/invoiceAmount/);
  assert.doesNotMatch(result.sections[0]!.text,/[\ud800-\udfff]/u);
});

test("repair indexing only includes approved input snapshots",t=>{
  const {index,write}=workspace(t);
  write("src/one.ts","export const revision = 2");
  write("src/two.ts","export const ignoreMe = 3");
  index.refresh(new Map([["src/one.ts","export const revision = 1"]]));
  assert.equal(index.size,1);
  assert.equal(index.search("revision = 1").length,1);
  assert.equal(index.get("src/two.ts"),undefined);
});
