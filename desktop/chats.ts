import {randomUUID} from "node:crypto";
import {z} from "zod";
import {contentDigest} from "../modes/agent/action-tracker.js";
import {assertReviewable,cleanDisplay} from "../modes/git/review.js";
import type {Vault} from "./routes.js";

const role=z.enum(["user","assistant","notice"]);
const line=z.strictObject({role,text:z.string().max(32000)});
const model=z.string().max(200);
const thread=z.strictObject({id:z.string().uuid(),model,lines:z.array(line).max(200)});
const history=z.strictObject({version:z.literal(1),workspace:z.string(),threads:z.array(thread).min(1).max(100)});
type Thread=z.infer<typeof thread>;
export const chatOperation=z.strictObject({
  type:z.literal("chat"),workspace:z.string(),id:z.string().uuid(),
  change:z.discriminatedUnion("kind",[
    z.strictObject({kind:z.literal("append"),role,text:z.string().max(100000)}),
    z.strictObject({kind:z.literal("model"),model}),
    z.strictObject({kind:z.literal("new")}),
    z.strictObject({kind:z.literal("select"),target:z.string().uuid()}),
    z.strictObject({kind:z.literal("delete")}),
  ]),
});

function blank(selected=""):Thread{return {id:randomUUID(),model:selected,lines:[]};}
function safeText(raw:string){
  try{assertReviewable("chat.txt",raw);return cleanDisplay(raw).slice(0,32000);}
  catch{return "[Sensitive content omitted]";}
}

export class Chats {
  private workspace="";
  private threads:Thread[]=[blank()];
  private blocked=false;
  private raw:string|null=null;
  private get scope(){return "chat-"+contentDigest(this.workspace);}
  constructor(private readonly vault?:Vault){}

  async open(workspace:string){
    this.workspace=workspace;
    this.threads=[blank()];
    this.blocked=false;
    this.raw=null;
    try{
      this.raw=await this.vault?.load(this.scope) ?? null;
      if(!this.raw)return;
      const saved=history.parse(JSON.parse(this.raw));
      if(saved.workspace!==workspace)throw Error();
      this.threads=saved.threads;
    }catch{this.blocked=true;}
  }

  describe(){
    const current=this.threads[0]!;
    return {id:current.id,workspace:this.workspace,blocked:this.blocked,model:current.model,
      lines:current.lines.map(m=>({...m,text:safeText(m.text)})),
      choices:this.threads.map(t=>({id:t.id,title:safeText(t.lines.find(m=>m.role==="user")?.text || "New chat").slice(0,64)}))};
  }

  context(goal:string){
    const lines=this.threads[0]!.lines.filter(m=>m.role!=="notice");
    if(lines.at(-1)?.role==="user" && lines.at(-1)?.text===goal)lines.pop();
    return lines.slice(-8).map(m=>({role:m.role,text:safeText(m.text).slice(0,900)}));
  }

  async update(req:z.infer<typeof chatOperation>){
    const active=this.threads[0]!;
    if(req.workspace!==this.workspace || req.id!==active.id)throw Error("The active chat changed. Reopen the project.");
    if(this.blocked)throw Error("Chat storage is unavailable. Your previous chats have been left intact.");
    const threads=this.threads.slice();
    const change=req.change;
    if(change.kind==="new"){
      if(!active.lines.length)return this.describe();
      if(threads.length>=100)throw Error("Delete a chat before starting another.");
      threads.unshift(blank(active.model));
    }else if(change.kind==="select"){
      const i=threads.findIndex(t=>t.id===change.target);
      if(i<0)throw Error("Chat unavailable in this project.");
      const target=threads.splice(i,1)[0]!;
      if(i && !active.lines.length)threads.shift();
      threads.unshift(target);
    }else if(change.kind==="delete"){
      threads.shift();
      if(!threads.length)threads.push(blank());
    }else if(change.kind==="model"){
      if(safeText(change.model)!==change.model)throw Error("Invalid model selection.");
      threads[0]={...active,model:change.model};
    }else{
      const message={role:change.role,text:safeText(change.text)};
      threads[0]={...active,lines:[...active.lines,message].slice(-200)};
    }
    const raw=JSON.stringify({version:1,workspace:this.workspace,threads});
    if(this.vault){
      if((await this.vault.load(this.scope))!==this.raw)throw Error("Chats changed in another window. Reopen this project.");
      try{await this.vault.save(this.scope,raw);}
      catch{throw Error("Chat could not be saved. Check protected storage or delete an older chat.");}
    }
    this.threads=threads;
    this.raw=raw;
    return this.describe();
  }
}
