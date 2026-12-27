import {setTimeout as delay} from "node:timers/promises";
import {env} from "../config/env.js";
import {cleanDisplay} from "./git/review.js";
import {TaskStore} from "./task-store.js";

export const telegramOwner = (user:number,chat:number)=>"telegram:"+user+":"+chat;

// CLI monitoring never accepts an arbitrary chat or owner and never transfers control.
export function monitorOwner(telegram=false) {
  if (!telegram) return "cli";
  const id=Number(env.telegramAllowedUserId);
  if (!Number.isSafeInteger(id) || id<=0 || String(id)!==env.telegramAllowedUserId) {
    throw new Error("Set TELEGRAM_ALLOWED_USER_ID to the private owner's numeric ID.");
  }
  return telegramOwner(id,id);
}

export function taskView(store:TaskStore,owner:string,id:string) {
  const {data,status}=store.inspect(owner,id);
  const current=data.steps.find(s=>s.status==="in_progress");
  const done=data.steps.filter(s=>s.status==="completed").length;
  const pending=data.actions.filter(a=>a.status==="pending").length;
  const active=status==="in_progress" || status==="paused";
  const progress=cleanDisplay([
    id+" | "+status+" | "+done+"/"+data.steps.length+" steps complete",
    current && current.id+" | "+current.description.slice(0,300),
    active && pending && "Awaiting approval for "+pending+" action(s)",
    "Turns "+data.turns+"/"+data.maxTurns+" | tools "+data.tools+"/"+data.maxTools+
      " | model requests "+data.requests,
  ].filter(Boolean).join("\n"));
  const results=data.steps.filter(s=>s.result || s.error).map(s=>
    s.id+" | "+s.status+" | "+(s.error ?? s.result)!.slice(0,1800));
  const evidence=data.actions.filter(a=>a.status==="executed" && a.evidence)
    .map(a=>a.type+" "+a.path+" | "+a.evidence);
  const detail=cleanDisplay([progress,data.goal,data.workspace,
    ...(results.length ? ["Step reports",...results] : []),
    ...(evidence.length ? ["Recorded checks",...evidence] : ["No explicit verification evidence recorded."]),
  ].join("\n"));
  return {active,progress,detail};
}

type ViewOptions = {telegram?:boolean;watch?:boolean;diff?:string;changes?:boolean};

export async function monitor(store:TaskStore,id:string|undefined,options:ViewOptions,
  signal:AbortSignal,write:(text:string)=>void) {
  const owner=monitorOwner(options.telegram);
  if (!id) {
    if (options.watch || options.diff!==undefined || options.changes) throw new Error("Provide a task ID.");
    write(cleanDisplay(store.summary(owner)));
    return;
  }
  if (options.diff!==undefined || options.changes) {
    if (options.watch || (options.changes && options.diff!==undefined)) throw new Error("Choose one review option.");
    const changes=store.changes(owner,id);
    write(options.diff===undefined ? changes.summary() : changes.diff(options.diff));
    return;
  }
  let last="";
  while (!signal.aborted) {
    const view=taskView(store,owner,id);
    if (!options.watch || !view.active) {
      write(view.detail);
      return;
    }
    if (view.progress!==last) write(view.progress);
    last=view.progress;
    await delay(750,undefined,{signal});
  }
}

export async function tasksCLI(id:string|undefined,options:ViewOptions) {
  const stop=new AbortController();
  const cancel=()=>stop.abort();
  process.once("SIGINT",cancel);
  const store=new TaskStore();
  try {
    await monitor(store,id,options,stop.signal,console.log);
  } catch (error) {
    if (!stop.signal.aborted) {
      console.error(cleanDisplay(error instanceof Error ? error.message : "Task unavailable"));
      process.exitCode=1;
    }
  } finally {
    process.off("SIGINT",cancel);
    store.close();
  }
}
