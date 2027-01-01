import { reviewActions } from "../git/review.js";
import { confirm, multiselect } from "@clack/prompts";
import { TaskRun, type Approval } from "../agent/agent.js";
import type { PlanStep } from "./types.js";

export const approveCLI: Approval = async (actions, signal) => {
  console.log("Task",actions[0]?.taskId,"in",actions[0]?.workspace);
  console.log(reviewActions(actions));
  return await confirm({ message: "Approve these actions?", signal }) === true;
};

approveCLI.selectFiles=async (actions,signal)=>{
  console.log("Task",actions[0]?.taskId,"in",actions[0]?.workspace);
  console.log(reviewActions(actions));
  const chosen=await multiselect({
    message:"Select files to approve. A partial selection applies those files and stops the task.",
    options:actions.map(a=>({value:a.id,label:a.type+" "+a.path})),required:false,signal,
  });
  return Array.isArray(chosen) ? chosen : [];
};

export async function executePlannerStep(
  step: PlanStep, planGoal: string, completedSteps: PlanStep[],
  approvalHandler: Approval = approveCLI, workspacePath = process.cwd(),
  task = new TaskRun(planGoal, workspacePath, approvalHandler),
  pending: PlanStep[] = [],
  scope?: {instructions:string;files:string[];laterFiles:readonly string[];validateWrite?:(file:string,content:string)=>string|undefined},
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
    step.description,scope?.files,scope?.validateWrite,{laterFiles:scope?.laterFiles ?? []},
  );
}
