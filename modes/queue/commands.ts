import {setTimeout as sleep} from "node:timers/promises";
import {cleanDisplay} from "../git/review.js";
import {TaskStore} from "../task-store.js";
import {Worker,enqueue,type Submission} from "./worker.js";
import type {Job} from "./store.js";

interface Fields {workspace?:string; priority?:string; at?:string; profile?:string}
export function submission(goal:string,fields:Fields):Submission {
  const {workspace,priority,at,profile}=fields;
  if (!workspace || !goal.trim() || (priority!==undefined && !/^[0-9]$/.test(priority)) ||
      (profile!==undefined && !/^[a-z][a-z0-9_-]{0,39}$/.test(profile))) {
    throw new Error("Use a goal, absolute workspace, optional priority 0 to 9 and optional free profile.");
  }
  if (at!==undefined && (!/^\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d(?:\.\d{1,3})?)?Z$/.test(at) ||
      !Number.isFinite(Date.parse(at)) || new Date(at).toISOString().slice(0,16)!==at.slice(0,16))) {
    throw new Error("Use a UTC schedule such as 2027-01-02T10:30:00Z.");
  }
  return {goal,workspace,...(profile && {profile}),...(at && {due:Date.parse(at)}),
    ...(priority!==undefined && {priority:Number(priority)})};
}

function line(job:Job) {
  return [job.id,job.status,"priority "+job.priority,new Date(job.due).toISOString(),job.task ?? "-",job.workspace,
    job.goal.replace(/\s+/g," ").slice(0,100)].join(" | ");
}

export async function manage(store:TaskStore,owner:string,action:string,value="",fields:Fields={}) {
  const queue=store.queue;
  if (action==="add") return "Queued "+await enqueue(store,owner,submission(value,fields));
  if (action==="list") return cleanDisplay(queue.list(owner).map(line).join("\n") || "No queued jobs.");
  if (action==="show") {
    const {job,events}=queue.inspect(owner,value);
    return cleanDisplay([line(job),...events.map(e=>new Date(Number(e.at)).toISOString()+" "+e.message)].join("\n"));
  }
  if (action==="pause" || action==="resume" || action==="cancel") return value+" | "+queue.control(owner,value,action);
  throw new Error("Use queue add, work, list, show ID, pause ID, resume ID or cancel ID.");
}

async function work(store:TaskStore,drain:boolean) {
  // One terminal can have only one active review prompt, even with two jobs.
  let reviews=Promise.resolve();
  const controller=new AbortController();
  const stop=()=>controller.abort();
  const worker=new Worker(store,"cli",{
    approve:(actions,signal)=>{
      const result=reviews.then(async()=>{
        signal.throwIfAborted();
        if (!process.stdin.isTTY) throw new Error("Interactive approval requires a terminal");
        const {approveCLI}=await import("../planner/agent-step-executor.js");
        signal.throwIfAborted();
        return approveCLI(actions,signal);
      });
      reviews=result.then(()=>{},()=>{});
      return result;
    },
    notify:(id,message)=>{void reviews.then(()=>console.log(cleanDisplay(id+" | "+message)));},
  });
  process.once("SIGINT",stop);
  process.once("SIGTERM",stop);
  try {
    console.log("KYRO queue worker. Use a second terminal for queue controls. Ctrl+C stops active jobs.");
    while (!controller.signal.aborted) {
      worker.poll();
      if (!worker.running && drain) break;
      await sleep(350,undefined,{signal:controller.signal}).catch(()=>{});
    }
  } finally {
    process.off("SIGINT",stop);
    process.off("SIGTERM",stop);
    await worker.stop();
  }
}

export async function queueCLI(action:string,value:string|undefined,fields:Fields & {drain?:boolean}) {
  const store=new TaskStore();
  try {
    if (action==="work") await work(store,!!fields.drain);
    else console.log(await manage(store,"cli",action,value,fields));
  } catch (error) {
    console.error(cleanDisplay(error instanceof Error ? error.message : "Queue unavailable"));
    process.exitCode=1;
  } finally {store.close();}
}
