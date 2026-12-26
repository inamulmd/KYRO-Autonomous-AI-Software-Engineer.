import fs from "node:fs";
import {z} from "zod";
import {redact} from "../../ai/providers.js";
import {assertReviewable,cleanDisplay} from "../git/review.js";
import {existingProject,plainFile} from "../project/destination.js";

export const scalar=z.union([z.number(),z.boolean(),z.string().max(256),z.null()]);
const label=z.string().trim().min(1).max(120).regex(/^[^\x00-\x1f]+$/);
const check=z.strictObject({name:label,args:z.array(scalar).max(8),expected:scalar});
const file=z.string().max(120).regex(/^(?:[\w-]+\/)*[\w-]+\.mjs$/)
  .refine(s=>!/(?:^|\/)(?:node_modules|con|prn|aux|nul|com\d|lpt\d)[./]/i.test(s));
const contract=z.strictObject({
  goal:z.string().trim().min(1).max(1800),
  file,entry:z.string().regex(/^[A-Za-z_$][\w$]{0,79}$/),
  examples:z.array(check).min(1).max(12),
  acceptance:z.array(check).min(1).max(24),
});

export const draftSchema=z.strictObject({file,source:z.string().min(1).max(12000)});
export const reviewSchema=z.strictObject({summary:label,probes:z.array(check).max(4)});
export type Check=z.infer<typeof check>;
export type Draft=z.infer<typeof draftSchema>;
export type Review=z.infer<typeof reviewSchema>;

export function safeText(name:string,text:string) {
  assertReviewable(name,text);
  if (cleanDisplay(text.replaceAll("\r\n","\n"))!==text.replaceAll("\r\n","\n") ||
      text.includes("\u0000") || /[\ud800-\udfff]/u.test(text)) throw new Error("Unsafe text in "+name);
}

export function snapshot(workspace:string) {
  const project=existingProject(workspace);
  const manifest="kyro.team.json";
  const read=(name:string)=>{
    const path=plainFile(project.dir,name);
    if (fs.statSync(path).size>16384) throw new Error("Team input exceeds 16 KiB");
    const bytes=fs.readFileSync(path);
    const text=bytes.toString("utf8");
    safeText(name,text);
    return text;
  };
  const raw=read(manifest);
  let data:z.infer<typeof contract>;
  try {
    data=contract.parse(JSON.parse(raw));
    const canonical=JSON.stringify(data);
    if (redact(canonical)!==canonical || /[\x00-\x1f]/.test(data.goal)) throw new Error();
    const all=[...data.examples,...data.acceptance];
    if (new Set(all.map(c=>c.name)).size!==all.length ||
        new Set(all.map(c=>JSON.stringify(c.args))).size!==all.length) throw new Error();
  } catch {throw new Error("Invalid kyro.team.json. Use distinct named examples and acceptance cases with no credentials.");}
  const {acceptance,...visible}=data;
  const source=read(data.file);
  const checkInputs=(expected=source)=>{
    project.check();
    if (read(manifest)!==raw || read(data.file)!==expected) throw new Error("Team inputs changed. Preserving workspace edits.");
  };
  return {root:project.dir,context:{...visible,source},acceptance,checkInputs};
}
export type Snapshot=ReturnType<typeof snapshot>;

export function mergeChecks(site:Snapshot,review:Review) {
  const visible=[...site.context.examples];
  const known=[...visible,...site.acceptance];
  for (const probe of review.probes) {
    const same=known.find(c=>JSON.stringify(c.args)===JSON.stringify(probe.args));
    if (same && same.expected!==probe.expected) throw new Error("Conflicting test expectations. Review the task contract.");
    if (visible.some(c=>JSON.stringify(c.args)===JSON.stringify(probe.args))) continue;
    if (visible.some(c=>c.name===probe.name)) throw new Error("Conflicting test names");
    visible.push(probe);
    known.push(probe);
  }
  return visible;
}
