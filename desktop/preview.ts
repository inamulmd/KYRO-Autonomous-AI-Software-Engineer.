import fs from "node:fs";
import path from "node:path";
import {fork,type ChildProcess} from "node:child_process";
import {randomUUID} from "node:crypto";
import {fileURLToPath} from "node:url";
import {plainFile} from "../modes/project/destination.js";
import {environment} from "../modes/project/runtime.js";
import {contentDigest} from "../modes/agent/action-tracker.js";

const entry="node_modules/vite/dist/node/index.js";
function inspect(root:string){
  const parts:string[]=[];
  function read(file:string){
    const target=plainFile(root,file);
    if(fs.statSync(target).size>4_000_000)throw Error("Preview input is too large.");
    const text=fs.readFileSync(target,"utf8");
    parts.push(file,contentDigest(text));
    return text;
  }
  if(!fs.existsSync(path.join(root,"index.html")))throw Error("Open the website folder containing index.html. Preview supports Vite and static sites.");
  read("index.html");
  let vite=false;
  if(fs.existsSync(path.join(root,"package.json"))){
    let pkg;
    try{pkg=JSON.parse(read("package.json"));}catch{throw Error("Cannot read the project's package.json.");}
    vite=!!(pkg?.devDependencies?.vite || pkg?.dependencies?.vite);
    if(!vite && (pkg?.scripts?.dev || pkg?.scripts?.start))throw Error("This server needs a different launcher. Run website supports Vite and static HTML projects.");
  }
  if(vite){
    if(!fs.existsSync(path.join(root,entry)))throw Error("Vite is missing. Install the project's dependencies first, then run the website again.");
    read(entry);
    for(const name of fs.readdirSync(root).filter(s=>/^vite\.config\.[cm]?[jt]s$/i.test(s)))read(name);
  }
  return {vite,stamp:contentDigest(JSON.stringify(parts))};
}

export class Website {
  private pending:{root:string;stamp:string;nonce:string;expires:number}|undefined;
  private child:ChildProcess|undefined;
  review(root:string){
    const {vite,stamp}=inspect(root);
    const nonce=randomUUID();
    this.pending={nonce,root,stamp,expires:Date.now()+120000};
    return {nonce,detail:vite?
      "Start the project's installed Vite server on 127.0.0.1. Its configuration and plugins run with your account permissions. Only run trusted projects.":
      "Serve static website files on 127.0.0.1. Page scripts run in an isolated preview."};
  }
  stop(){
    this.pending=undefined;
    const child=this.child;
    this.child=undefined;
    if(child && child.exitCode===null && child.signalCode===null)child.kill("SIGKILL");
  }
  async start(root:string,nonce:string){
    const approved=this.pending;
    if(!approved || approved.nonce!==nonce || approved.root!==root || approved.expires<Date.now())
      throw Error("Preview approval expired. Request the website again.");
    this.stop();
    const current=inspect(root);
    if(approved.stamp!==current.stamp)throw Error("Website inputs changed. Review the launch again.");
    const child=this.child=fork(fileURLToPath(new URL("./serve.cjs",import.meta.url)),[current.vite?"vite":"static"],{
      cwd:root,execArgv:[],env:environment(),windowsHide:true,stdio:["ignore","ignore","ignore","ipc"],
    });
    try{
      const port=await new Promise<number>((resolve,reject)=>{
        const timer=setTimeout(()=>reject(Error("Website startup timed out.")),30000);
        const failed=()=>{
          clearTimeout(timer);
          reject(Error("Website stopped. Check the project dependencies and Vite configuration."));
        };
        child.once("error",failed);
        child.once("exit",failed);
        child.once("message",(value:unknown)=>{
          clearTimeout(timer);
          if(typeof value==="number" && Number.isInteger(value) && value>0 && value<=65535)resolve(value);
          else failed();
        });
      });
      const origin="http://127.0.0.1:"+port;
      const response=await fetch(origin+"/",{redirect:"error",signal:AbortSignal.timeout(10000)});
      await response.body?.cancel();
      if(this.child!==child || !response.ok || !response.headers.get("content-type")?.includes("text/html"))
        throw Error("The local server did not return a page at /.");
      return {origin};
    }catch(error){
      if(this.child===child)this.stop();
      throw error;
    }
  }
}
