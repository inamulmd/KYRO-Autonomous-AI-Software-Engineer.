import {workerData} from "node:worker_threads";
import assert from "node:assert/strict";
let turn=0,board=false,legacyTests=false;
const model="gemini-3.1-flash-lite";
const spec={product:"A sum function",design:"Export a CommonJS function",
  requirements:[{id:"R1",description:"Add integers",acceptance:"2 plus 3 is 5"}],
  tasks:[{id:"T1",description:"Implement the sum",dependencies:[],files:["sum.cjs"],requirements:["R1"]}],
  testFile:"sum.test.cjs"};
const cloudModel="gemma4:31b";
globalThis.fetch=async(url,init)=>{
  if(workerData.todo)return (await import("./todo.mjs")).todoRequest(url,init);
  if(workerData.routeCase){
    const {endpoint,provider,id}=workerData.routeCase;
    const body=JSON.parse(init.body);
    if(provider==="ollama" && url==="http://127.0.0.1:11434/api/show"){
      assert.equal(body.model,id);
      return Response.json({capabilities:["completion","tools"]});
    }
    assert.equal(url,endpoint+"/chat/completions");
    assert.equal(body.model,id.replace(/^ollama-cloud\//,""));
    assert.equal(new Headers(init.headers).get("authorization"),"Bearer "+(provider==="ollama"?"ollama":"offline-"+provider+"-key"));
    assert.doesNotMatch(init.body,/deelte|dlelte|delete this project|project structur of this|offline-.*-key/i);
    const reply=(message,finish_reason="stop")=>Response.json({id:"fixture",created:1,model:body.model,object:"chat.completion",
      choices:[{index:0,message:{role:"assistant",...message},finish_reason}]});
    if(!body.tools){
      const last=JSON.parse(body.messages.at(-1).content);
      if(last.question){
        assert.equal(last.question,"Which file explains this project?");
        return reply({content:[{type:"text",text:"README.md"}]});
      }
      assert.equal(last.goal,"Build a sum function");
      if(provider==="groq" && body.response_format)return reply({content:JSON.stringify({...spec,tasks:[{...spec.tasks[0],requirements:["R2"]}]})});
      if(provider==="openrouter" && body.response_format)return reply({content:'{"tasks":[]}'});
      if(["openrouter","groq","ollama-cloud"].includes(provider)){
        assert.equal(body.response_format,undefined);
        assert.match(body.messages[0].content,/JSON object matching this schema/);
      }
      if(provider==="groq")assert.match(body.messages[0].content,/unknown requirement/);
      if(provider==="openrouter"){
        const alternate={product:spec.product,design:spec.design,test_file:spec.testFile,
          requirements:[{requirement_id:"R1",description:"Add integers",acceptance_criteria:"2+3=5"}],
          tasks:[{task_id:"T1",description:"Add",depends_on:[],file_paths:"sum.cjs",requirement_ids:"R1"}]};
        return reply({content:JSON.stringify(alternate)});
      }
      return reply(provider==="openai"?{parsed:spec,content:null}:{content:JSON.stringify(spec)});
    }
    assert.ok(body.tools.some(t=>t.function.name==="create_file"));
    const args=++turn===1?{path:"sum.cjs",content:"module.exports=(a,b)=>a+b;"}:
      {path:"sum.test.cjs",content:'const test=require("node:test"),a=require("node:assert/strict");test("R1 addition",()=>a.equal(require("./sum.cjs")(2,3),5));'};
    assert.ok(turn<=2);
    const fn={name:"create_file",arguments:args};
    if(provider==="ollama-cloud")return reply({function_call:fn,content:null},"function_call");
    if(provider==="ollama")return reply({content:null,tool_calls:[{function:fn}]},"tool_calls");
    if(provider==="groq" || provider==="openrouter"){
      const chunk=(delta,finish_reason=null)=>"data: "+JSON.stringify({id:"part",model:id,created:1,
        choices:[{index:0,delta,finish_reason}]})+"\n\n";
      const json=JSON.stringify(args);
      const first={id:"call_0",function:{name:"create_file",arguments:json.slice(0,10)}};
      return new Response(chunk({role:"assistant",tool_calls:[first]})+
        chunk({tool_calls:[{function:{arguments:json.slice(10)}}]},"tool_calls")+"data: [DONE]\n\n",
        {headers:{"content-type":"text/event-stream"}});
    }
    return reply({content:null,tool_calls:[{id:"call_0",type:"function",function:fn}]},"tool_calls");
  }
  if(url==="http://127.0.0.1:11434/api/show")throw new TypeError("fetch failed");
  if(String(init.body).includes("KYRO compatibility check.")){
    const body=JSON.parse(init.body);
    assert.equal(url,"https://generativelanguage.googleapis.com/v1beta/openai/chat/completions");
    assert.equal(body.model,model);
    assert.doesNotMatch(init.body,/PRIVATE-CONTEXT|Test project|should-not-be-loaded|offline-only-credential|offline-second-key/);
    const credential=new Headers(init.headers).get("authorization");
    if(credential==="Bearer offline-only-credential")return Response.json({error:{message:"private provider details"}},{status:503});
    assert.equal(credential,"Bearer offline-second-key");
    if(body.tools)assert.deepEqual(body.tools.map(t=>t.function.name),["create_file"]);
    const message=body.tools?{content:null,tool_calls:[{type:"function",id:"one",function:{name:"create_file",arguments:{path:"sum.cjs",content:"module.exports={sum:(a,b)=>a+b};"}}}]}:
      {content:body.response_format?JSON.stringify(spec):"Ready"};
    return Response.json({id:"probe",model,object:"chat.completion",created:1,
      choices:[{index:0,message:{role:"assistant",...message},finish_reason:body.tools?"tool_calls":"stop"}]});
  }
  const cloud=url.startsWith("https://ollama.com/");
  const auth=new Headers(init.headers).get("authorization");
  const api=url.startsWith("https://api.openai.com/")?"openai":url.startsWith("https://api.grok.com/")?"xai":"";
  if(api){
    const id=api==="openai"?"gpt-fixture":"grok-fixture";
    const base=api==="openai"?"https://api.openai.com/v1":"https://api.grok.com/v1";
    assert.equal(auth,"Bearer offline-"+api+"-key");
    assert.equal(init.redirect,"error");
    if(url===base+"/models"){
      assert.equal(init.body,undefined);
      return Response.json({data:[{id}]});
    }
    assert.equal(url,base+"/chat/completions");
    const body=JSON.parse(init.body);
    assert.equal(body.model,id);
    assert.ok(body.max_completion_tokens>0);
    const reply=content=>Response.json({id:"chat",model:id,object:"chat.completion",created:1,
      choices:[{index:0,message:{role:"assistant",content},finish_reason:"stop"}],
      usage:{prompt_tokens:5,completion_tokens:5,total_tokens:10}});
    if(!body.tools){
      if(init.body.includes("Who is answering"))return reply(api+" answered.");
      if(!body.response_format)assert.match(init.body,/Generate a fresh plan.*JSON object matching this schema/s);
      else assert.equal(body.response_format.type,"json_schema");
      if(init.body.includes("Repair a plan") && body.response_format)return reply('{"product":"Incomplete"}');
      if(init.body.includes("Reject unsafe plan") && api==="openai")return reply(JSON.stringify({...spec,testFile:"../unsafe.test.js"}));
      if(init.body.includes("Translate aliases")){
        const {testFile,tasks,...rest}=spec;
        const task={id:"T1",description:tasks[0].description,dependsOn:[],files:"sum.cjs",requirementIds:"R1"};
        return reply("\x60\x60\x60json\n"+JSON.stringify({plan:{...rest,test_file:testFile,tasks:[task]}})+"\n\x60\x60\x60");
      }
    }
  }
  if(url==="https://openrouter.ai/api/v1/chat/completions"){
    assert.equal(auth,"Bearer offline-router-key");
    const body=JSON.parse(init.body);
    assert.equal(body.model,"openrouter/free");
    const {goal}=JSON.parse(body.messages.at(-1).content);
    const reject=(message,status=400)=>Response.json({error:{message,code:status}},{status});
    if(goal==="create a to do list" || goal==="always truncated"){
      const shortened=body.reasoning?.effort==="low";
      if(shortened)assert.match(init.body,/cut short/);
      assert.equal(body.response_format.type,"json_schema");
      const cut=!shortened || goal==="always truncated";
      const todo={product:"A to-do list",design:"Export add and list from todo.cjs",
        requirements:[{id:"R1",description:"Add a task",acceptance:"The list includes the task"}],
        tasks:[{id:"T1",description:"Implement the list",dependencies:[],files:["todo.cjs"],requirements:["R1"]}],
        testFile:"todo.test.cjs"};
      return Response.json({id:"todo",model:"example/free:free",created:1,object:"chat.completion",
        choices:[{index:0,message:{role:"assistant",content:cut?'{"product":"private partial':JSON.stringify(todo)},
          finish_reason:cut?"length":"stop"}]});
    }
    if(goal==="Invalid plan with repeated targets"){
      const content=JSON.stringify({...spec,product:"private provider details",
        tasks:[spec.tasks[0],{...spec.tasks[0],id:"T2"}]});
      return Response.json({id:"router",model:body.model,object:"chat.completion",created:1,
        choices:[{index:0,message:{role:"assistant",content},finish_reason:"stop"}]});
    }
    if(goal==="Missing provider status")throw Error("private provider details");
    if(goal==="All providers fail")return Response.json({error:{code:400,message:"private provider details"}});
    if(goal==="Create a playable Tic-Tac-Toe game" || goal==="Ordered fallback")return reject("Unsupported parameter with private provider details");
    if(goal==="Create a blocked plan")return reject("No endpoints found matching your data policy for structured outputs",404);
    if(body.response_format){
      assert.equal(body.response_format.type,"json_schema");
      return reject("response_format json_schema is not supported by this endpoint");
    }
    assert.match(body.messages[0].content,/JSON object matching this schema.*requirements/s);
    const content=JSON.stringify(goal==="Test unusable fallback"?{product:"Incomplete"}:spec);
    return Response.json({id:"router",model:"example/free:free",object:"chat.completion",created:1,
      choices:[{index:0,message:{role:"assistant",content},finish_reason:"stop"}],
      usage:{prompt_tokens:10,completion_tokens:10,total_tokens:20}});
  }
  if(cloud){
    assert.equal(init.redirect,"error");
    if(url==="https://ollama.com/api/balance"){
      assert.equal(init.body,undefined);
      if(auth==="Bearer rejected-test-key")return Response.json({error:"rejected-test-key"},{status:401});
      assert.equal(auth,"Bearer offline-cloud-key");
      return Response.json({private:"discard-balance"});
    }
    if(url==="https://ollama.com/v1/models"){
      assert.equal(auth,null);
      return Response.json({data:[{id:cloudModel}]});
    }
    assert.equal(url,"https://ollama.com/v1/chat/completions");
    assert.ok(!init.body.includes("offline-cloud-key"));
  }else if(!api)assert.match(url,/^https:\/\/generativelanguage\.googleapis\.com\//);
  const body=JSON.parse(init.body);
  assert.ok(!body.stream);
  if(init.body.includes("tic and cross game"))return Response.json({error:{message:"private billing details"}},{status:402});
  if(cloud){
    if(body.model==="glm-5.3-flash"){
      assert.equal(auth,"Bearer first-cloud-key");
      const message=init.body.includes("Shared limit")?"Shared account credits exhausted":"Payment required";
      return Response.json({error:{message}},{status:402});
    }
    if(body.model==="gemma4:31b" && init.body.includes("Ordered fallback"))assert.equal(auth,"Bearer offline-cloud-key");
    assert.equal(body.model,cloudModel);
    assert.equal(body.response_format,undefined);
    assert.equal(body.max_completion_tokens,undefined);
    assert.ok(body.max_tokens>0);
    if(!body.tools && !body.messages.some(m=>m.content?.includes("JSON object matching this schema"))){
      if(auth==="Bearer offline-cloud-key")return Response.json({error:{message:"overloaded"}},{status:503});
      assert.equal(auth,"Bearer offline-cloud-backup");
      return Response.json({id:"chat",model:cloudModel,object:"chat.completion",created:1,
        choices:[{index:0,message:{role:"assistant",content:"Cloud answered."},finish_reason:"stop"}]});
    }
    if(init.body.includes("All providers fail")){
      return Response.json({error:{message:"private backend details"}},{status:503});
    }
    if(init.body.includes("invalid schema fixture")){
      return Response.json({id:"plan",model:cloudModel,object:"chat.completion",created:1,
        choices:[{index:0,message:{role:"assistant",content:'{"product":"Incomplete"}'},finish_reason:"stop"}]});
    }
    if(turn===0 && init.body.includes("Create a playable Tic-Tac-Toe game"))board=true;
    if(board && turn===2)assert.match(body.messages.at(-1).content,/does not exist yet/);
    if(turn===0)assert.match(body.messages[0].content,/requirements.*testFile/s);
    else assert.ok(body.tools.length);
  }
  if(init.body.includes("Legacy removal proposal")){
    const cleanup={...spec,tasks:[{...spec.tasks[0],description:"Remove all identified application source and test files."}]};
    return Response.json({id:"cleanup",model,created:1,object:"chat.completion",
      choices:[{index:0,message:{role:"assistant",content:JSON.stringify(cleanup)},finish_reason:"stop"}]});
  }
  const write=(id,path,content)=>({content:null,tool_calls:[{id,type:"function",
    function:{name:"create_file",arguments:JSON.stringify({path,content})},
    ...(!api && !cloud && {extra_content:{google:{thought_signature:"test-signature"}}})}]});
  if(turn===0 && init.body.includes("Legacy test setup"))legacyTests=true;
  if(legacyTests && turn===2){
    turn++;
    return Response.json({id:"test",model,created:1,object:"chat.completion",
      choices:[{index:0,message:{role:"assistant",...write("old","sum.test.cjs",'const dom = require("kyro-dom-fixture");')},finish_reason:"tool_calls"}]});
  }
  if(legacyTests && turn===3){
    turn++;
    const file=init.body.match(/sum\.kyro-[a-f0-9]{8}\.test\.cjs/)?.[0];
    assert.ok(file);
    return Response.json({id:"test",model,created:1,object:"chat.completion",
      choices:[{index:0,message:{role:"assistant",...write("new",file,'const test=require("node:test"),a=require("node:assert/strict");test("R1 addition",()=>a.equal(require("./sum.cjs")(2,3),5));')},finish_reason:"tool_calls"}]});
  }
  const messages=board?[
    {content:JSON.stringify({product:"Game board",design:"Static HTML",
      requirements:[{id:"R1",description:"Show a board",acceptance:"Board is present"}],
      tasks:[{id:"T1",description:"Create the page",dependencies:[],files:["tic-tac-toe/index.html"],requirements:["R1"]}],
      testFile:"tic-tac-toe/game.test.mjs"})},
    {content:null,tool_calls:[{id:"check",type:"function",function:{name:"list_files",arguments:'{"path":"tic-tac-toe"}'}}]},
    write("board","tic-tac-toe/index.html","<main id='board'></main>"),
    write("tests","tic-tac-toe/game.test.mjs",`import test from "node:test";
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
test("R1 board",()=>assert.match(readFileSync(new URL("./index.html",import.meta.url),"utf8"),/board/));`),
  ]:[{content:JSON.stringify(spec)},write("source","sum.cjs","module.exports=(a,b)=>a+b;"),
    write("tests","sum.test.cjs",'const test=require("node:test"),assert=require("node:assert/strict");test("R1 addition",()=>assert.equal(require("./sum.cjs")(2,3),5));')];
  if(init.body.includes("Repair arithmetic fixture")){
    messages[1]=write("bad-source","sum.cjs","module.exports=(a,b)=>a-b;");
    if(turn===2)assert.match(init.body,/Actual implementation excerpts.*a-b/s);
    if(turn===3){
      assert.match(init.body,/Expected 5, received -1.*R1 addition.*Locked tests.*sum.test.cjs/s);
      messages.push(write("repair","sum.cjs","module.exports=(a,b)=>a+b;"));
    }
  }
  turn++;
  const message=messages[turn-1];
  if(!message)throw Error("Unexpected extra provider request");
  return Response.json({id:"test",model:api?body.model:cloud?cloudModel:model,object:"chat.completion",created:1,
    choices:[{index:0,message:{role:"assistant",...message},finish_reason:turn===1?"stop":"tool_calls"}],
    usage:{prompt_tokens:10,completion_tokens:10,total_tokens:20}});
};
assert.ok(workerData.directory);
await import("../dist/engine.mjs");
