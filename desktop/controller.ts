import {interfaceGap} from "../modes/spec/specification.js";
import path from "node:path";
import fs from "node:fs";
import {randomUUID} from "node:crypto";
import {z} from "zod";
import {Chats,chatOperation} from "./chats.js";
import {Website} from "./preview.js";
import {answerQuestion,projectContext,structureOnly} from "./questions.js";
import {keyTestOperation,routeOperation,WorkspaceRoutes,type Vault} from "./routes.js";
import {RoutingSession,type RouteEvent} from "../ai/model-gateway.js";
import {redact,workspaceIdentity} from "../ai/providers.js";
import {TaskStore} from "../modes/task-store.js";
import {Planner,canPlanFix,canRetrySpecification} from "../modes/planner/planner.js";
import type {Plan} from "../modes/planner/types.js";
import {TaskRun,type Approval,type Infer} from "../modes/agent/agent.js";
import {ActionTracker,contentDigest} from "../modes/agent/action-tracker.js";
import {ToolExecutor} from "../modes/agent/tool-executor.js";
import {defaultAgentConfig} from "../modes/agent/types.js";
import {assertReviewable,cleanDisplay,reviewActions,sensitivePath} from "../modes/git/review.js";
import {directoryChain} from "../modes/project/destination.js";
import {taskView} from "../modes/task-view.js";

const id=z.string().min(1).max(140);
const file=z.string().min(1).max(500).refine(p=>!sensitivePath(p) && !p.includes("\\") &&
  p.split("/").every(part=>part && part!==".." && part!=="." && !part.startsWith(".")));
const message=z.string().trim().min(1).max(4000).refine(v=>redact(v)===v && cleanDisplay(v)===v);
const operation=z.discriminatedUnion("type",[
  routeOperation,keyTestOperation,chatOperation,
  z.strictObject({type:z.literal("chatState")}),
  z.strictObject({type:z.literal("siteReview")}),
  z.strictObject({type:z.literal("siteStart"),nonce:z.string().uuid()}),
  z.strictObject({type:z.literal("siteStop")}),
  z.strictObject({type:z.literal("state")}),
  z.strictObject({type:z.literal("tree"),dir:z.union([file,z.literal("")])}),
  z.strictObject({type:z.literal("read"),file}),
  z.strictObject({type:z.literal("save"),file,hash:z.string().length(64),body:z.string().max(256000)}),
  z.strictObject({type:z.literal("command"),command:message.refine(v=>!v.includes("\n"))}),
  z.strictObject({type:z.literal("ask"),goal:message,model:z.string().max(200)}),
  z.strictObject({type:z.literal("plan"),goal:message,model:z.string().max(200)}),
  z.strictObject({type:z.literal("revise"),id,feedback:message}),
  z.strictObject({type:z.literal("run"),id}),
  z.strictObject({type:z.literal("fix"),id,model:z.string().max(200)}),
  z.strictObject({type:z.literal("retry"),id,model:z.string().max(200)}),
  z.strictObject({type:z.literal("cancel"),id}),
  z.strictObject({type:z.literal("decide"),id,nonce:z.string().uuid(),accept:z.boolean()}),
  z.strictObject({type:z.literal("history")}),
  z.strictObject({type:z.literal("memory")}),
  z.strictObject({type:z.literal("result"),id}),
  z.strictObject({type:z.literal("diff"),id,file}),
]);

type Draft={plan:Plan;planner:Planner;routing:RoutingSession;expires:number};
type Prompt={id:string;nonce:string;preview:string;expiresAt:number;finish:(accept:boolean)=>void};
type Save=Extract<z.infer<typeof operation>,{type:"save"|"command"}>;
const displayError=(e:unknown)=>cleanDisplay(e instanceof Error ? e.message : "Operation failed").slice(0,800);

// The desktop uses the local CLI identity for workspace memory, checkpoints and recovery.
export class Desktop {
  private readonly website=new Website();
  private root="";
  private identity="";
  private stamp="";
  private draft:Draft|undefined;
  private prompt:Prompt|undefined;
  onApprovalChange?:(pending:boolean)=>void;
  private active:{id:string;stop:AbortController;done:Promise<void>}|undefined;
  private outcome:{id:string;status:string;error?:string;summary?:string;output?:string}|undefined;
  private planning:AbortController|undefined;
  private readonly routes:WorkspaceRoutes;
  private readonly chats:Chats;
  private writingChat:Promise<void>=Promise.resolve();
  private configuring=false;
  private keyCheck:AbortController|undefined;
  private events:RouteEvent[]=[];
  private get gateway(){return this.routes.gateway;}
  constructor(private readonly store:TaskStore,private readonly infer?:Infer,vault?:Vault) {
    this.routes=new WorkspaceRoutes(vault);
    this.chats=new Chats(vault);
  }

  private idle() {
    this.keyCheck?.abort();
    if (this.active || this.draft || this.planning || this.configuring) throw new Error("Finish or discard the current task first.");
  }

  // Only the trusted native picker and launcher can supply a root.
  async open(input:string) {
    this.idle();
    const root=path.resolve(input);
    if (!path.isAbsolute(input) || root===path.parse(root).root || sensitivePath(root) ||
      !fs.lstatSync(root).isDirectory()) throw new Error("Choose an existing project directory.");
    const stamp=directoryChain(root);
    const identity=workspaceIdentity(root);
    this.website.stop();
    this.configuring=true;
    try {
      await this.writingChat;
      await this.routes.open(identity);
      await this.chats.open(identity);
    } finally {this.configuring=false;}
    this.events=[];
    this.root=root;
    this.identity=identity;
    this.stamp=stamp;
    this.outcome=undefined;
    return this.state();
  }

  private check() {
    if (!this.root || directoryChain(this.root)!==this.stamp || workspaceIdentity(this.root)!==this.identity) {
      throw new Error("Open the workspace again. The directory is missing or changed.");
    }
  }

  private reader() {
    return new ToolExecutor(new ActionTracker(),{...defaultAgentConfig(this.root),maxFileSizeToRead:256000});
  }

  private read(name:string) {
    const body=this.reader().getEffectiveText(name);
    if (body===undefined || redact(body)!==body) throw new Error("File missing or sensitive.");
    assertReviewable(name,body);
    return {body,hash:contentDigest(body)};
  }

  private record(key:string) {
    const record=this.store.inspect("cli",key);
    if (record.data.identity!==this.identity) throw new Error("Task outside this workspace.");
    return record;
  }

  private models() {
    if (!this.root || !this.routes.available) return [];
    return this.gateway.config.models.filter(m=>m.tools && m.structured && this.gateway.eligible(m,this.identity))
      .map(m=>({id:m.id,provider:m.provider}));
  }

  private session(selected:string) {
    const routing=new RoutingSession(this.gateway,{notify:event=>this.events.push(event)});
    routing.bindWorkspace(this.root);
    if(selected){
      const match=this.models().find(m=>m.id===selected);
      if(!match)throw new Error("Selected model unavailable.");
      routing.permittedModels=[match];
    }
    return routing;
  }

  private state() {
    if (this.draft && Date.now()>=this.draft.expires) {
      this.outcome={id:this.draft.plan.id,status:"expired",error:"Plan expired. Request a new plan."};
      this.draft=undefined;
    }
    const plan=this.draft?.plan;
    let progress;
    if (this.active) {
      try {
        const data=this.record(this.active.id).data;
        progress={steps:data.steps,tools:data.tools,requests:data.requests,tokens:data.tokens,cost:data.costMicros};
      } catch { /* Execution has not saved its first journal entry. */ }
    }
    return {
      root:this.root,name:path.basename(this.root),models:this.models(),
      routes:this.routes.describe(),events:this.events,
      planning:!!this.planning,active:this.active?.id,progress,outcome:this.outcome,
      draft:plan && {id:plan.id,goal:plan.goal,spec:plan.specification,steps:plan.steps,
        interfaceGap:plan.specification && interfaceGap(plan.goal,plan.specification)},
      approval:this.prompt && {id:this.prompt.id,nonce:this.prompt.nonce,preview:this.prompt.preview,expiresAt:this.prompt.expiresAt},
    };
  }

  private approve:Approval=(actions,signal,expiresAt)=>{
    const key=this.active?.id;
    if (!key || !expiresAt || signal.aborted || this.prompt || !actions.length ||
        actions.some(a=>a.taskId!==key || a.workspace!==this.root)) return Promise.resolve(false);
    this.check();
    const preview=reviewActions(actions);
    if (preview.length>500000) throw new Error("Review too large. Split the change.");
    return new Promise(resolve=>{
      const abort=()=>finish(false);
      const finish=(accept:boolean)=>{
        this.prompt=undefined;
        signal.removeEventListener("abort",abort);
        resolve(accept && !signal.aborted && Date.now()<expiresAt);
        this.onApprovalChange?.(false);
      };
      this.prompt={id:key,nonce:randomUUID(),preview,expiresAt,finish};
      signal.addEventListener("abort",abort,{once:true});
      this.onApprovalChange?.(true);
    });
  };

  private execute(key:string,work:(signal:AbortSignal)=>Promise<{status:string;output?:string;summary?:string}>) {
    const stop=new AbortController();
    this.outcome=undefined;
    const done=Promise.resolve().then(()=>work(stop.signal)).then(result=>{
      this.outcome={id:key,...result};
    }).catch(error=>{
      this.outcome={id:key,status:stop.signal.aborted ? "cancelled" : "failed",error:displayError(error)};
    }).finally(()=>{
      this.prompt?.finish(false);
      this.active=undefined;
    });
    this.active={id:key,stop,done};
  }

  // Manual saves and terminal commands share the runtime's lock, journal and action checks.
  private manual(input:Save) {
    this.idle();
    const label=input.type==="command" ? "Terminal command" : "Edit "+input.file;
    const plan=new Planner(this.store).createPlanFromSteps(label,[{id:"manual",description:label,dependencies:[]}]);
    this.execute(plan.id,signal=>this.store.queue.exclusive(this.root,async()=>{
      this.check();
      const run=new TaskRun(label,this.root,this.approve,{signal},plan.id);
      const step=plan.steps[0]!;
      plan.status=step.status="in_progress";
      run.tracker.stepId=step.id;
      const save=this.store.journal("cli",plan,run);
      run.tracker.onChange=save;
      try {
        await run.runFixed(()=>{
          if (input.type==="command") run.executor.queueShell(input.command,randomUUID());
          else {
            const {body,hash}=this.read(input.file);
            if (input.hash!==hash) throw new Error("File changed on disk. Reopen it before saving.");
            if (body===input.body) throw new Error("No edits to save.");
            run.executor.modifyFile(input.file,input.body,randomUUID());
          }
        },()=>this.check());
        step.status="completed";
        plan.status="completed";
        step.result=run.tracker.getActions()[0]?.evidence ?? "Completed";
      } catch (error) {
        step.status="failed";
        step.error=displayError(error);
        plan.status=signal.aborted ? "cancelled" : "failed";
      } finally {save();}
      const shell=run.tracker.getActions()[0]?.shell;
      const output=shell ? cleanDisplay((shell.stdout+"\n"+shell.stderr).slice(0,24000)) : "";
      return {status:plan.status,output,...(step.error && {error:step.error})};
    }));
  }

  async dispatch(raw:unknown) {
    const parsed=operation.safeParse(raw);
    if (!parsed.success) throw new Error("Invalid request. Check paths, input size and sensitive content.");
    const req=parsed.data;
    if(req.type==="siteStop"){this.website.stop();return true;}
    if (this.configuring) throw new Error("Workspace settings are updating. Try again.");
    if (req.type==="state") return this.state();
    if (req.type==="cancel") {
      if (this.active?.id===req.id) this.active.stop.abort();
      else if (this.draft?.plan.id===req.id) this.draft=undefined;
      else if (req.id==="planning" && this.planning) this.planning.abort();
      else throw new Error("Task no longer active.");
      return this.state();
    }
    this.check();
    switch(req.type) {
      case "chatState":
        await this.writingChat;
        return this.chats.describe();
      case "chat": {
        if(req.change.kind!=="append")this.idle();
        const write=this.writingChat.then(()=>this.chats.update(req));
        this.writingChat=write.then(()=>{},()=>{});
        return write;
      }
      case "siteReview":
        this.idle();
        return this.website.review(this.root);
      case "siteStart": {
        this.idle();
        this.configuring=true;
        try{
          const result=await this.website.start(this.root,req.nonce);
          this.check();
          return result;
        }catch(error){
          this.website.stop();
          throw error;
        }finally{this.configuring=false;}
      }
      case "testKey": {
        this.idle();
        const check=this.keyCheck=new AbortController();
        try{
          const signal=AbortSignal.any([check.signal,AbortSignal.timeout(12000)]);
          return await this.routes.testKey(req,signal);
        }finally{if(this.keyCheck===check)this.keyCheck=undefined;}
      }
      case "routes": {
        this.idle();
        this.configuring=true;
        try {await this.routes.update(req);} finally {this.configuring=false;}
        this.events=[];
        break;
      }
      case "tree": {
        const lines=this.reader().listFiles(req.dir || ".",false,"tree").split("\n");
        return lines.filter(line=>line!=="(empty)" && file.safeParse(line.replace(/\/$/,"")).success)
          .sort((a,b)=>Number(b.endsWith("/"))-Number(a.endsWith("/")) || a.localeCompare(b)).slice(0,500);
      }
      case "read": return this.read(req.file);
      case "save": case "command": this.manual(req);break;
      case "memory": return this.store.memory.list("cli",this.root).filter(m=>!m.stale).map(m=>({kind:m.category,text:m.body}));
      case "history": return this.store.list("cli").filter(t=>{
        try {return this.record(t.id).data.identity===this.identity;} catch {return false;}
      });
      case "result": {
        const record=this.record(req.id);
        const {data,status}=record;
        let files;
        try { files=this.store.changes("cli",req.id).list(); } catch { /* No reviewable checkpoint. */ }
        const failed=data.steps.find(step=>step.status==="failed");
        const last=data.history.at(-1);
        const modelFailed=!!failed && (failed.error?.startsWith("Routing paused") ||
          (last?.event==="failure" && last.reason===failed.error));
        const failures=modelFailed ? data.history.filter(e=>e.event==="failure").slice(-10) : [];
        const verified=Array.from(new Set(data.actions.filter(a=>a.status==="executed" && a.contentHash &&
          (a.type==="code_analysis" || a.userApproved)).map(a=>a.path)));
        return {status,files,failures,verified,fixable:canPlanFix(record),retryable:canRetrySpecification(record),detail:taskView(this.store,"cli",req.id).detail,
          steps:data.steps,cost:data.costMicros,tokens:data.tokens,requests:data.requests};
      }
      case "diff":
        this.record(req.id);
        return this.store.changes("cli",req.id).diff(req.file);
      case "ask": case "plan": case "fix": case "revise": {
        const prior=this.draft;
        if (req.type!=="revise") this.idle();
        else if (!prior || prior.plan.id!==req.id || prior.expires<=Date.now()) throw new Error("Draft unavailable.");
        if(!prior)this.events=[];
        if(req.type==="ask"){
          this.outcome=undefined;
          const greeting=/^(?:hi+|hey+|hello+)(?:[ ,]+kyro)?[!?. ]*$/i.test(req.goal);
          const context=greeting?{summary:"",excerpts:[]}:
            {...projectContext(this.root,req.goal),conversation:this.chats.context(req.goal)};
          this.check();
          const local=greeting?"":"Local workspace summary\n\n"+context.summary;
          if(structureOnly(req.goal))return {...this.state(),answer:local};
          if(!this.routes.available || !this.gateway.config.models.some(m=>this.gateway.eligible(m,this.identity))){
            return {...this.state(),answer:local,notice:this.routes.describe().blocked?
              "Protected settings could not be opened. Check the OS key store.":
              "No eligible model is configured. Add a model in Settings for an AI answer."};
          }
          const routing=this.session(req.model);
          const signal=(this.planning=new AbortController()).signal;
          let answer:string|undefined,notice:string|undefined;
          try{
            answer=await answerQuestion(req.goal,context,routing,signal);
          }catch(error){
            if(signal.aborted)throw Error("Question cancelled.");
            notice=displayError(error);
          }finally{this.planning=undefined;}
          signal.throwIfAborted();
          this.check();
          return {...this.state(),answer:answer ?? local,notice};
        }
        this.routes.assertAvailable();
        if(req.type==="fix" && !canPlanFix(this.record(req.id)))throw Error("No eligible failed checks in this project.");
        const routing=prior?.routing ?? this.session(req.type==="revise"?"":req.model);
        const planner=prior?.planner ?? new Planner(this.store);
        this.draft=undefined;
        this.outcome=undefined;
        const signal=(this.planning=new AbortController()).signal;
        try {
          const plan=req.type==="plan" ? await planner.createSpecification(req.goal,routing,signal,this.chats.context(req.goal)) :
            await planner.reviseSpecification(req.id,req.type==="fix" ?
              "Fix the implementation using the failed check evidence. Preserve the original acceptance tests and requirements." :
              req.feedback,routing,signal);
          signal.throwIfAborted();
          this.check();
          this.draft={plan,planner,routing,expires:Date.now()+300000};
        } catch(error){
          if(prior?.plan.status==="pending" && !signal.aborted)this.draft=prior;
          throw error;
        } finally { this.planning=undefined; }
        break;
      }
      case "retry": {
        this.idle();
        this.routes.assertAvailable();
        const routing=this.session(req.model);
        const planner=new Planner(this.store);
        const plan=planner.retrySpecification(req.id,routing);
        this.outcome=undefined;
        this.events=[];
        this.draft={plan,planner,routing,expires:Date.now()+300000};
        break;
      }
      case "run": {
        const draft=this.draft;
        if (!draft || draft.plan.id!==req.id || draft.expires<=Date.now()) throw new Error("Plan unavailable.");
        this.draft=undefined;
        draft.routing.hooks.retryRecovered=true;
        draft.routing.hooks.retryToolCall=true;
        this.execute(req.id,async signal=>{
          const result=await draft.planner.runPlan(req.id,this.approve,this.root,{
            signal,routing:draft.routing,checkpoint:async()=>this.check(),...(this.infer && {infer:this.infer}),
          });
          const failed=result.steps.find(step=>step.status==="failed");
          const last=draft.routing.history.at(-1);
          const summary=failed?.error==="Approval timed out" ?
            failed.id+" stopped because the action review expired. The pending changes were not applied." :
            failed && last?.event==="paused" && failed.error?.startsWith("Routing paused")?
            failed.id+" stopped. "+(last.model || "Routing")+" reported "+last.reason+"."+
              (result.actions?.length===0?" No actions ran.":"") :
            failed && last?.event==="failure" && failed.error===last.reason ?
              failed.id+" stopped. "+last.model+" reported "+last.reason+(last.httpStatus?" (HTTP "+last.httpStatus+")":"")+"." :
            failed?.error ? failed.id+" stopped. "+cleanDisplay(failed.error).slice(0,350) : undefined;
          return {status:result.status,...(summary && {summary})};
        });
        break;
      }
      case "decide": {
        const prompt=this.prompt;
        if (!prompt || prompt.id!==req.id || prompt.nonce!==req.nonce) throw new Error("Approval unavailable.");
        prompt.finish(req.accept);
        break;
      }
    }
    return this.state();
  }

  async close() {
    this.keyCheck?.abort();
    this.website.stop();
    this.planning?.abort();
    this.active?.stop.abort();
    await this.active?.done;
    await this.writingChat;
    this.routes.clear();
  }
}
