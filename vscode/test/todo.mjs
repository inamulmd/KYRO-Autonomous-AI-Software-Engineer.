import assert from "node:assert/strict";

// Reproduce the OpenRouter to-do run with a malformed first tool response,
// then an inspection of current and future targets in a single turn.
const targets=["src/storage.mjs","src/todo.mjs","bin/todo.mjs","package.json","test/todo.test.mjs"];
const spec={
  product:"A persistent to-do CLI",design:"Store tasks in a local JSON file and expose a command line.",
  requirements:[
    {id:"R1",description:"Persist tasks",acceptance:"Items persist across commands"},
    {id:"R2",description:"Manage tasks",acceptance:"CLI can add, complete and remove one task"},
  ],
  tasks:["Create storage module","Create task operations","Create the CLI entry point","Create the package manifest"].map((description,i)=>({
    id:"T"+(i+1),description,requirements:i===0?["R1"]:["R2"],files:[targets[i]],dependencies:i?["T"+i]:[],
  })),
  testFile:targets[4],
};
const sources=[
  `import fs from "node:fs";
export const loadItems=()=>fs.existsSync("items.json")?JSON.parse(fs.readFileSync("items.json","utf8")):[];
export const saveItems=items=>fs.writeFileSync("items.json",JSON.stringify(items));`,
  `import {loadItems,saveItems} from "./storage.mjs";
export function runTodo(command,arg){
  const items=loadItems();
  if(command==="add")items.push({text:arg,done:false});
  if(command==="complete")items[Number(arg)].done=true;
  if(command==="remove")items.splice(Number(arg),1);
  if(command!=="list")saveItems(items);
  return items;
}`,
  `import {runTodo} from "../src/todo.mjs";
console.log(JSON.stringify(runTodo(...process.argv.slice(2))));`,
  JSON.stringify({name:"todo-fixture",version:"1.0.0",type:"module",bin:{todo:"bin/todo.mjs"}}),
  `import test from "node:test";
import assert from "node:assert/strict";
import {execFileSync} from "node:child_process";
import {mkdtempSync} from "node:fs";
import {fileURLToPath} from "node:url";
const cli=fileURLToPath(new URL("../bin/todo.mjs",import.meta.url));
function sandbox(){
  const cwd=mkdtempSync("case-");
  return (...args)=>JSON.parse(execFileSync(process.execPath,[cli,...args],{cwd,encoding:"utf8",timeout:5000}));
}
test("R1 persistence",()=>{
  const run=sandbox();
  run("add","one");
  assert.deepEqual(run("list"),[{text:"one",done:false}]);
});
test("R2 operations",()=>{
  const run=sandbox();
  run("add","one");
  assert.equal(run("complete","0")[0].done,true);
  assert.deepEqual(run("remove","0"),[]);
});`,
];
let turn=0;
export function todoRequest(url,init){
  assert.equal(url,"https://openrouter.ai/api/v1/chat/completions");
  const body=JSON.parse(init.body);
  assert.equal(body.model,"openrouter/free");
  assert.ok(!body.stream);
  const reply=(message,finish_reason="stop")=>Response.json({id:"router",created:1,model:body.model,object:"chat.completion",
    choices:[{index:0,message:{role:"assistant",...message},finish_reason}]});
  const call=(id,name,args)=>({id,type:"function",function:{name,arguments:JSON.stringify(args)}});
  const tools=(...tool_calls)=>reply({content:null,tool_calls},"tool_calls");
  turn++;
  if(turn===1){
    assert.equal(JSON.parse(body.messages.at(-1).content).goal,"create a to do list");
    return reply({content:JSON.stringify(spec)});
  }
  if(turn===2)return new Response("invalid provider output",{headers:{"content-type":"application/json"}});
  if(turn===3){
    assert.equal(body.tool_choice,"required");
    return tools(call("root","list_files",{path:"."}),
      call("storage","read_file",{path:targets[0]}),call("later","read_file",{path:targets[1]}),
      call("bin","list_files",{path:"bin"}),call("tests","search_files",{root:"test",pattern:"*.mjs"}),
      call("analysis","analyze_codebase",{path:"bin"}));
  }
  const index=turn-4;
  if(index===0){
    assert.equal(body.messages.filter(m=>m.role==="tool").length,6);
    assert.equal(init.body.match(/does not exist yet/g)?.length,5);
  }
  if(index===1)assert.match(init.body,/Completed dependency excerpts.*loadItems/s);
  if(index===2)assert.match(init.body,/Completed dependency excerpts.*runTodo/s);
  if(index===4)assert.match(init.body,/Actual implementation excerpts.*loadItems.*runTodo/s);
  assert.ok(sources[index]);
  const path=index===0?".\\src\\storage.mjs":"./"+targets[index];
  return tools(call("write","create_file",{path,content:sources[index]}));
}
