import { randomUUID } from "node:crypto";
import type { RoutingSession } from "../../ai/model-gateway.js";
import { redact } from "../../ai/providers.js";
import { contentDigest } from "../agent/action-tracker.js";
import { TaskRun, limited } from "../agent/agent.js";
import type { Plan, PlanStep } from "../planner/types.js";
import type { ProjectOptions } from "../project/create.js";
import { install, installation } from "../project/runtime.js";
import { commandSummary, observe, type Observation } from "./checks.js";
import { diagnose } from "./diagnose.js";
import { repairWorkspace } from "./workspace.js";

interface RepairOptions extends ProjectOptions {
  maxRepairs?: number;
  routing?: RoutingSession;
}

function signature(report:Observation) {
  return contentDigest(JSON.stringify([report.failure,report.failed,
    report.message.replace(/\s+/g," ").replace(/:\d+:\d+/g,"").replace(/\(\d+,\d+\)/g,"")]));
}

function compare(previous:Observation,current:Observation) {
  if (previous.built && !current.built) throw new Error("Regression: the build no longer passes");
  const regressed = previous.passed.find(test=>!current.passed.includes(test));
  if (regressed) throw new Error("Regression: previously passing test lost: "+regressed);
  if (!current.failure && previous.failed.some(test=>!current.passed.includes(test))) {
    throw new Error("Missing evidence that the original failing tests passed");
  }
}

export async function repairProject(input:string,options:RepairOptions) {
  return options.store.queue.exclusive(input,()=>runExclusive(input,options));
}

async function runExclusive(input:string,options:RepairOptions) {
  const {store,owner,signal,approve,notify,offline=false,maxRepairs=3} = options;
  if (!Number.isInteger(maxRepairs) || maxRepairs<1 || maxRepairs>3) throw new Error("Repair limit must be 1 to 3");
  signal.throwIfAborted();
  const project = repairWorkspace(input);
  const id = "repair_"+randomUUID();
  const goal = "Diagnose and repair the TypeScript project without changing its tests";
  const task = new TaskRun(goal,project.root,approve,{signal,...(options.routing && {routing:options.routing})},id);
  const {tracker,routing,executor} = task;
  routing.requestLimit = Math.min(routing.requestLimit,6);
  routing.tokenLimit = Math.min(routing.tokenLimit,32_000);
  const initial:PlanStep = {id:"baseline",description:"Check original project",status:"in_progress",dependencies:[]};
  const plan:Plan = {id,goal,status:"in_progress",steps:[initial],createdAt:new Date(),updatedAt:new Date()};
  const save = store.journal(owner,plan,task,undefined,"repair");
  tracker.onChange = routing.onChange = save;
  const seen = new Set<string>();
  const changes = new Set([...project.files].map(([file,body])=>contentDigest(file+"\0"+body)));
  const history:string[]=[];
  const checks = commandSummary(project);
  let step = initial;
  let report:Observation|undefined;
  let repairs = 0;

  async function approveRound() {
    const pending = tracker.getPendingMutations();
    const accepted = await limited(task.signal,300_000,"Repair approval",current=>approve([...pending],current));
    task.signal.throwIfAborted();
    if (accepted!==true) throw new Error("Repair rejected");
    project.check();
    for (const action of pending) tracker.updateStatus(action.id,"approved");
  }

  try {
    for (;;) {
      project.check();
      task.signal.throwIfAborted();
      let patch:Awaited<ReturnType<typeof diagnose>>|undefined;
      let reinstall = false;
      if (report) {
        if (repairs>=maxRepairs) throw new Error("Repair attempt limit reached");
        repairs++;
        step = {id:"repair-"+repairs,description:"Repair "+report.failure+" failure and rerun original checks",
          status:"in_progress",dependencies:[step.id]};
        plan.steps.push(step);
        save();
        tracker.stepId = step.id;
        if (report.failure==="dependency" && project.needsInstall()) {
          reinstall = true;
          step.description="Restore missing locked dependencies and retest";
        } else {
          patch = await diagnose(project,report,routing,task.signal,history);
          project.check();
          const key = contentDigest(patch.file+"\0"+patch.updated);
          if (changes.has(key)) throw new Error("Repeated correction or source cycle blocked");
          changes.add(key);
          step.description=patch.diagnosis;
          executor.modifyFile(patch.file,patch.updated,step.id+"-patch");
        }
        history.push(step.description);
      }
      tracker.stepId = step.id;
      const installAction = reinstall ? tracker.log({
        type:"tool_execute",path:"dependencies",status:"pending",details:{command:"npm "+installation(offline).join(" ")},
      }) : undefined;
      const diagnostic = report?.message.split("\n").find(line=>/error TS\d+|not ok|Error:/.test(line));
      const context = diagnostic ? "Observed "+diagnostic.slice(0,240)+"\n" : "";
      const check = tracker.log({
        type:"tool_execute",path:"checks",status:"pending",
        details:{command:context+step.description+"\n"+checks},
      });
      notify?.(id,step.description);
      await approveRound();
      if (patch) {
        const mutation = tracker.getActions().find(action=>action.details.toolCallId===step.id+"-patch")!;
        await executor.executeApproved(mutation.id,task.signal,30_000);
        executor.clearStaging();
        project.files.set(patch.file,patch.updated);
      }
      if (installAction) {
        task.signal.throwIfAborted();
        if (!project.needsInstall()) throw new Error("Dependencies changed after approval");
        tracker.updateStatus(installAction.id,"running");
        await install(project.root,offline,task.signal);
        tracker.updateStatus(installAction.id,"executed",{evidence:"Verified locked packages"});
      }
      project.check();
      task.signal.throwIfAborted();
      tracker.updateStatus(check.id,"running");
      const next:Observation = project.needsInstall()
        ? {failure:"dependency",message:"Missing node_modules for the locked KYRO project",passed:[],failed:[],built:false}
        : await observe(project,task.signal);
      task.signal.throwIfAborted();
      project.check();
      const evidence = next.failure ? next.failure+" failure: "+next.message.slice(0,500) : next.message;
      tracker.updateStatus(check.id,next.failure ? "failed" : "executed",{evidence});
      step.result = evidence;
      notify?.(id,next.failure ? "Detected "+next.failure+" failure" : next.message);
      if (report) compare(report,next);
      step.status="completed";
      save();
      if (!next.failure) {
        plan.status="completed";
        save();
        if (routing.requests) routing.finished(true);
        return {id,directory:project.root,repairs,evidence:next.message};
      }
      const failureKey=signature(next);
      if (seen.has(failureKey)) throw new Error("Repeated failure after repair. Stopping.");
      seen.add(failureKey);
      report=next;
    }
  } catch (error) {
    const cancelled=task.signal.aborted;
    plan.status=cancelled ? "cancelled" : "failed";
    step.status="failed";
    step.error=redact(error instanceof Error ? error.message : "Repair failed").slice(0,800);
    for (const action of tracker.getActions()) {
      if (action.status==="running") tracker.updateStatus(action.id,cancelled ? "cancelled" : "failed");
      if (action.status==="approved") tracker.updateStatus(action.id,"cancelled");
      if (action.status==="pending") tracker.updateStatus(action.id,cancelled ? "cancelled" :
        step.error==="Repair approval timed out" ? "expired" : "rejected");
    }
    save();
    if (routing.requests) routing.finished(false);
    throw error;
  } finally {
    executor.clearStaging();
    delete tracker.onChange;
    delete routing.onChange;
  }
}
