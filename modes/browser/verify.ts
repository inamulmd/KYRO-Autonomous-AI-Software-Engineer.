import fs from "node:fs";
import path from "node:path";
import {randomUUID} from "node:crypto";
import {TaskRun,limited} from "../agent/agent.js";
import type {Plan,PlanStep} from "../planner/types.js";
import type {ProjectOptions} from "../project/create.js";
import {cleanDisplay} from "../git/review.js";
import {buildSite,type Site} from "./site.js";
import {describe,inspectSite,type Observation} from "./inspect.js";

// Only an unambiguous, measured fixed width is eligible for a local correction.
export function proposeWidthFix(site:Site,reports:Observation[]) {
  const failures=reports.filter(r=>r.issues.length);
  if (failures.length!==1 || failures[0]?.viewport!=="mobile" ||
      failures[0].issues.some(issue=>!issue.startsWith("Horizontal overflow |"))) return;
  const layout=failures[0].layout;
  if (!layout?.target || !/^#[a-zA-Z][\w-]*$/.test(layout.target) ||
      !Number.isInteger(layout.fixedWidth) || layout.fixedWidth<=layout.width) return;
  let candidate:{file:string;after:string}|undefined;
  for (const [file,bytes] of site.files) {
    if (file!==layout.stylesheet || !file.endsWith(".css") || bytes.length>256*1024) continue;
    const css=bytes.toString("utf8");
    // Accept only simple, top-level ID rules. Skip comments, nesting and complex values.
    const rules=new RegExp("(?:^|(?<=}))\\s*"+layout.target+"\\s*\\{([^{}]*)\\}","g");
    for (const match of css.matchAll(rules)) {
      if (candidate) return;
      const prefix=css.slice(0,match.index).replace(/\/\*[\s\S]*?\*\//g,"");
      if (prefix.includes("/*") || match[1]!.includes("/*") ||
        prefix.split("{").length!==prefix.split("}").length) continue;
      if ([...match[1]!.matchAll(/(?:^|;)\s*width\s*:/gi)].length!==1) continue;
      const width=new RegExp("(?:^|;)\\s*width\\s*:\\s*("+layout.fixedWidth+"px)\\s*(?=;|$)","g");
      for (const field of match[1]!.matchAll(width)) {
        const offset=match.index+match[0].indexOf("{")+1+field.index+field[0].indexOf(field[1]!);
        candidate={file,after:css.slice(0,offset)+"min(100%, "+field[1]+")"+css.slice(offset+field[1]!.length)};
      }
    }
  }
  return candidate;
}

export async function verifyBrowser(workspace:string,options:ProjectOptions) {
  return options.store.queue.exclusive(workspace,()=>runExclusive(workspace,options));
}

async function runExclusive(workspace:string,options:ProjectOptions) {
  options.signal.throwIfAborted();
  const site=buildSite(workspace);
  const id="browser_"+randomUUID();
  const directory=path.join(options.store.directory,"browser",id);
  const goal="Verify a local browser flow at desktop and mobile sizes";
  const task=new TaskRun(goal,site.root,options.approve,{signal:options.signal},id);
  const {tracker,executor,signal}=task;
  let step:PlanStep={id:"baseline",description:goal,status:"in_progress",dependencies:[]};
  const plan:Plan={id,goal,status:"in_progress",steps:[step],createdAt:new Date(),updatedAt:new Date()};
  const save=options.store.journal(options.owner,plan,task,undefined,"browser");
  tracker.onChange=save;
  const rounds:Observation[][]=[];
  let patch:ReturnType<typeof proposeWidthFix>;
  try {
    for (const stage of ["baseline","retest"]) {
      tracker.stepId=stage;
      const observed=rounds[0]?.find(r=>r.viewport==="mobile")?.layout;
      if (patch) {
        step={id:stage,description:"Constrain "+observed?.target+" to its container and repeat both viewports",
          status:"in_progress",dependencies:["baseline"]};
        plan.steps.push(step);
        executor.modifyFile(patch.file,patch.after,"browser-css");
      }
      const output=path.join(directory,stage);
      const command=[
        step.description,"Serve the listed assets on temporary loopback HTTP and run their JavaScript in headless Chromium.",
        "Viewports 1280x800 and 390x844. Save local screenshots and report to "+output,
        ...(observed ? ["Measured "+observed.target+" at "+observed.fixedWidth+"px in "+observed.width+"px."] : []),
        JSON.stringify(site.flow,null,2),
      ].join("\n");
      const check=tracker.log({type:"tool_execute",path:"browser",status:"pending",details:{command}});
      options.notify?.(id,step.description);
      const pending=tracker.getPendingMutations();
      if (await limited(signal,300_000,"Browser approval",current=>options.approve([...pending],current))!==true) {
        throw new Error("Browser check rejected.");
      }
      signal.throwIfAborted();
      site.check();
      for (const operation of pending) tracker.updateStatus(operation.id,"approved");
      if (patch) {
        const write=pending.find(a=>a.type==="file_modify")!;
        await executor.executeApproved(write.id,signal,30_000);
        executor.clearStaging();
        site.files.set(patch.file,Buffer.from(patch.after));
      }
      site.check();
      tracker.updateStatus(check.id,"running");
      fs.mkdirSync(output,{recursive:true,mode:0o700});
      const reports=await inspectSite(site,output,AbortSignal.any([signal,AbortSignal.timeout(90_000)]));
      site.check();
      signal.throwIfAborted();
      rounds.push(reports);
      const passed=reports.every(r=>!r.issues.length && r.steps===site.flow.steps.length);
      const evidence=describe(reports)+"\nReport "+path.join(output,"report.json");
      tracker.updateStatus(check.id,passed ? "executed" : "failed",{evidence});
      step.result=evidence;
      options.notify?.(id,describe(reports));
      if (passed) {
        step.status="completed";
        plan.status="completed";
        save();
        return {id,directory,workspace:site.root,rounds,evidence,repairs:rounds.length-1};
      }
      if (stage==="retest") throw new Error("Browser retest failed. "+evidence);
      patch=proposeWidthFix(site,reports);
      if (!patch) throw new Error("Browser flow failed. No unambiguous CSS repair. "+evidence);
      step.status="completed";
      save();
    }
    throw new Error("Browser verification incomplete.");
  } catch (error) {
    plan.status=signal.aborted ? "cancelled" : "failed";
    step.status="failed";
    step.error=cleanDisplay(error instanceof Error ? error.message : "Browser check failed").slice(0,1000);
    for (const a of tracker.getActions()) {
      if (a.status==="running") tracker.updateStatus(a.id,signal.aborted ? "cancelled" : "failed");
      if (a.status==="approved") tracker.updateStatus(a.id,"cancelled");
      if (a.status==="pending") tracker.updateStatus(a.id,signal.aborted ? "cancelled" : "rejected");
    }
    save();
    throw new Error(step.error);
  } finally {
    executor.clearStaging();
    delete tracker.onChange;
  }
}
