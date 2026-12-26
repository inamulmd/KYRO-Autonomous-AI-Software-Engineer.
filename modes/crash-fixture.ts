// Executed only in a child process by test-recovery.ts.
import path from "node:path";
import { ActionTracker } from "./agent/action-tracker.js";
import { Planner } from "./planner/planner.js";
import { TaskStore } from "./task-store.js";
import { modelGateway, RoutingSession, ModelGateway } from "../ai/model-gateway.js";

const [root, point] = process.argv.slice(2);
if (!root || !point || process.env.KYRO_CRASH_FIXTURE !== "1") throw new Error("Test fixture only");
const store = new TaskStore(path.join(root,"db"));
const planner = new Planner(store);
const plan = planner.createPlanFromSteps("Create a file named done.txt",[
  {id:"first",description:"Create a file named done.txt",dependencies:[]},
  {id:"last",description:"Create a file named next.txt",dependencies:["first"]},
]);
const transition = ActionTracker.prototype.updateStatus;
ActionTracker.prototype.updateStatus = function(id,status,result) {
  const action = this.getActions().find(a=>a.id===id)!;
  if (status === "executed" && ((action.type === "tool_execute" && point === "shell") ||
      (action.type === "file_create" && point === "file"))) process.exit(73);
  const updated = transition.call(this,id,status,result);
  if (point === "approved" && status === "approved") process.exit(73);
  return updated;
};
if (point === "pause") {
  process.env.OPENROUTER_API_KEY = "crash-test-credential";
  const gateway = new ModelGateway({profiles:{limited:{models:["openrouter/free"],maxRequests:4}},models:[
    {id:"openrouter/free",billing:"free",inputCost:0,outputCost:0,tools:true},
  ]});
  const session = new RoutingSession(gateway,{pause:async()=>process.exit(73)});
  await session.useProfile("limited");
  globalThis.fetch = async()=>Response.json({error:{message:"shared quota exhausted",code:429}},
    {status:429,headers:{"Retry-After":"120"}});
  await planner.runPlan(plan.id,async()=>false,path.join(root,"work"),{routing:session});
  throw new Error("Expected provider pause");
}
const routing = new RoutingSession(modelGateway());
routing.localLocked = true;
routing.requests = 3;
routing.reportedTokens = 42;
let turn = 0;
const result = await planner.runPlan(plan.id,async()=>true,path.join(root,"work"),{
  routing, maxTurns:9,
  infer:async()=>{
    turn++;
    if (turn===1) return {text:"",calls:[
      {toolName:"create_file",toolCallId:"a",input:{path:"done.txt",content:"private-file-body"}},
      {toolName:"execute_shell",toolCallId:"b",input:{command:"echo once >> count.txt"}},
    ]};
    if (point === "turn" || turn===3) process.exit(73);
    return {text:"First step verified",calls:[]};
  },
});
throw new Error("Expected process interruption, got "+result.status);
