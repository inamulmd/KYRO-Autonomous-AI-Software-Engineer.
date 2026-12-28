import {Worker} from "node:worker_threads";
import type {ExtensionContext,SecretStorage} from "vscode";
import type {Desktop} from "../../desktop/controller.js";

export type State=Awaited<ReturnType<Desktop["open"]>>;
export type Routes=State["routes"];
export class Engine {
  private worker:Worker;
  private seq=0;
  private ended=false;
  private pending=new Map<number,{resolve:(v:unknown)=>void;reject:(e:Error)=>void}>();
  constructor(ctx:ExtensionContext,refresh:()=>void,failed:(msg:string)=>void){
    const env=Object.fromEntries(Object.entries(process.env).filter(([k])=>
      /^(?:path|pathext|systemroot|comspec|windir|tmp|temp|home|userprofile|localappdata|appdata|lang|shell|http_proxy|https_proxy|no_proxy|node_extra_ca_certs)$/i.test(k)));
    this.worker=new Worker(ctx.asAbsolutePath("dist/engine.mjs"),{
      execArgv:[],env,workerData:{directory:ctx.globalStorageUri.fsPath}
    });
    this.worker.on("message",packet=>{
      if(packet.ticket){void this.storage(ctx.secrets,packet);return;}
      if(packet.refresh){refresh();return;}
      const wait=this.pending.get(packet.id);
      if(!wait)return;
      this.pending.delete(packet.id);
      if(packet.error)wait.reject(new Error(packet.error));
      else wait.resolve(packet.value);
    });
    const stop=(reason:string)=>{
      if(this.ended)return;
      this.ended=true;
      this.rejectAll(reason);
      failed(reason);
    };
    this.worker.on("error",e=>stop("KYRO could not start its worker. "+(e instanceof Error?e.message:"Check your VS Code version.")));
    this.worker.on("exit",()=>stop("The KYRO worker stopped. Reopen the agent to reconnect."));
  }
  private rejectAll(message:string){
    for(const entry of this.pending.values())entry.reject(Error(message));
    this.pending.clear();
  }
  private async storage(secrets:SecretStorage,packet:{ticket:number;scope:string;value?:string}){
    const {ticket,scope,value}=packet;
    try{
      if(!/^(shared|chat-[a-f0-9]{64})$/.test(scope))throw Error();
      const key="kyro."+scope;
      if(value===undefined)this.worker.postMessage({ticket,value:await secrets.get(key)});
      else{
        if(value)await secrets.store(key,value);
        else await secrets.delete(key);
        this.worker.postMessage({ticket});
      }
    }catch{this.worker.postMessage({ticket,error:"Storage unavailable"});}
  }
  async call<T=State>(request:object):Promise<T>{
    if(this.ended)throw Error("KYRO is offline.");
    const id=++this.seq;
    return await new Promise<unknown>((resolve,reject)=>{
      this.pending.set(id,{resolve,reject});
      this.worker.postMessage({id,request});
    }) as T;
  }
  async close(){
    if(this.ended)return;
    const closed=this.call({type:"close"}).catch(()=>{});
    this.ended=true;
    await Promise.race([closed,new Promise(r=>setTimeout(r,3000))]);
    this.rejectAll("KYRO closed.");
    await this.worker.terminate();
  }
}
