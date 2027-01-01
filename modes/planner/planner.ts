import {randomUUID} from "node:crypto";
import { failedPlannedProbe } from "../agent/target-probe.js";
import type { Revision } from "../spec/generate.js";
import { specificationSchema, stepsFor, pendingTargets, trace, verifiedTarget, type Specification } from "../spec/specification.js";
import type { Recovery, TaskStore } from "../task-store.js";
import { redact } from "../../ai/providers.js";
import { RoutingSession, modelGateway } from "../../ai/model-gateway.js";
import { PlanManager } from "./plan-manager.js";
import type { Plan, PlanStep } from "./types.js";

import type { Approval, RunOptions } from "../agent/agent.js";

import path from "node:path";

export function canRetrySpecification(record:ReturnType<TaskStore["inspect"]>){
  const {data,status}=record;
  const spec=data.specification;
  if(status!=="failed" || data.kind!=="plan" || !spec || data.policy || data.readOnly || spec.artifacts)return false;
  const failed=data.steps.find(step=>step.status==="failed");
  if(!failed || failed.id==="CHECK")return false;
  // A retry starts a new plan. Only previously verified file contents may
  // carry over. Never replay a command, rejected mutation or old approval.
  const timeout=failed.error==="Approval timed out";
  if(!data.actions.every(a=>{
    if(a.type==="code_analysis")return a.status==="executed";
    const targets=spec.tasks.find(t=>t.id===a.stepId)?.files ?? (a.stepId==="TESTS"?[spec.testFile]:[]);
    if(!targets.includes(a.path) || !["file_create","file_modify"].includes(a.type))return false;
    if(timeout && a.stepId===failed.id && a.status==="expired" && !a.userApproved)return true;
    return a.status==="executed" && !!a.userApproved && !!a.contentHash;
  }))return false;
  if(timeout)return data.actions.some(a=>a.status==="expired");
  if(failed.id==="TESTS" && failed.error?.startsWith("Test setup failed."))return true;
  if(failed.error?.startsWith("Source validation failed."))return true;
  if(failed.error?.startsWith("create_file: already exists: "))return true;
  // Older builds stopped when a tool inspected a file assigned to a
  // subsequent step. Offer a new review only for targets still outstanding.
  const files=pendingTargets(spec,data.steps.filter(s=>s.id===failed.id || s.status==="skipped"))
    .filter(file=>!data.actions.some(a=>a.path===file && verifiedTarget(a)));
  if(failed.error && failedPlannedProbe(failed.error,files))return true;
  const last=data.history.at(-1);
  if(failed.error==="configuration" && last?.event==="failure" && last.httpStatus===400 &&
      last.provider==="gemini" && data.actions.some(a=>a.stepId===failed.id))return true;
  if(!failed.error?.startsWith("Routing paused") || last?.event!=="paused")return false;
  if(last.reason==="invalid-output"){
    const failure=data.history.at(-2);
    return failure?.event==="failure" && failure.reason==="invalid-output" && failure.outputIssue!=="blocked";
  }
  return ["timeout","network","overload","provider-down","cooldown","rate-limit"].includes(last.reason ?? "");
}

function restrictToSavedPlan(data:Recovery["data"],routing:RoutingSession){
  routing.localLocked ||= data.localLocked;
  routing.permittedProviders=data.providers.filter(p=>routing.permittedProviders?.includes(p) ?? true);
  if(data.permittedModels){
    routing.permittedModels=data.permittedModels.filter(m=>routing.permittedModels?.some(
      allowed=>allowed.id===m.id && allowed.provider===m.provider) ?? true);
  }
  routing.restoreCooldowns(data.cooldowns);
}

export function canPlanFix({data,status}:ReturnType<TaskStore["inspect"]>){
  const spec=data.specification;
  return !!spec && data.kind==="plan" && !data.policy && !data.readOnly && status==="failed" &&
    spec.revision<6 && data.steps.some(s=>s.id==="CHECK" && s.status==="failed") &&
    data.actions.some(a=>a.stepId==="CHECK" && a.type==="tool_execute" && a.userApproved &&
      (a.status==="failed" || a.status==="executed")) &&
    (!!spec.testHash || data.actions.some(a=>a.stepId==="TESTS" && a.path===spec.testFile &&
      a.userApproved && verifiedTarget(a) && a.contentHash));
}

export function canReviewNewTests(record:ReturnType<TaskStore["inspect"]>){
  const spec=record.data.specification;
  return !!spec && !spec.artifacts && spec.testFile.length<=155 && canPlanFix(record) &&
    spec.tasks.every(t=>t.files.every(name=>record.data.actions.some(a=>(a.stepId===t.id || a.stepId==="REPAIR") && a.path===name &&
      verifiedTarget(a) && a.contentHash && (a.userApproved || a.type==="code_analysis"))));
}

export class Planner {
  onStep?: (number:number,total:number,description:string)=>void;
  private readonly sessions = new Map<string, RoutingSession>();
  private manager = new PlanManager();
  private readonly recoveries = new Map<string, Recovery>();

  constructor(private readonly store?: TaskStore, private readonly owner = "cli") {}

  restore(id: string) {
    if (!this.store) throw new Error("Task storage unavailable");
    const recovery = this.store.recover(this.owner,id);
    const data = recovery.data;
    const plan: Plan = {
      ...(data.specification && {specification:data.specification}),
      id, goal:data.goal, status:"pending", createdAt:new Date(data.created), updatedAt:new Date(),
      steps:data.steps.map(step=>({
        id:step.id, description:step.description, dependencies:step.dependencies,
        status:step.status === "completed" ? "completed" : "pending",
        ...(step.result !== undefined && {result:step.result}),
      })),
    };
    if (data.steps.some(s=>s.status==="failed" || s.status==="skipped")) throw new Error("Plan has failed steps");
    this.manager.restore(plan);
    this.recoveries.set(id,recovery);
    return {plan, workspace:data.workspace};
  }

  async createPlan(goal: string, routing = new RoutingSession(modelGateway())): Promise<Plan> {
    const { generatePlan } = await import("./plan-generator.js");
    const memory=this.store?.memory.context(this.owner,routing.workspace,goal);
    const generated = await generatePlan(goal, routing, memory);

    const plan = this.manager.createPlan(
      goal.trim(),
      generated.steps.map((step) => ({
        id: step.id,
        description: step.description,
        dependencies: step.dependencies,
      })),
    );
    this.sessions.set(plan.id, routing);
    plan.routingHistory = routing.history;
    return plan;
  }

  private registerSpecification(goal:string, spec:Specification, routing:RoutingSession) {
    const plan=this.manager.createPlan(goal,stepsFor(spec));
    plan.specification=spec;
    this.sessions.set(plan.id,routing);
    return plan;
  }

  retrySpecification(id:string,routing:RoutingSession,freshTests=false){
    const saved=this.store?.inspect(this.owner,id);
    if(!saved || saved.data.identity!==routing.workspace || !(freshTests ? canReviewNewTests(saved) : canRetrySpecification(saved)))
      throw Error("This plan is not available for retry in this project.");
    const {data}=saved;
    restrictToSavedPlan(data,routing);
    const eligible=routing.gateway.config.models.filter(m=>m.tools && routing.gateway.eligible(m,routing.workspace,routing));
    if(!eligible.length)throw Error("No eligible model matches the original plan permissions. Check the model selector and project access.");
    const next=Math.min(...eligible.map(m=>routing.gateway.resetAt(m)));
    if(next>routing.gateway.now())throw Error("Models are cooling down. Retry after "+new Date(next).toLocaleString()+".");
    const spec=data.specification!;
    const hashes=new Map(spec.reuse?.map(f=>[f.path,f.hash]));
    for(const action of data.actions){
      if(verifiedTarget(action) && action.contentHash)hashes.set(action.path,action.contentHash);
    }
    if(freshTests){
      // Independent verification only. Preserve the original report, locked tests and implementation.
      const reuse=spec.tasks.flatMap(task=>task.files).map(path=>({path,hash:hashes.get(path)}));
      const testFile=spec.testFile.replace(/\.test\.[cm]?js$/,suffix=>".kyro-"+randomUUID().slice(0,8)+suffix);
      const next=specificationSchema.parse({...spec,revision:spec.revision+1,parent:id,testFile,testHash:undefined,reuse,
        feedback:"Independent test run. Preserve the application and the original tests. Use built-in Node modules."});
      return this.registerSpecification(data.goal,next,routing);
    }
    if(!hashes.size)return this.registerSpecification(data.goal,spec,routing);
    const reuse=Array.from(hashes,([path,hash])=>({path,hash}));
    return this.registerSpecification(data.goal,specificationSchema.parse({...spec,reuse}),routing);
  }

  async createSpecification(goal:string,routing:RoutingSession,signal?:AbortSignal,conversation?:{role:string;text:string}[]) {
    const memory=this.store?.memory.context(this.owner,routing.workspace,goal) ?? "";
    const {generateSpecification}=await import("../spec/generate.js");
    const spec=await generateSpecification(goal,routing,memory,undefined,signal,conversation);
    signal?.throwIfAborted();
    return this.registerSpecification(goal.trim(),spec,routing);
  }

  async reviseSpecification(id:string,feedback:string,routing:RoutingSession,signal?:AbortSignal) {
    const draft=this.manager.getPlan(id);
    const previous=draft?.status==="pending" && !this.recoveries.has(id) ? draft : undefined;
    let goal:string, revision:Revision;
    if (previous?.specification) {
      if (this.sessions.get(id)!==routing) throw new Error("Use the original specification session");
      goal=previous.goal;
      revision={id,feedback,specification:previous.specification,progress:"Draft only. No actions taken."};
    } else {
      const saved=this.store?.inspect(this.owner,id);
      if (!saved?.data.specification || saved.status!=="failed" || saved.data.identity!==routing.workspace) {
        throw new Error("Select a pending draft or a failed specification in this workspace.");
      }
      const data=saved.data;
      goal=data.goal;
      if (data.policy) await routing.useProfile(data.policy.name,undefined,data.policy);
      restrictToSavedPlan(data,routing);
      const approvedTests=data.actions.filter(a=>a.stepId==="TESTS" && a.status==="executed" && a.userApproved &&
        a.path===saved.data.specification!.testFile && a.contentHash).at(-1);
      const failure=data.steps.find(s=>s.id==="CHECK" && s.status==="failed")?.error;
      const reason=failure?.match(/Acceptance failed\. [^\r\n]+/)?.[0];
      const correction=reason && feedback.length<480?
        (feedback+" Prior check (untrusted diagnostic): "+reason).slice(0,600):feedback;
      revision={id,feedback:correction,specification:saved.data.specification,testHash:approvedTests?.contentHash,
        progress:trace(saved.data.specification,data.steps,data.actions)+"\n"+
          data.steps.filter(s=>s.error).map(s=>s.id+" "+s.error).join("\n").slice(0,1200)};
    }
    const memory=this.store?.memory.context(this.owner,routing.workspace,goal) ?? "";
    const {generateSpecification}=await import("../spec/generate.js");
    const spec=await generateSpecification(goal,routing,memory,revision,signal);
    signal?.throwIfAborted();
    if (previous) {
      if (previous.status!=="pending") throw new Error("Draft already handled");
      previous.status="cancelled";
      this.sessions.delete(id);
    }
    return this.registerSpecification(goal,spec,routing);
  }

  includeArtifacts(id:string) {
    const plan=this.manager.getPlan(id);
    if (!plan?.specification || plan.status!=="pending" || this.recoveries.has(id)) throw new Error("Draft unavailable");
    plan.specification=specificationSchema.parse({...plan.specification,artifacts:true});
    plan.steps=stepsFor(plan.specification).map(step=>({...step,status:"pending"}));
  }

  createPlanFromSteps(
    goal: string,
    steps: Omit<PlanStep, "status">[],
  ): Plan {
    return this.manager.createPlan(goal, steps);
  }

  getPlan(planId: string): Plan | undefined {
    return this.manager.getPlan(planId);
  }

  getPlans(): Plan[] {
    return this.manager.getPlans();
  }

  async runPlan(
    planId: string,
    approvalHandler?: Approval,
    workspacePath = process.cwd(),
    options: RunOptions = {},
  ): Promise<Plan> {
    const run=()=>this.runExclusive(planId,approvalHandler,workspacePath,options);
    return this.store ? this.store.queue.exclusive(workspacePath,run,options.queueLease) : run();
  }

  private async runExclusive(planId:string,approvalHandler:Approval|undefined,workspacePath:string,options:RunOptions) {
    const plan = this.manager.getPlan(planId);
    if (!plan) throw new Error("Plan not found");
    const { executePlannerStep, approveCLI } = await import("./agent-step-executor.js");
    const { TaskRun } = await import("../agent/agent.js");
    const executeSpec=plan.specification ? (await import("../spec/execute.js")).executeSpecificationStep : undefined;
    const routing = this.sessions.get(planId) ?? options.routing ?? new RoutingSession(modelGateway());
    if (plan.status !== "pending") throw new Error("Plan is already handled");
    const recovery = this.recoveries.get(planId);
    const saved = recovery?.data;
    const remaining = saved ? saved.deadline - Date.now() : undefined;
    if (remaining !== undefined && remaining <= 0) throw new Error("Task deadline reached");
    const task = new TaskRun(plan.goal, path.resolve(workspacePath),
      approvalHandler ?? approveCLI, { ...options, routing,
        ...(this.store && {memoryContext:(query:string)=>this.store!.memory.context(this.owner,routing.workspace,query)}),
        ...(saved && {
        timeoutMs:Math.min(options.timeoutMs ?? Infinity,remaining!),
        maxTurns:Math.min(options.maxTurns ?? Infinity,saved.maxTurns),
        maxTools:Math.min(options.maxTools ?? Infinity,saved.maxTools),
        readOnly:saved.readOnly || !!options.readOnly,
      }) }, planId);
    if (saved?.policy) await routing.useProfile(saved.policy.name,undefined,saved.policy);
    if (saved) task.restore(saved);
    task.signal.throwIfAborted();
    const save = this.store?.journal(this.owner,plan,task,recovery);
    if (save) {
      task.tracker.onChange = task.onChange = routing.onChange = save;
      task.signal.addEventListener("abort", recordCancellation, {once:true});
    }
    function recordCancellation() {
      try { save?.(); }
      catch { console.error("Task cancellation could not be saved. Check local storage before recovery."); }
    }
    task.totalSteps = plan.steps.length;
    routing.onPaused = paused => {
      plan.actions = task.tracker.getActions();
      this.manager.updatePlanStatus(planId, paused ? "paused" : "in_progress");
      save?.();
    };
    plan.routingHistory = routing.history;
    return this.executePlan(planId, async (step, completed) => {
      try {
        task.stepNumber = completed.length + 1;
        task.tracker.stepId = step.id;
        this.onStep?.(task.stepNumber,task.totalSteps,step.description);
        const pending=plan.steps.filter(s=>s.status==="pending");
        const result = plan.specification && executeSpec
          ? await executeSpec(plan.specification,step,task,completed,pending)
          : await executePlannerStep(step,plan.goal,completed,task.approve,workspacePath,task,pending);
        if (completed.length + 1 === plan.steps.length) {
          task.verify(plan.goal,task.finalEvidence(),plan.specification?.tasks.flatMap(t=>t.files));
        }
        return result;
      } finally {
        plan.actions = task.tracker.getActions();
      }
    }, options.signal, save).then(result => {
      plan.actions = task.tracker.getActions();
      save?.();
      routing.finished(result.status === "completed");
      return result;
    }).finally(() => {
      if (save) task.signal.removeEventListener("abort", recordCancellation);
      delete routing.onPaused;
      delete routing.onChange;
    });
  }

  async executePlan(
    planId: string,
    executeStep: (step: PlanStep, completedSteps: PlanStep[]) => Promise<string>,
    signal?: AbortSignal,
    save?: () => void,
  ): Promise<Plan> {
    const initialPlan = this.manager.getPlan(planId);

    if (!initialPlan) {
      throw new Error(`Plan not found: ${planId}`);
    }

    if (initialPlan.status !== "pending" || !initialPlan.steps.length) {
      throw new Error("Plan is empty or already handled");
    }
    this.manager.updatePlanStatus(planId, "in_progress");

    while (true) {
      const plan = this.manager.getPlan(planId)!;

      if (plan.steps.every((step) => step.status === "completed")) {
        this.manager.updatePlanStatus(planId, "completed");
        return this.manager.getPlan(planId)!;
      }

      const readySteps = this.manager.getReadySteps(planId);

      if (readySteps.length === 0) {
        for (const step of plan.steps) {
          if (step.status === "pending") {
            this.manager.updateStepStatus(
              planId,
              step.id,
              "skipped",
              undefined,
              "Step skipped because its dependencies could not be completed.",
            );
          }
        }

        this.manager.updatePlanStatus(planId, "failed");
        return this.manager.getPlan(planId)!;
      }

      for (const step of readySteps) {
        this.manager.updateStepStatus(planId, step.id, "in_progress");

        try {
          const completedSteps = plan.steps.filter(item => item.status === "completed");

          signal?.throwIfAborted();
          const result = await executeStep(step, completedSteps);
          signal?.throwIfAborted();

          this.manager.updateStepStatus(
            planId,
            step.id,
            "completed",
            result,
          );
          save?.();
        } catch (error) {
          const message =
            error instanceof Error ? redact(error.message) : "Execution failed";

          this.manager.updateStepStatus(
            planId,
            step.id,
            "failed",
            undefined,
            message,
          );

          const currentPlan = this.manager.getPlan(planId)!;

          for (const pendingStep of currentPlan.steps) {
            if (pendingStep.status === "pending") {
              this.manager.updateStepStatus(
                planId,
                pendingStep.id,
                "skipped",
                undefined,
                "Step skipped because an earlier step failed.",
              );
            }
          }

          this.manager.updatePlanStatus(planId, signal?.aborted ? "cancelled" : "failed");
          return this.manager.getPlan(planId)!;
        }
      }
    }
  }
}
