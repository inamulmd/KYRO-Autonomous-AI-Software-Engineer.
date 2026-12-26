import { randomUUID } from "node:crypto";
import { limited, TaskRun, type Approval } from "../agent/agent.js";
import type { ActionLog } from "../agent/types.js";
import type { Plan } from "../planner/types.js";
import type { TaskStore } from "../task-store.js";
import { redact } from "../../ai/providers.js";
import { destination, checkScaffold } from "./destination.js";
import { scaffold, type ProjectRequest } from "./template.js";
import { build, install, installation, launchAndVerify } from "./runtime.js";

export interface ProjectOptions {
  store: TaskStore;
  owner: string;
  approve: Approval;
  signal: AbortSignal;
  offline?: boolean;
  notify?: (id:string, stage:string) => void;
}

// The only executable operations are the fixed functions below. The approval display
// and journal describe them, and neither is parsed as a shell command.
export async function createProject(request:ProjectRequest, options:ProjectOptions) {
  return options.store.queue.exclusive(request.destination,()=>runExclusive(request,options));
}

async function runExclusive(request:ProjectRequest, options:ProjectOptions) {
  const {store,owner,signal,approve,offline=false,notify} = options;
  const {name} = request;
  signal.throwIfAborted();
  const files = scaffold(request);
  const target = destination(request.destination);
  const id = "project_"+randomUUID();
  const goal = "Create and verify Node.js TypeScript project "+name;
  const steps = [
    ["files","Create the project files"],
    ["install","Install locked development dependencies"],
    ["build","Build the TypeScript application"],
    ["verify","Launch, verify HTTP responses and stop the server"],
  ] as const;
  const plan: Plan = {
    id, goal, status:"in_progress", createdAt:new Date(), updatedAt:new Date(),
    steps:steps.map(([key,description],index)=>({
      id:key, description, status:"pending", dependencies:index ? [steps[index-1]![0]] : [],
    })),
  };
  const task = new TaskRun(goal,target.dir,approve,{signal},id);
  const {tracker,executor} = task;
  const save = store.journal(owner,plan,task,undefined,"project");
  tracker.onChange = save;
  const stage = (index:number) => {
    task.signal.throwIfAborted();
    const step = plan.steps[index]!;
    step.status = "in_progress";
    save();
    notify?.(id,step.description);
    return step;
  };
  const command = (stepId:string,description:string) => {
    tracker.stepId = stepId;
    return tracker.log({type:"tool_execute",path:stepId,details:{command:description},status:"pending"});
  };
  const execute = async (action:ActionLog, run:()=>Promise<string>) => {
    task.signal.throwIfAborted();
    target.check();
    tracker.updateStatus(action.id,"running");
    const evidence = await run();
    task.signal.throwIfAborted();
    tracker.updateStatus(action.id,"executed",{evidence});
    return evidence;
  };
  try {
    tracker.stepId = "files";
    const folder = tracker.log({type:"folder_create",path:".",status:"pending",
      details:{after:"Create or reserve this empty project directory"}});
    for (const [file,body] of Object.entries(files)) executor.createFile(file,body,"new-"+file);
    const installAction = command("install","npm "+installation(offline).join(" "));
    const buildAction = command("build","tsc -p tsconfig.json (installed project compiler)");
    const verifyAction = command("verify","PORT=0 node dist/server.js on 127.0.0.1. Check GET /health, / and /missing, then stop.");
    const actions = tracker.getPendingMutations();
    notify?.(id,"Awaiting approval");
    const approved = await limited(task.signal,300_000,"Project approval",current=>approve([...actions],current));
    if (approved!==true) throw new Error("Project creation rejected");
    task.signal.throwIfAborted();
    for (const action of actions) tracker.updateStatus(action.id,"approved");

    const write = stage(0);
    await execute(folder,async()=>{
      target.claim();
      return "Verified empty directory";
    });
    for (const action of actions.filter(a=>a.type==="file_create")) {
      target.check();
      await executor.executeApproved(action.id,task.signal,30_000);
    }
    checkScaffold(target.dir,files,"install");
    write.result = "Verified "+Object.keys(files).length+" generated files";
    write.status = "completed";

    let compilerHash = "";
    let buildHash = "";
    const dependencies = stage(1);
    dependencies.result = await execute(installAction,async()=>{
      checkScaffold(target.dir,files,"install");
      compilerHash = await install(target.dir,offline,task.signal);
      return "Verified locked development packages";
    });
    dependencies.status = "completed";

    const compile = stage(2);
    compile.result = await execute(buildAction,async()=>{
      checkScaffold(target.dir,files,"build");
      buildHash = await build(target.dir,task.signal,compilerHash);
      return "Compiled dist/server.js";
    });
    compile.status = "completed";

    const http = stage(3);
    const evidence = await execute(verifyAction,async()=>{
      checkScaffold(target.dir,files,"run");
      const origin = await launchAndVerify(target.dir,name,task.signal,buildHash);
      return origin+" verified GET /health 200, / 200, /missing 404. Server stopped.";
    });
    http.result = evidence;
    http.status = "completed";
    plan.status = "completed";
    save();
    return {id,directory:target.dir,evidence};
  } catch (error) {
    const cancelled = task.signal.aborted;
    plan.status = cancelled ? "cancelled" : "failed";
    for (const step of plan.steps) {
      if (step.status==="in_progress") {
        step.status="failed";
        step.error=redact(error instanceof Error ? error.message : "Setup failed");
      } else if (step.status==="pending") step.status="skipped";
    }
    for (const action of tracker.getActions()) {
      if (action.status==="running") tracker.updateStatus(action.id,cancelled ? "cancelled" : "failed");
      if (action.status==="approved") tracker.updateStatus(action.id,"cancelled");
      if (action.status==="pending") tracker.updateStatus(action.id,cancelled ? "cancelled" :
        error instanceof Error && error.message==="Project approval timed out" ? "expired" : "rejected");
    }
    save();
    throw error;
  } finally {
    executor.clearStaging();
    delete tracker.onChange;
  }
}
