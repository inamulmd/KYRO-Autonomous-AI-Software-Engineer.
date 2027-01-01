import { z } from "zod";
import { planProblems, type PlanProblem } from "../../ai/model-errors.js";
import { redact } from "../../ai/providers.js";

// Convert provider spellings only. Keep traversal, drive paths and empty
// segments visible to the strict schema and the exact write allowlist.
export function targetPath(value:string){
  return value.replaceAll("\\","/").replace(/^\.\//,"");
}

const line=z.string().trim().min(1).max(600).regex(/^[^\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]+$/);
const file=z.string().max(170).regex(/^(?:[A-Za-z0-9_][\w.-]*\/)*[A-Za-z0-9_][\w.-]*\.[a-zA-Z0-9]+$/);
const requirement=z.string().regex(/^R[1-9]\d?$/);
const task=z.string().regex(/^T[1-9]\d?$/);

export const draftSchema=z.strictObject({
  product:line, design:line,
  requirements:z.array(z.strictObject({id:requirement,description:line,acceptance:line})).min(1).max(8),
  tasks:z.array(z.strictObject({
    id:task, description:line, requirements:z.array(requirement).min(1).max(8),
    files:z.array(file).min(1).max(5), dependencies:z.array(task).max(9),
  })).min(1).max(10),
  testFile:file.regex(/\.test\.[cm]?js$/),
});
export type Draft=z.infer<typeof draftSchema>;
export const documents=["requirements.md","design.md","tasks.md"];

export function graphProblem(draft:Draft):PlanProblem|undefined {
  const ids=new Set(draft.requirements.map(r=>r.id));
  const tasks=new Map(draft.tasks.map(t=>[t.id,t]));
  if (ids.size!==draft.requirements.length || tasks.size!==draft.tasks.length) return planProblems.ids;
  const paths=new Set<string>();
  const covered=new Set<string>();
  const visiting=new Set<string>(),visited=new Set<string>();
  function visit(id:string):boolean {
    if (visited.has(id)) return true;
    const item=tasks.get(id);
    if (!item || visiting.has(id)) return false;
    visiting.add(id);
    if (!item.dependencies.every(visit)) return false;
    visiting.delete(id);
    visited.add(id);
    return true;
  }
  for (const t of draft.tasks) {
    if (!visit(t.id)) return planProblems.dependencies;
    if (new Set(t.dependencies).size!==t.dependencies.length ||
        new Set(t.requirements).size!==t.requirements.length) return planProblems.references;
    for (const id of t.requirements) {
      if (!ids.has(id)) return planProblems.unknown;
      covered.add(id);
    }
  }
  for (const name of [draft.testFile,...draft.tasks.flatMap(t=>t.files)]) {
    const key=name.toLowerCase();
    if (documents.includes(key) || /(?:^|\/)(?:node_modules|dist|build|con|prn|aux|nul|com\d|lpt\d)(?:[./]|$)|\.\//i.test(key)) return planProblems.reserved;
    if (paths.has(key)) return key===draft.testFile.toLowerCase() ? planProblems.testFile : planProblems.duplicate;
    paths.add(key);
  }
  if(covered.size!==ids.size)return planProblems.coverage;
  if(draft.tasks.some(t=>t.files.every(f=>/\.(test|spec)\./i.test(f))))return planProblems.tests;
}

export const specificationSchema=draftSchema.extend({
  revision:z.number().int().min(1).max(6), parent:z.string().regex(/^plan_[\da-f-]{36}$/).nullable(),
  feedback:line.nullable(), artifacts:z.boolean(),
  testHash:z.string().regex(/^[a-f0-9]{64}$/).optional(),
  // Local evidence only. draftSchema excludes this field from model output.
  reuse:z.array(z.object({path:file,hash:z.string().regex(/^[a-f0-9]{64}$/)})).max(51).optional(),
}).refine(spec=>!graphProblem(spec),"Check dependencies, distinct files and requirement coverage")
  .refine(spec=>!spec.reuse || (new Set(spec.reuse.map(f=>f.path)).size===spec.reuse.length &&
    spec.reuse.every(f=>f.path===spec.testFile || spec.tasks.some(t=>t.files.includes(f.path)))),"Invalid reuse targets")
  .refine(spec=>redact(JSON.stringify(spec))===JSON.stringify(spec),"Sensitive specification");
export type Specification=z.infer<typeof specificationSchema>;

// Advisory only. A library task or a change to an existing interface can be intentional.
export function interfaceGap(goal:string,spec:Specification){
  if(spec.testHash || !/\b(create|build|make|generate|develop|implement)\b/i.test(goal))return;
  const promise=[goal,spec.product,spec.design].join(" ");
  const work=spec.tasks.map(t=>[t.description,...t.files].join(" ")).join(" ");
  const checks=spec.requirements.map(r=>r.description+" "+r.acceptance).join(" ");
  if(/\b(cli|command[- ]line)\b/i.test(promise)){
    const command=/\b(cli|command[- ]line|commands?|argv|stdout|terminal|subcommands?|node [\w./-]+\.[cm]?js)\b/i;
    if(!command.test(work) || !command.test(checks))return "CLI";
  }else if(/\b(web ?site|web ?app|browser app)\b/i.test(promise)){
    const page=/\b(browser|website|page|web|html|frontend|ui|form|renders?|buttons?|clicks?|screen|display\w*)\b/i;
    if(!page.test(work) || !page.test(checks))return "website";
  }
}

export function checkCommand(spec:Specification) {
  return "node --test --test-reporter=tap "+spec.testFile;
}

// Pending targets are context for read-only probes. They never expand a
// step's write allowlist. Files with verified baselines must stay present.
export function pendingTargets(spec:Specification, steps:readonly {id:string}[]) {
  const ids=new Set(steps.map(s=>s.id));
  const locked=new Set(spec.reuse?.map(f=>f.path));
  const files=spec.tasks.filter(t=>ids.has(t.id)).flatMap(t=>t.files);
  if(ids.has("TESTS") && !spec.testHash)files.push(spec.testFile);
  return files.filter(file=>!locked.has(file));
}

export function stepsFor(spec:Specification) {
  const steps=spec.tasks.map(t=>({id:t.id,description:t.description,dependencies:[...t.dependencies]}));
  if (spec.artifacts) {
    for (const step of steps) if (!step.dependencies.length) step.dependencies.push("DOCS");
    steps.unshift({id:"DOCS",description:"Create "+documents.join(", "),dependencies:[]});
  }
  steps.push({id:"TESTS",description:(spec.testHash ? "Reuse verified test file " : "Write requirement tests in ")+spec.testFile,dependencies:spec.tasks.map(t=>t.id)});
  steps.push({id:"CHECK",description:checkCommand(spec),dependencies:["TESTS"]});
  return steps;
}

export function artifacts(spec:Specification):Record<string,string> {
  return {
    "requirements.md":["# Product requirements",spec.product,...spec.requirements.map(r=>
      "## "+r.id+" "+r.description+"\n\nAcceptance criterion\n\n"+r.acceptance)].join("\n\n")+"\n",
    "design.md":"# Technical design\n\n"+spec.design+"\n",
    "tasks.md":["# Implementation plan",...spec.tasks.map(t=>
      "## "+t.id+" "+t.description+"\n\nRequirements "+t.requirements.join(", ")+
      "\n\nFiles "+t.files.join(", ")+"\n\nDepends on "+(t.dependencies.join(", ") || "no earlier task")),
      "## TESTS\n\n"+(spec.testHash ? "Reuse unchanged tests in " : "Write a top-level Node test for each criterion in ")+spec.testFile+
      ". Start each test name with its requirement ID and a space. Depends on all implementation tasks.",
      "## CHECK\n\nRun after TESTS\n\n    "+checkCommand(spec)].join("\n\n")+"\n",
  };
}

export function review(spec:Specification) {
  return ["Specification revision "+spec.revision+(spec.parent ? " | previous "+spec.parent : ""),
    ...(spec.reuse?.length ? ["Verify and reuse unchanged files: "+spec.reuse.map(f=>f.path).join(", ")] : []),
    ...(spec.feedback ? ["Feedback\n"+spec.feedback] : []),...Object.values(artifacts(spec)),
    spec.artifacts ? "Create "+documents.join(", ")+" after approval." : "No Markdown files requested."].join("\n\n");
}

type Progress={id:string;status:string;result?:string|undefined;error?:string|undefined};
type Evidence={stepId?:string|undefined;type:string;status:string;path:string;evidence?:string|undefined;contentHash?:string|undefined};
export function verifiedTarget(a:Evidence){
  return a.status==="executed" && (a.type==="file_create" || a.type==="file_modify" ||
    (a.type==="code_analysis" && !!a.contentHash));
}
export function trace(spec:Specification,steps:readonly Progress[],actions:readonly Evidence[]) {
  const step=(id:string)=>steps.find(s=>s.id===id);
  const check=step("CHECK");
  return spec.requirements.map(r=>{
    const tasks=spec.tasks.filter(t=>t.requirements.includes(r.id));
    const lines=tasks.map(t=>{
      const files=actions.filter(a=>a.stepId===t.id && t.files.includes(a.path) && verifiedTarget(a))
        .map(a=>a.path+" ("+a.evidence+")");
      return t.id+" "+step(t.id)?.status+" | "+(files.join(", ") || "awaiting "+t.files.join(", "));
    });
    return [r.id+" "+r.description,r.acceptance,...lines,
      "TESTS "+step("TESTS")?.status+" | "+spec.testFile+" | "+r.id,
      "CHECK "+check?.status+" | "+(check?.error ?? check?.result ?? "no passing result")].join("\n");
  }).join("\n\n");
}

export function verifyTests(spec:Specification,output:string) {
  const lines=output.replace(/\r/g,"").split("\n");
  const count=(name:string)=>Number(lines.find(s=>s.startsWith("# "+name+" "))?.split(" ")[2]);
  if (count("fail")!==0 || count("cancelled")!==0 || count("skipped")!==0 || count("todo")!==0 ||
      !(count("pass")>=spec.requirements.length) || count("pass")!==count("tests")) {
    throw new Error("Acceptance requires a complete Node test run without skips, failures or pending tests");
  }
  for (const r of spec.requirements) {
    if (!lines.some(line=>new RegExp("^ok [0-9]+ - "+r.id+" .+").test(line))) {
      throw new Error("Missing passing top-level acceptance test for "+r.id);
    }
  }
  return count("pass")+" passing Node tests covering "+spec.requirements.map(r=>r.id).join(", ");
}
