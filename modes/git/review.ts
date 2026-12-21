import { createTwoFilesPatch } from "diff";
import { redact } from "../../ai/providers.js";
import type { ActionLog } from "../agent/types.js";

export const fileAction=(action:Pick<ActionLog,"type">)=>
  action.type==="file_create" || action.type==="file_modify" || action.type==="file_delete";

export function cleanDisplay(text:string) {
  return redact(text).replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g,
    char=>"\\u"+char.charCodeAt(0).toString(16).padStart(4,"0"));
}

export function sensitivePath(file:string) {
  return /(?:^|[\\/])(?:\.env[^/]*|\.npmrc|\.netrc|credentials?(?:[._-].*)?|secrets?(?:[._-].*)?|id_(?:rsa|ed25519)|[^/]*\.(?:pem|key|pfx))(?:[\\/]|$)/i.test(file)
    || cleanDisplay(file)!==file || /[\t\r\n]/.test(file);
}

export function assertReviewable(file:string,before?:string,after?:string) {
  if (sensitivePath(file) || [before,after].some(body=>body!==undefined && (
    body.includes("\0") || body.includes("\ufffd") || /-----BEGIN [A-Z ]*PRIVATE KEY-----|\b(?:gh[pousr]_|github_pat_|xox[baprs]-|AKIA|ASIA)[\w-]{12,}/.test(body)
  ))) throw new Error("Sensitive or binary file blocked from review and checkpointing.");
}

export function patch(file:string,before?:string,after?:string) {
  const oldName=before===undefined ? "/dev/null" : "a/"+file;
  const newName=after===undefined ? "/dev/null" : "b/"+file;
  if (!before && !after) return oldName+" -> "+newName+" (empty file)";
  const result=createTwoFilesPatch(oldName,newName,before ?? "",after ?? "","","",{context:3,timeout:500});
  return result || JSON.stringify({file,before,after},null,2);
}

export function reviewActions(actions:readonly ActionLog[]) {
  const notice=actions.some(a=>a.type==="file_modify" || a.type==="file_delete")
    ? "Approving saves prior file contents in the local SQLite rollback history.\n" : "";
  return notice+cleanDisplay(actions.map(action=>{
    const {path,type,details}=action;
    return type+" "+path+"\n"+(fileAction(action) ? patch(path,details.before,details.after) :
      details.command ?? details.after ?? "");
  }).join("\n\n"));
}

export function suggest(paths:string[]) {
  const tests=paths.every(p=>/(^|\/)tests?\/|[.-](test|spec)\.|(^|\/)test-/.test(p));
  const prefix=paths.every(p=>p.endsWith(".md")) ? "docs" : tests ? "test" : "chore";
  return cleanDisplay(prefix+": update "+paths.slice(0,2).join(" and ")+
    (paths.length>2 ? " and "+(paths.length-2)+" more files" : "")).slice(0,96);
}
