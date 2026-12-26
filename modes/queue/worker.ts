import {setTimeout as sleep} from "node:timers/promises";
import {modelGateway,RoutingSession,type ModelGateway} from "../../ai/model-gateway.js";
import {redact,supportsLocal} from "../../ai/providers.js";
import {Planner} from "../planner/planner.js";
import type {TaskStore} from "../task-store.js";
import type {Approval,Infer} from "../agent/agent.js";
import {fingerprint,slots,type Claim} from "./store.js";

export interface Submission {
  workspace:string;
  goal:string;
  priority?:number;
  due?:number;
  profile?:string;
}

export async function enqueue(store:TaskStore,owner:string,input:Submission,gateway=modelGateway()) {
  const session=new RoutingSession(gateway);
  session.bindWorkspace(input.workspace);
  if (input.profile) await session.useProfile(input.profile);
  // Never expand the set of possible destinations while the job waits for a worker.
  const models=gateway.config.models.filter(m=>gateway.eligible(m,session.workspace,session) && m.tools &&
    (m.provider!=="ollama" || m.tasks.some(p=>supportsLocal(m,p))))
    .map(({id,provider})=>({id,provider}));
  if (!models.length) throw new Error("No authorized free tool model. Check credentials, workspace and profile.");
  return store.queue.add(owner,input.workspace,input.goal,{
    switchProvider:gateway.config.autoProviderSwitch,switchModel:gateway.config.autoModelSwitch,
    providers:[...new Set(models.map(m=>m.provider))],models,profile:input.profile,
    local:session.localLocked,requests:session.requestLimit,tokens:session.tokenLimit,
  },input.priority,input.due);
}

export interface WorkerOptions {
  approve:Approval;
  notify?:(id:string,message:string)=>void;
  gateway?:ModelGateway;
  infer?:Infer;
}

export class Worker {
  private readonly active=new Map<string,{controller:AbortController;done:Promise<void>}>();
  private stopping=false;
  constructor(private readonly store:TaskStore,private readonly owner:string,private readonly options:WorkerOptions) {}

  get running() {return this.active.size;}

  // A single poll can only fill the two local slots. The database enforces the
  // same bound across workers. Launches yield before any model or tool work.
  poll() {
    if (this.stopping) return;
    while (this.running<slots) {
      const job=this.store.queue.claim(this.owner);
      if (!job) break;
      const controller=new AbortController();
      const done=this.execute(job,controller).finally(()=>this.active.delete(job.id));
      this.active.set(job.id,{controller,done});
      void done.catch(()=>console.error("Queue finalization failed. Inspect "+job.id));
    }
  }

  async idle() {
    await Promise.all([...this.active.values()].map(a=>a.done));
  }

  async stop() {
    this.stopping=true;
    for (const a of this.active.values()) a.controller.abort(new Error("Worker stopped"));
    await this.idle();
  }

  private async execute(job:Claim,controller:AbortController) {
    const queue=this.store.queue;
    const notify=(message:string)=>{
      try {this.options.notify?.(job.id,redact(message));} catch { /* Delivery cannot repeat a task. */ }
    };
    const progress=(message:string,task?:string)=>{
      queue.progress(job,message,task);
      notify(message);
    };
    const check=()=>{
      const state=queue.state(job);
      if (state==="cancelling") controller.abort(new Error("Cancelled by owner"));
      if (fingerprint(job.workspace)!==job.stamp) throw new Error("Queue workspace changed");
      return state;
    };
    const watch=setInterval(()=>{
      try {check();} catch {controller.abort(new Error("Queue claim or workspace changed"));}
    },200);
    const checkpoint=async(signal:AbortSignal)=>{
      for (;;) {
        const state=check();
        signal.throwIfAborted();
        if (state==="running") return;
        if (state==="pausing") queue.acknowledgePause(job);
        if (state!=="pausing" && state!=="paused") throw new Error("Job no longer running");
        await sleep(150,undefined,{signal});
      }
    };
    let outcome:"completed"|"cancelled"|"failed"="failed";
    let detail="Execution stopped";
    try {
      await checkpoint(controller.signal);
      const gateway=this.options.gateway ?? modelGateway();
      const session=new RoutingSession(gateway,{notify:event=>progress(event.event+" "+event.model)});
      session.bindWorkspace(job.workspace);
      session.beforeAttempt=checkpoint;
      session.localLocked ||= job.policy.local;
      session.permittedProviders=job.policy.providers;
      session.permittedModels=job.policy.models;
      if (job.policy.profile) await session.useProfile(job.policy.profile);
      session.requestLimit=Math.min(session.requestLimit,job.policy.requests);
      session.tokenLimit=Math.min(session.tokenLimit,job.policy.tokens);
      if ((!job.policy.switchProvider && gateway.config.autoProviderSwitch) ||
          (!job.policy.switchModel && gateway.config.autoModelSwitch)) {
        throw new Error("Routing policy widened. Review the queue request and submit again.");
      }
      if (!gateway.config.models.some(m=>m.tools && gateway.eligible(m,session.workspace,session))) {
        throw new Error("Queued model authorization unavailable");
      }
      const planner=new Planner(this.store,this.owner);
      const plan=planner.createPlanFromSteps(job.goal,[{id:"agent",description:job.goal,dependencies:[]}]);
      progress("Running "+plan.id,plan.id);
      const approve:Approval=async(actions,signal)=>{
        await checkpoint(signal);
        progress("Awaiting approval for "+actions.length+" action(s)");
        const allowed=await this.options.approve(actions,signal);
        progress(allowed ? "Approved" : "Rejected");
        return allowed;
      };
      const result=await planner.runPlan(plan.id,approve,job.workspace,{
        routing:session,signal:controller.signal,checkpoint,queueLease:job.token,
        ...(this.options.infer && {infer:this.options.infer}),
      });
      outcome=result.status==="completed" ? "completed" : result.status==="cancelled" ? "cancelled" : "failed";
      detail=plan.id+" | "+(result.steps[0]?.error ?? result.status);
    } catch (error) {
      if (controller.signal.aborted) outcome="cancelled";
      detail=error instanceof Error ? error.message : "Worker error";
    } finally {
      clearInterval(watch);
      const status=queue.finish(job,outcome,detail);
      notify(status+" | "+detail.slice(0,300));
    }
  }
}
