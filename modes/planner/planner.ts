import type { Revision } from "../spec/generate.js";
import { specificationSchema, stepsFor, trace, type Specification } from "../spec/specification.js";
import type { Recovery, TaskStore } from "../task-store.js";
import { redact } from "../../ai/providers.js";
import { RoutingSession, modelGateway } from "../../ai/model-gateway.js";
import { PlanManager } from "./plan-manager.js";
import type { Plan, PlanStep } from "./types.js";

import type { Approval, RunOptions } from "../agent/agent.js";

import path from "node:path";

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

  async createSpecification(goal:string,routing:RoutingSession,signal?:AbortSignal) {
    const memory=this.store?.memory.context(this.owner,routing.workspace,goal) ?? "";
    const {generateSpecification}=await import("../spec/generate.js");
    const spec=await generateSpecification(goal,routing,memory,undefined,signal);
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
      routing.localLocked ||= data.localLocked;
      routing.permittedProviders=data.providers.filter(provider=>routing.permittedProviders?.includes(provider) ?? true);
      const approvedTests=data.actions.filter(a=>a.stepId==="TESTS" && a.status==="executed" && a.userApproved &&
        a.path===saved.data.specification!.testFile && a.contentHash).at(-1);
      revision={id,feedback,specification:saved.data.specification,testHash:approvedTests?.contentHash,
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
        if (completed.length + 1 === plan.steps.length) task.verify(plan.goal);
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
