import {confirm} from "@clack/prompts";
import {RoutingSession,modelGateway} from "../../ai/model-gateway.js";
import {formatEvent} from "../../ai/model-commands.js";
import {cleanDisplay} from "../git/review.js";
import {approveCLI} from "../planner/agent-step-executor.js";
import {TaskStore} from "../task-store.js";
import {runTeam} from "./coordinator.js";

export async function teamCLI(workspace:string,options:{solo?:boolean;profile?:string}) {
  if (!process.stdin.isTTY) {
    console.error("Team verification needs a terminal for approvals.");
    process.exitCode=1;
    return;
  }
  const store=new TaskStore();
  const stop=new AbortController();
  const cancel=()=>stop.abort();
  process.once("SIGINT",cancel);
  try {
    const routing=new RoutingSession(modelGateway(),{notify:event=>console.log(formatEvent(event))});
    routing.bindWorkspace(workspace);
    if (options.profile) await routing.useProfile(options.profile);
    const result=await runTeam(workspace,{
      owner:"cli",store,routing,solo:!!options.solo,signal:stop.signal,approve:approveCLI,
      notify:(id,stage)=>console.log(id,stage),
      confirmContext:async (summary,signal)=>{
        console.log(summary);
        return await confirm({message:"Share these inputs with the listed models?",initialValue:false,signal})===true;
      },
    });
    console.log(store.summary("cli",result.id));
    console.log(JSON.stringify(result,null,2));
    if (!result.completed) process.exitCode=1;
  } catch (error) {
    console.error(cleanDisplay(error instanceof Error ? error.message : "Team task stopped"));
    process.exitCode=1;
  } finally {
    process.off("SIGINT",cancel);
    store.close();
  }
}
