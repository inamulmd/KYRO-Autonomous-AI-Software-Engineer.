import { contentDigest } from "../agent/action-tracker.js";
import { randomUUID } from "node:crypto";
import type { TaskRun } from "../agent/agent.js";
import type { PlanStep } from "../planner/types.js";
import { executePlannerStep } from "../planner/agent-step-executor.js";
import { artifacts, checkCommand, verifiedTarget, verifyTests, type Specification } from "./specification.js";

export async function executeSpecificationStep(spec:Specification,step:PlanStep,task:TaskRun,
  completed:PlanStep[],pending:PlanStep[]) {
  const actions=()=>task.tracker.getActions().filter(a=>a.stepId===step.id && a.status==="executed");
  const written=(file:string)=>actions().some(a=>a.path===file && verifiedTarget(a));
  if (step.id==="DOCS") {
    const entries=Object.entries(artifacts(spec)).filter(([file])=>!written(file));
    if (entries.length) await task.runFixed(()=>{
      for (const [file,body] of entries) task.executor.createFile(file,body,randomUUID());
    });
    return "Created specification documents.";
  }
  function verifyBaseline() {
    if (!spec.testHash) return;
    const body=task.executor.getEffectiveText(spec.testFile);
    if (!body || contentDigest(body)!==spec.testHash) throw new Error("Original acceptance tests changed. Review the workspace.");
  }
  verifyBaseline();
  if (step.id==="TESTS" && spec.testHash) return "Reused unchanged acceptance tests from the prior run.";
  if (step.id==="CHECK") {
    if (actions().length) throw new Error("Interrupted acceptance report. Review the run before replanning.");
    const inputs=task.tracker.getActions();
    const verifyInputs=()=>{
      task.verify("Review verified implementation",inputs);
      verifyBaseline();
    };
    verifyInputs();
    try {
      await task.runFixed(()=>task.executor.queueShell(checkCommand(spec),randomUUID()),verifyInputs);
      verifyInputs();
    } catch (error) {
      const shell=task.tracker.getActions().find(a=>a.stepId==="CHECK" && a.status==="failed")?.shell;
      const failed=shell?.stdout.split(/\r?\n/).filter(s=>s.startsWith("not ok ")).slice(0,8).join(" | ");
      if (failed) throw new Error("Acceptance failed. "+failed.slice(0,600));
      throw error;
    }
    const output=actions().find(a=>a.type==="tool_execute")?.shell?.stdout;
    if (!output) throw new Error("No acceptance report");
    return verifyTests(spec,output);
  }
  const item=spec.tasks.find(t=>t.id===step.id);
  const files=item?.files ?? [spec.testFile];
  for(const target of spec.reuse ?? []){
    if(files.includes(target.path) && !written(target.path))task.executor.reuseFile(target.path,target.hash);
  }
  const remaining=files.filter(f=>!written(f));
  if(!remaining.length){
    task.verify(step.description,actions(),files);
    return "Reused verified files "+files.join(", ");
  }
  const instructions=[
    "Reviewed product: "+spec.product,"Design: "+spec.design,
    "Acceptance criteria: "+JSON.stringify(spec.requirements.filter(r=>!item || item.requirements.includes(r.id))),
    "Implementation targets: "+JSON.stringify(spec.tasks.map(t=>[t.id,t.files])),
    "Create or modify each of these remaining files: "+JSON.stringify(remaining),
    "Use file tools only. No shell, deletions or unrelated files. Parent directories are created automatically.",
    "Preserve existing public interfaces. Ensure generated IDs remain unique across simultaneous operations.",
    item ? "A separate step writes and runs acceptance tests." :
      "Read the implementation to check its exports and interface. Use node:test and strict assertions against the actual implementation. Write a top-level test per requirement. "+
      "Use isolated temporary data for storage tests. Never change real user data. "+
      "Start each test name with the exact requirement ID and a space, for example R1 followed by a description. "+
      "No mocks of the implementation, skips or TODOs. KYRO will run the tests.",
  ].join("\n");
  const result=await executePlannerStep(step,task.goal,completed,task.approve,task.workspace,task,pending,{instructions,files:remaining});
  if (!files.every(written)) throw new Error("Missing implementation evidence for "+files.filter(f=>!written(f)).join(", "));
  return result;
}
