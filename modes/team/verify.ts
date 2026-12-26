import {execFile} from "node:child_process";
import {mkdtempSync,rmdirSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {promisify} from "node:util";
import {z} from "zod";
import {scalar,type Check} from "./contract.js";

const execute=promisify(execFile);
// Only the candidate and argument lists enter the child. Expected values and
// comparison stay in the coordinator. Node permissions are defense in depth.
const harness=`
  import {createContext,SourceTextModule} from "node:vm";
  let input="";
  process.stdin.setEncoding("utf8");
  for await (const chunk of process.stdin) input+=chunk;
  const {source,entry,args}=JSON.parse(input);
  const context=createContext(Object.create(null),{codeGeneration:{strings:false,wasm:false}});
  const candidate=new SourceTextModule(source,{context});
  await candidate.link(()=>{throw Error("Imports are unavailable");});
  await candidate.evaluate();
  const fn=candidate.namespace[entry];
  if(typeof fn!=="function") throw Error();
  const outputs=[];
  for(const values of args) {
    const value=fn(...values);
    if(value!==null && typeof value!=="string" && typeof value!=="boolean" && !Number.isFinite(value)) throw Error();
    outputs.push(value);
  }
  process.stdout.write(JSON.stringify(outputs));
`;

export async function verify(source:string,entry:string,checks:Check[],signal:AbortSignal) {
  signal.throwIfAborted();
  const cwd=mkdtempSync(join(tmpdir(),"kyro-check-"));
  try {
    const run=execute(process.execPath,["--permission","--no-addons","--experimental-vm-modules","--max-old-space-size=64","--input-type=module","--eval",harness],
      {cwd,env:{},windowsHide:true,timeout:5000,killSignal:"SIGKILL",signal,maxBuffer:65536,encoding:"utf8"});
    run.child.stdin?.on("error",()=>{}).end(JSON.stringify({source,entry,args:checks.map(c=>c.args)}));
    const {stdout}=await run;
    signal.throwIfAborted();
    const outputs=z.array(scalar).length(checks.length).parse(JSON.parse(stdout));
    return checks.flatMap((c,i)=>outputs[i]===c.expected ? [] : [{...c,actual:outputs[i]!}]);
  } catch {
    signal.throwIfAborted();
    throw new Error("Candidate failed to execute or returned an invalid result. Check the export, permissions and five-second timeout.");
  } finally {rmdirSync(cwd);}
}
