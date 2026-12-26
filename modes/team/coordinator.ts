import {randomUUID} from "node:crypto";
import {modelGateway,RoutingSession} from "../../ai/model-gateway.js";
import {supportsLocal} from "../../ai/providers.js";
import {limited,TaskRun} from "../agent/agent.js";
import {cleanDisplay} from "../git/review.js";
import type {Plan,PlanStep} from "../planner/types.js";
import type {ProjectOptions} from "../project/create.js";
import {mergeChecks,snapshot,type Review} from "./contract.js";
import {Delegates,type Fixture} from "./delegate.js";
import {verify} from "./verify.js";

interface Options extends ProjectOptions {
  solo?:boolean;
  routing?:RoutingSession;
  fixture?:Fixture;
  confirmContext?:(summary:string,signal:AbortSignal)=>Promise<boolean>;
}

export function runTeam(workspace:string,options:Options) {
  return options.store.queue.exclusive(workspace,()=>coordinate(workspace,options));
}

async function coordinate(workspace:string,options:Options) {
  const start=performance.now();
  options.signal.throwIfAborted();
  const site=snapshot(workspace);
  const {context}=site;
  const routing=options.routing ?? new RoutingSession(modelGateway());
  if (routing.policy?.paid || routing.requests) throw new Error("Use a fresh free routing session for team tasks");
  routing.requestLimit=Math.min(routing.requestLimit,6);
  routing.tokenLimit=Math.min(routing.tokenLimit,48000);
  const id="team_"+randomUUID();
  const task=new TaskRun(context.goal,site.root,options.approve,{routing,signal:options.signal,timeoutMs:600000},id);
  const {signal,tracker,executor}=task;
  if (!options.fixture) {
    const allowed=routing.gateway.config.models.filter(m=>m.structured &&
      routing.gateway.eligible(m,routing.workspace,routing) &&
      (supportsLocal(m,"code") || (!options.solo && supportsLocal(m,"review"))));
    if (!allowed.some(m=>supportsLocal(m,"code")) ||
        (!options.solo && !allowed.some(m=>supportsLocal(m,"review"))))
      throw new Error("Choose free structured models for code and review, or run with --solo.");
    const models=allowed.map(({id,provider})=>({id,provider}));
    const summary=[
      options.solo ? "Solo coding task" : "Coding and independent review task",
      context.goal,"Workspace "+site.root,"Selected source "+context.file+" | export "+context.entry,
      "These models can receive the source, goal, examples, proposals and development feedback:",
      ...models.map(m=>m.provider+" / "+m.id),
      "Hidden acceptance cases remain local. Up to 6 free requests. Verification and edits need separate approvals.",
    ].join("\n");
    if (!options.confirmContext || await limited(signal,300000,"Context approval",
      current=>options.confirmContext!(cleanDisplay(summary),current))!==true) throw new Error("Context sharing declined");
    signal.throwIfAborted();
    site.checkInputs();
    routing.permittedModels=models;
  }
  const agents=new Delegates(routing,options.fixture);
  const plan:Plan={id,goal:context.goal,status:"in_progress",steps:[],createdAt:new Date(),updatedAt:new Date()};
  function stage(name:string,description:string):PlanStep {
    const last=plan.steps.at(-1);
    const step:PlanStep={id:name,description,status:"in_progress",dependencies:last ? [last.id] : []};
    plan.steps.push(step);
    tracker.stepId=name;
    return step;
  }
  let step=stage("draft","Coder proposes "+context.file);
  const save=options.store.journal(options.owner,plan,task,undefined,"team");
  tracker.onChange=routing.onChange=save;
  const finish=(result:string)=>{
    step.status="completed";
    const role=step.id==="review" ? agents.stats.reviewer :
      step.id==="draft" || step.id==="revise" ? agents.stats.coder : undefined;
    step.result=result+(role ? " | cumulative "+role.requests+" requests, "+role.tokens+" reported tokens, "+role.ms+"ms" : "");
    save();
  };
  const next=(name:string,description:string)=>{
    step=stage(name,description);
    save();
    options.notify?.(id,description);
  };
  let approvals=0,checks=0;
  const report=(passed:number,completed:boolean)=>({
    id,mode:options.solo ? "solo" : "team",completed,elapsedMs:Math.round(performance.now()-start),
    passed,total:site.acceptance.length,checks,approvals,roles:agents.stats,
    costMicros:routing.costMicros,tokens:routing.reportedTokens,missingUsage:routing.missingUsage,
  });
  try {
    options.notify?.(id,step.description);
    let draft=await agents.call({role:"coder",context},signal);
    site.checkInputs();
    if (draft.source===context.source) throw new Error("Coder returned unchanged source");
    finish("One proposed replacement");
    let review:Review={summary:"Solo run",probes:[]};
    let cases=context.examples;
    if (!options.solo) {
      next("review","Reviewer proposes independent boundary checks");
      review=await agents.call({role:"reviewer",context,candidate:draft.source},signal);
      site.checkInputs();
      cases=mergeChecks(site,review);
      finish(review.summary+" | "+(cases.length-context.examples.length)+" additional checks");
    }

    for (let round=1;round<=2;round++) {
      next("verify"+round,"Verify candidate "+round+" in isolated Node processes");
      const command=[
        "Run the following proposed module with Node --permission in a temporary directory.",
        "Only approve trusted code. Network access is possible. The process runs under your account.",
        "Run examples and reviewer probes, then independent acceptance checks on the final candidate.",
        "Target "+context.file+" | export "+context.entry,
        "Reviewer "+review.summary,"Checks "+JSON.stringify(cases),
        "Acceptance cases "+site.acceptance.length,"Proposed module",draft.source,
      ].join("\n");
      const run=tracker.log({type:"tool_execute",path:"team-verify",status:"pending",details:{command}});
      approvals++;
      if (await limited(signal,300000,"Verification approval",current=>options.approve([run],current))!==true) {
        throw new Error("Candidate execution rejected");
      }
      signal.throwIfAborted();
      site.checkInputs();
      tracker.updateStatus(run.id,"approved");
      tracker.updateStatus(run.id,"running");
      checks++;
      const failures=await verify(draft.source,context.entry,cases,signal);
      site.checkInputs();
      const evidence=(cases.length-failures.length)+"/"+cases.length+" development checks";
      if (failures.length && round===1) {
        tracker.updateStatus(run.id,"executed",{evidence});
        finish(evidence+" | revision requested for "+failures.map(f=>f.name).join(", "));
        next("revise","Coder addresses observed failures");
        const previous=draft.source;
        draft=await agents.call({role:"coder",context,revision:{previous,failures}},signal);
        site.checkInputs();
        if (previous===draft.source || draft.source===context.source) throw new Error("No progress on revision");
        finish("Revised candidate");
        continue;
      }
      checks++;
      const failed=await verify(draft.source,context.entry,site.acceptance,signal);
      site.checkInputs();
      const passed=site.acceptance.length-failed.length;
      const result=evidence+" | "+passed+"/"+site.acceptance.length+" acceptance checks";
      const ok=!failures.length && !failed.length;
      tracker.updateStatus(run.id,ok ? "executed" : "failed",{evidence:result});
      if (!ok) {
        step.status="failed";
        step.error=result+" | failed "+[...failures,...failed].map(f=>f.name).join(", ");
        plan.status="failed";
        save();
        return report(passed,false);
      }
      finish(result);
      next("apply","Review verified diff for "+context.file);
      approvals++;
      await task.runFixed(()=>executor.modifyFile(context.file,draft.source,"team-write"),()=>site.checkInputs());
      site.checkInputs(draft.source);
      task.verify("Review applied changes",tracker.getActions().filter(a=>a.type==="file_modify"));
      plan.status="completed";
      finish("Verified exact file contents | "+result);
      return report(passed,true);
    }
    throw new Error("Team verification incomplete");
  } catch (error) {
    const reason=cleanDisplay(error instanceof Error ? error.message : "Team execution failed").slice(0,500);
    plan.status=signal.aborted ? "cancelled" : "failed";
    step.status="failed";
    step.error=reason;
    for (const a of tracker.getActions()) {
      if (a.status==="pending") tracker.updateStatus(a.id,signal.aborted ? "cancelled" : "rejected");
      if (a.status==="approved") tracker.updateStatus(a.id,"cancelled");
      if (a.status==="running") tracker.updateStatus(a.id,signal.aborted ? "cancelled" : "failed");
    }
    save();
    throw new Error(reason);
  } finally {
    delete tracker.onChange;
    delete routing.onChange;
    executor.clearStaging();
  }
}
