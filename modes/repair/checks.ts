import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { redact } from "../../ai/providers.js";
import { contentDigest } from "../agent/action-tracker.js";
import { plainFile } from "../project/destination.js";
import { compiler, environment, launchAndVerify } from "../project/runtime.js";
import { repository } from "../project/template.js";
import { inCopy, type Workspace } from "./workspace.js";

export type Failure = "typescript" | "configuration" | "dependency" | "build" | "unit" | "runtime";
export interface Observation {
  failure?: Failure;
  message: string;
  passed: string[];
  failed: string[];
  built: boolean;
}
const exec = promisify(execFile);
const compilerArgs = ["-p","tsconfig.json","--outDir","dist","--pretty","false","--noEmitOnError"];
const isolation = process.allowedNodeEnvironmentFlags.has("--test-isolation") ? "--test-isolation=none" : "--experimental-test-isolation=none";
const testArgs = ["--test",isolation,"--test-reporter=tap"];

export function commandSummary(project:Workspace) {
  return [
    "In a temporary copy under this workspace, run KYRO's tsc "+compilerArgs.join(" "),
    ...project.testFiles.map(f=>"node "+testArgs.join(" ")+" ./"+f),
    ...(project.http ? ["Launch dist/server.js on loopback, verify /health, / and /missing, then stop."] : []),
    "If a local fix is unavailable, KYRO may send redacted source, tests and diagnostics to providers authorized for this workspace.",
    "Remove the temporary copy. Only approve code you trust. Tests and servers run with your account permissions.",
  ].join("\n");
}

async function command(exe:string,args:string[],cwd:string,signal:AbortSignal) {
  signal.throwIfAborted();
  const timeout = AbortSignal.timeout(45_000);
  try {
    const {stdout,stderr} = await exec(exe,args,{
      cwd,env:environment(),signal:AbortSignal.any([signal,timeout]),windowsHide:true,
      killSignal:"SIGKILL",maxBuffer:512_000,encoding:"utf8",
    });
    signal.throwIfAborted();
    return {ok:true,output:stdout+"\n"+stderr};
  } catch (error) {
    signal.throwIfAborted();
    if (timeout.aborted) throw new Error("Verification command timed out");
    const result=error as {code?:unknown;stdout?:string;stderr?:string};
    if (typeof result.code!=="number") throw new Error("Unable to run bounded verification command");
    return {ok:false,output:String(result.stdout ?? "")+"\n"+String(result.stderr ?? "")};
  }
}

export function classify(output:string,stage:"build"|"unit"|"runtime"):Failure {
  if (/TS(?:2307|2688|7016)\b|Cannot find (?:module|package)|ERR_MODULE_NOT_FOUND/.test(output)) return "dependency";
  if (/tsconfig\.json.*error TS|error TS(?:5\d{3}|1800[23])\b/i.test(output)) return "configuration";
  if (stage==="build") return /error TS\d+/.test(output) ? "typescript" : "build";
  if (stage==="unit" && /(?:Reference|Range|Syntax|Type)Error|uncaughtException|unhandledRejection/.test(output)) return "runtime";
  return stage;
}

function validateConfig(text:string) {
  let config;
  try { config=JSON.parse(text); }
  catch { return "tsconfig.json must be valid JSON"; }
  const opts = config?.compilerOptions;
  if (!opts || typeof opts!=="object") return "tsconfig.json needs compilerOptions";
  if (config.extends || config.references || opts.plugins || opts.composite || opts.incremental ||
      opts.tsBuildInfoFile || opts.declarationDir || opts.outFile || opts.generateTrace || opts.generateCpuProfile ||
      opts.noCheck || opts.noEmit || opts.emitDeclarationOnly || (opts.rootDir && !["src","./src"].includes(opts.rootDir))) {
    throw new Error("Unsupported compiler settings for isolated repair checks");
  }
  return "";
}

export function observe(project:Workspace,signal:AbortSignal):Promise<Observation> {
  return inCopy(project,async dir=>{
    const passed:string[]=[],failed:string[]=[];
    const fail = (failure:Failure,message:string,built=false):Observation => ({
      failure,passed,failed,built,message:redact(message.replaceAll(dir,"<project>")
        .replace(/\.kyro-check-[a-z0-9]+/gi,"<check>").replace(/^\s*(?:# duration_ms|duration_ms:).*$/gm,"").trim()).slice(0,4000),
    });
    const configError = validateConfig(project.files.get("tsconfig.json")!);
    if (configError) return fail("configuration",configError);
    const compile = await command(plainFile(repository,compiler),compilerArgs,dir,signal);
    if (!compile.ok) return fail(classify(compile.output,"build"),compile.output);
    if (!fs.existsSync(path.join(dir,"dist"))) return fail("build","No JavaScript emitted into dist");
    const errors:string[]=[];
    for (const file of project.testFiles) {
      const result = await command(process.execPath,[...testArgs,"./"+file],dir,signal);
      const rows = [...result.output.matchAll(/^(not )?ok (\d+) - (.+)$/gm)];
      for (const [,bad,index,title] of rows) (bad ? failed : passed).push(file+"#"+index+" "+title!.trim());
      if (/^# (?:skipped|todo) [1-9]/m.test(result.output) || / # (?:SKIP|TODO)\b/i.test(result.output)) {
        throw new Error("Verification refused skipped or pending tests");
      }
      if (!result.ok) errors.push(file+"\n"+result.output);
      else if (!rows.length || !/^# fail 0\s*$/m.test(result.output)) throw new Error("Missing test evidence: "+file);
    }
    if (errors.length) return fail(classify(errors.join("\n"),"unit"),errors.join("\n"),true);
    if (failed.length) throw new Error("Test runner reported conflicting results");
    if (project.http) {
      try {
        const hash = contentDigest(fs.readFileSync(plainFile(dir,"dist/server.js")));
        await launchAndVerify(dir,project.name,signal,hash);
      } catch (error) {
        signal.throwIfAborted();
        const message = error instanceof Error ? error.message : "Runtime error";
        return fail(classify(message,"runtime"),message,true);
      }
    }
    return {passed,failed,built:true,message:"Build passed. "+passed.length+" unit tests passed."+
      (project.http ? " Verified all three HTTP responses." : "")};
  });
}
