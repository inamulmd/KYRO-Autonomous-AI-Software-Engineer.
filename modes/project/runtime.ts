import { execFile, fork } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { devNull } from "node:os";
import { isDeepStrictEqual, promisify } from "node:util";
import { contentDigest } from "../agent/action-tracker.js";
import { redact } from "../../ai/providers.js";
import { plainFile } from "./destination.js";
import { nativeCompiler } from "./template.js";

const runFile = promisify(execFile);
const installArgs = ["ci","--ignore-scripts","--include=dev","--include=optional","--no-audit",
  "--no-fund","--workspaces=false","--registry=https://registry.npmjs.org/","--prefix=."];
export const installation = (offline:boolean) => offline ? [...installArgs,"--offline"] : [...installArgs,"--prefer-offline"];

export function environment() {
  return Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    /^(path|pathext|systemroot|comspec|windir|tmp|temp|home|userprofile|localappdata|appdata|lang)$/i.test(key)));
}

function npmPath() {
  const bin = path.dirname(process.execPath);
  const candidates = [
    path.join(bin,"node_modules/npm/bin/npm-cli.js"),
    path.resolve(bin,"../lib/node_modules/npm/bin/npm-cli.js"),
    path.resolve(bin,"../share/nodejs/npm/bin/npm-cli.js"),
  ];
  const npm = candidates.find(file=>fs.existsSync(file));
  if (!npm) throw new Error("Install npm alongside Node.js to create projects");
  return npm;
}

async function run(label:string, executable:string, args:string[], cwd:string, parent:AbortSignal, timeout:number) {
  const signal = AbortSignal.any([parent,AbortSignal.timeout(timeout)]);
  signal.throwIfAborted();
  try {
    await runFile(executable,args,{
      cwd, env:{...environment(),npm_config_userconfig:devNull}, windowsHide:true,
      signal, killSignal:"SIGKILL", maxBuffer:1024*1024,
    });
    signal.throwIfAborted();
  } catch (error) {
    parent.throwIfAborted();
    if (signal.aborted) throw new Error(label+" timed out");
    const failed = error as {stderr?:string;stdout?:string;code?:string};
    const message = String(failed.stderr || failed.stdout || failed.code || "unknown error");
    throw new Error(label+" failed. "+redact(message).slice(0,800));
  }
}

export const compiler = "node_modules/"+nativeCompiler+"/lib/tsc"+(process.platform==="win32" ? ".exe" : "");

function fingerprint(root:string,file:string) {
  return contentDigest(fs.readFileSync(plainFile(root,file)));
}

export async function install(root:string, offline:boolean, signal:AbortSignal) {
  await run("npm ci",process.execPath,[npmPath(),...installation(offline)],root,signal,120_000);
  const {devDependencies} = JSON.parse(fs.readFileSync(plainFile(root,"package.json"),"utf8"));
  for (const [name,version] of Object.entries({...devDependencies,[nativeCompiler]:devDependencies.typescript})) {
    const file = plainFile(root,"node_modules/"+name+"/package.json");
    const installed = JSON.parse(fs.readFileSync(file,"utf8"));
    if (installed.version!==version || installed.name!==name) throw new Error("Unexpected installed package: "+name);
  }
  return fingerprint(root,compiler);
}

export async function build(root:string,signal:AbortSignal,expectedCompiler:string) {
  // Invoke the locked TS 7 executable directly so cancellation reaches the compiler itself.
  const tsc = plainFile(root,compiler);
  if (fingerprint(root,compiler)!==expectedCompiler) throw new Error("Compiler changed after installation");
  await run("TypeScript build",tsc,["-p","tsconfig.json"],root,signal,60_000);
  if (!fs.statSync(plainFile(root,"dist/server.js")).size) throw new Error("Missing compiled server");
  return fingerprint(root,"dist/server.js");
}

export async function verify(port:number,name:string,signal:AbortSignal) {
  const origin = "http://127.0.0.1:"+port;
  for (const [route,status,expected] of [
    ["/health",200,{name,status:"ok"}],
    ["/",200,{name,message:"Hello from "+name}],
    ["/missing",404,{error:"Not found"}],
  ] as const) {
    const response = await fetch(origin+route,{signal,redirect:"error"});
    if (response.status!==status || !response.headers.get("content-type")?.startsWith("application/json") ||
        !isDeepStrictEqual(await response.json(),expected)) throw new Error("App verification failed for "+route);
  }
  return origin;
}

export async function launchAndVerify(root:string,name:string,parent:AbortSignal,expectedBuild:string) {
  if (fingerprint(root,"dist/server.js")!==expectedBuild) throw new Error("Compiled server changed before launch");
  parent.throwIfAborted();
  const server = fork(plainFile(root,"dist/server.js"),[],{
    cwd:root, execArgv:[], env:{...environment(),PORT:"0"},
    stdio:["ignore","ignore","pipe","ipc"], windowsHide:true,
  });
  let diagnostic = "";
  server.stderr?.on("data",chunk=>{
    diagnostic = (diagnostic + String(chunk)).slice(-3000);
  });
  const closed = new Promise<void>(resolve=>server.once("close",()=>resolve()));
  const stopped = new AbortController();
  server.once("exit",()=>stopped.abort(new Error("Server exited before verification")));
  const signal = AbortSignal.any([parent,stopped.signal,AbortSignal.timeout(15_000)]);
  try {
    const [ready] = await once(server,"message",{signal});
    const port:unknown = ready?.port;
    if (typeof port!=="number" || !Number.isInteger(port) || port<1 || port>65535) throw new Error("Invalid server port");
    const origin = await verify(port,name,signal);
    signal.throwIfAborted();
    return origin;
  } catch (error) {
    parent.throwIfAborted();
    if (stopped.signal.aborted) {
      await closed;
      throw new Error("Server exited. "+redact(diagnostic).slice(0,1800));
    }
    throw error;
  } finally {
    if (server.pid && server.exitCode===null && server.signalCode===null) server.kill("SIGKILL");
    await closed;
  }
}
