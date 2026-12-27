import { createInterface } from "node:readline";

const inputSchema = {
  type:"object", properties:{text:{type:"string"}}, required:["text"], additionalProperties:false,
};
const tools = ["scripts","dependencies"].map(name=>({name,inputSchema}));
let ready = false;

function analyze(name,text) {
  const pkg = JSON.parse(text);
  if (!pkg || Array.isArray(pkg) || typeof pkg!=="object") throw Error();
  if (name==="scripts") {
    const missing = ["test","build"].filter(key=>typeof pkg.scripts?.[key]!=="string" || !pkg.scripts[key].trim());
    return missing.length ? "Missing scripts: "+missing.join(", ") : "Both test and build scripts are defined.";
  }
  if (name!=="dependencies") throw Error();
  const versions = Object.values({...pkg.dependencies,...pkg.devDependencies});
  const ranges = versions.filter(v=>typeof v==="string" && /^[~^]/.test(v)).length;
  return ranges+" of "+versions.length+" dependencies use caret or tilde ranges.";
}

for await (const line of createInterface({input:process.stdin})) {
  const {id,method,params} = JSON.parse(line);
  if (method==="notifications/initialized") {
    ready = true;
    continue;
  }
  if (id===undefined) continue;
  const reply = {jsonrpc:"2.0",id};
  if (method==="initialize") {
    reply.result = {protocolVersion:"2025-11-25",capabilities:{tools:{}},serverInfo:{name:"package",version:"1.0.0"}};
  } else if (ready && method==="tools/list") {
    reply.result = {tools};
  } else if (ready && method==="tools/call") {
    try {
      const text = analyze(params.name,params.arguments.text);
      reply.result = {content:[{type:"text",text}]};
    } catch {
      reply.result = {isError:true,content:[{type:"text",text:"Invalid package or tool"}]};
    }
  } else {
    reply.error = {code:-32601,message:"Method not found"};
  }
  console.log(JSON.stringify(reply));
}
