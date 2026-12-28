import {workerData} from "node:worker_threads";
import assert from "node:assert/strict";
let turn=0;
const model="gemini-3.1-flash-lite";
const spec={product:"A sum function",design:"Export a CommonJS function",
  requirements:[{id:"R1",description:"Add integers",acceptance:"2 plus 3 is 5"}],
  tasks:[{id:"T1",description:"Implement the sum",dependencies:[],files:["sum.cjs"],requirements:["R1"]}],
  testFile:"sum.test.cjs"};
globalThis.fetch=async(url,init)=>{
  assert.match(url,/^https:\/\/generativelanguage\.googleapis\.com\//);
  const body=JSON.parse(init.body);
  assert.ok(!body.stream);
  const write=(id,path,content)=>({content:null,tool_calls:[{id,type:"function",
    function:{name:"create_file",arguments:JSON.stringify({path,content})},
    extra_content:{google:{thought_signature:"test-signature"}}}]});
  const messages=[{content:JSON.stringify(spec)},write("source","sum.cjs","module.exports=(a,b)=>a+b;"),
    write("tests","sum.test.cjs",'const test=require("node:test"),assert=require("node:assert/strict");test("R1 addition",()=>assert.equal(require("./sum.cjs")(2,3),5));')];
  turn++;
  const message=messages[turn-1];
  if(!message)throw Error("Unexpected extra provider request");
  return Response.json({id:"test",model,object:"chat.completion",created:1,
    choices:[{index:0,message:{role:"assistant",...message},finish_reason:turn===1?"stop":"tool_calls"}],
    usage:{prompt_tokens:10,completion_tokens:10,total_tokens:20}});
};
assert.ok(workerData.directory);
await import("../dist/engine.mjs");
