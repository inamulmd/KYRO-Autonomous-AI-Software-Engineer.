import { confirm } from "@clack/prompts";
import { TaskRun, type Approval } from "../agent/agent.js";
import type { PlanStep } from "./types.js";

export const approveCLI: Approval = async (actions, signal) => {
  for (const a of actions) {
    console.log(JSON.stringify({
      task: a.taskId, workspace: a.workspace, type: a.type, path: a.path, command: a.details.command,
      before: a.details.before, after: a.details.after,
    }, null, 2));
  }
  return await confirm({ message: "Approve these actions?", signal }) === true;
};

export async function executePlannerStep(
  step: PlanStep, planGoal: string, completedSteps: PlanStep[],
  approvalHandler: Approval = approveCLI, workspacePath = process.cwd(),
  task = new TaskRun(planGoal, workspacePath, approvalHandler),
  pending: PlanStep[] = [],
  scope?: {instructions:string;files:string[]},
): Promise<string> {
  const previous = completedSteps.map(s =>
    `${s.id}: ${s.description}\n${s.result?.slice(0, 1200)}`
  ).join("\n");
  const remaining = pending.map(s => s.id + ": " + s.description).join("\n");
  const verified = task.tracker.getActions().filter(a => a.status === "executed" && a.evidence)
    .map(a => [a.type, a.path, a.evidence]);
  return task.step(
    `Original goal and constraints:\n${planGoal}\nCompleted steps:\n${previous || "None"}
Verified prior operations: ${JSON.stringify(verified)}
${scope?.instructions ?? ""}
Pending steps for context only:
${remaining || "None"}
Complete only this step and provide tool evidence:\n${step.description}`,
    step.description,scope?.files,
  );
}
