import { PlanManager } from "./plan-manager.js";
import type { Plan, PlanStep } from "./types.js";

import type { Approval, RunOptions } from "../agent/agent.js";

import path from "node:path";

export class Planner {
  private manager = new PlanManager();

  async createPlan(goal: string): Promise<Plan> {
    const { generatePlan } = await import("./plan-generator.js");
    const generated = await generatePlan(goal);

    return this.manager.createPlan(
      goal.trim(),
      generated.steps.map((step) => ({
        id: step.id,
        description: step.description,
        dependencies: step.dependencies,
      })),
    );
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
    const plan = this.manager.getPlan(planId);
    if (!plan) throw new Error("Plan not found");
    const { executePlannerStep, approveCLI } = await import("./agent-step-executor.js");
    const { TaskRun } = await import("../agent/agent.js");
    const task = new TaskRun(plan.goal, path.resolve(workspacePath),
      approvalHandler ?? approveCLI, options, planId);
    return this.executePlan(planId, async (step, completed) => {
      try {
        const result = await executePlannerStep(step, plan.goal, completed,
          task.approve, workspacePath, task);
        if (completed.length + 1 === plan.steps.length) task.verify(plan.goal);
        return result;
      } finally {
        plan.actions = task.tracker.getActions();
      }
    }, options.signal);
  }

  async executePlan(
    planId: string,
    executeStep: (step: PlanStep, completedSteps: PlanStep[]) => Promise<string>,
    signal?: AbortSignal,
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
        } catch (error) {
          const message =
            error instanceof Error ? error.message : String(error);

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
