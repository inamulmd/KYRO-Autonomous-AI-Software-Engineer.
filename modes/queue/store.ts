import {randomUUID} from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type {DatabaseSync} from "node:sqlite";
import {z} from "zod";
import {redact,workspaceIdentity} from "../../ai/providers.js";

function atomic<T>(db:DatabaseSync,operation:()=>T) {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result=operation();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

function overlaps(a:string,b:string) {
  const contains=(parent:string,child:string)=>child===parent ||
    child.startsWith(parent.endsWith(path.sep) ? parent : parent+path.sep);
  return contains(a,b) || contains(b,a);
}

export function fingerprint(root:string) {
  const stat=fs.statSync(root,{bigint:true});
  if (!stat.isDirectory() || workspaceIdentity(root)!==root) throw new Error("Queue workspace unavailable");
  return [stat.dev,stat.ino,stat.birthtimeNs].join("/");
}

const policy=z.strictObject({
  switchProvider:z.boolean(),switchModel:z.boolean(),
  providers:z.array(z.string()), local:z.boolean(), profile:z.string().optional(),
  models:z.array(z.object({id:z.string(),provider:z.string()})),
  requests:z.number().int().positive(), tokens:z.number().int().positive(),
});
export type QueuePolicy=z.infer<typeof policy>;
export type Job={id:string;workspace:string;goal:string;priority:number;due:number;status:string;task:string|null};
export type Claim=Job & {token:string;stamp:string;policy:QueuePolicy};
export type Control="pause"|"resume"|"cancel";
export const slots=2;

export class JobQueue {
  constructor(private readonly db:DatabaseSync) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS jobs(
        id TEXT PRIMARY KEY, owner TEXT NOT NULL, workspace TEXT NOT NULL, stamp TEXT NOT NULL,
        goal TEXT NOT NULL, priority INTEGER NOT NULL, due INTEGER NOT NULL, policy TEXT NOT NULL,
        status TEXT NOT NULL, task TEXT, token TEXT
      ) STRICT;
      CREATE INDEX IF NOT EXISTS jobs_ready ON jobs(owner,status,priority DESC,due);
      CREATE TABLE IF NOT EXISTS workspace_locks(
        token TEXT PRIMARY KEY, workspace TEXT NOT NULL, pid INTEGER NOT NULL, job TEXT UNIQUE
      ) STRICT;
      CREATE TABLE IF NOT EXISTS job_events(
        job TEXT NOT NULL, at INTEGER NOT NULL, message TEXT NOT NULL
      ) STRICT;
      CREATE INDEX IF NOT EXISTS events_by_job ON job_events(job);
    `);
  }

  private event(id:string,message:string) {
    this.db.prepare("INSERT INTO job_events VALUES(?,?,?)").run(id,Date.now(),redact(message).slice(0,500));
  }

  // Called under the same write transaction as claim. Never expire a live worker
  // by elapsed time. A crashed job requires explicit review before unlocking.
  private locks() {
    const rows=this.db.prepare("SELECT * FROM workspace_locks").all();
    return rows.filter(row=>{
      const pid=Number(row.pid);
      if (pid===process.pid || pid===0) return true;
      try { process.kill(pid,0); return true; }
      catch (error) { if ((error as NodeJS.ErrnoException).code!=="ESRCH") return true; }
      if (row.job) {
        this.db.prepare("UPDATE jobs SET status='needs_review' WHERE id=?").run(row.job);
        this.db.prepare("UPDATE workspace_locks SET pid=0 WHERE token=?").run(row.token!);
        this.event(String(row.job),"Worker exited. Inspect effects and stop any surviving commands before cancelling this job to unlock.");
        row.pid=0;
        return true;
      }
      this.db.prepare("DELETE FROM workspace_locks WHERE token=?").run(row.token!);
      return false;
    });
  }

  async exclusive<T>(workspace:string,run:()=>Promise<T>,lease?:string) {
    const root=workspaceIdentity(workspace);
    const token=lease ?? randomUUID();
    const allowed=atomic(this.db,()=>{
      const locks=this.locks();
      if (lease) return locks.some(l=>l.token===lease && l.workspace===root && l.pid===process.pid);
      if (locks.some(l=>overlaps(String(l.workspace),root))) return false;
      this.db.prepare("INSERT INTO workspace_locks VALUES(?,?,?,NULL)").run(token,root,process.pid);
      return true;
    });
    if (!allowed) throw new Error("Workspace is locked by another KYRO task. Check the queue or retry after it finishes.");
    try { return await run(); }
    finally {
      if (!lease) this.db.prepare("DELETE FROM workspace_locks WHERE token=? AND pid=?").run(token,process.pid);
    }
  }

  add(owner:string,workspace:string,goal:string,rules:QueuePolicy,priority=5,due=Date.now()) {
    const root=workspaceIdentity(workspace);
    if (!path.isAbsolute(workspace) || root===path.parse(root).root || root.split(path.sep).some(p=>[".git",".kyro"].includes(p.toLowerCase())) || !goal.trim() || goal.length>8000 ||
        /[\x00-\x08\x0b-\x1f\x7f]/.test(goal) || /[\x00-\x1f]/.test(root) ||
        redact(goal)!==goal || redact(root)!==root || !Number.isInteger(priority) || priority<0 || priority>9 ||
        !Number.isSafeInteger(due) || due<0 || due>8.64e15) throw new Error("Invalid queue request. Check workspace, goal, priority and schedule.");
    const id="job_"+randomUUID();
    const stamp=fingerprint(root);
    return atomic(this.db,()=>{
      const size=this.db.prepare("SELECT count(*) AS n FROM jobs WHERE status IN ('queued','paused')").get()!;
      if (Number(size.n)>=100) throw new Error("Queue full");
      this.db.prepare("INSERT INTO jobs VALUES(?,?,?,?,?,?,?,?,'queued',NULL,NULL)")
        .run(id,owner,root,stamp,goal.trim(),priority,due,JSON.stringify(policy.parse(rules)));
      this.event(id,"Queued");
      return id;
    });
  }

  list(owner:string) {
    return atomic(this.db,()=>{
      this.locks();
      return this.db.prepare(`SELECT id,workspace,goal,priority,due,status,task FROM jobs WHERE owner=?
        ORDER BY status IN ('completed','cancelled','failed') ASC,rowid DESC LIMIT 120`).all(owner) as Job[];
    });
  }

  inspect(owner:string,id:string) {
    return atomic(this.db,()=>{
      this.locks();
      const job=this.db.prepare("SELECT id,workspace,goal,priority,due,status,task FROM jobs WHERE id=? AND owner=?").get(id,owner) as Job|undefined;
      if (!job) throw new Error("Job unavailable");
      const events=this.db.prepare("SELECT at,message FROM job_events WHERE job=? ORDER BY rowid DESC LIMIT 40").all(id).reverse();
      return {job,events};
    });
  }

  control(owner:string,id:string,command:Control) {
    return atomic(this.db,()=>{
      this.locks();
      const job=this.db.prepare("SELECT status,token FROM jobs WHERE id=? AND owner=?").get(id,owner);
      if (!job) throw new Error("Job unavailable");
      const current=String(job.status);
      let next="";
      if (command==="pause") next=current==="queued" ? "paused" : current==="running" ? "pausing" : "";
      if (command==="resume" && ["paused","pausing"].includes(current)) next=job.token ? "running" : "queued";
      if (command==="cancel" && ["queued","running","pausing","paused","needs_review"].includes(current)) {
        next=job.token && current!=="needs_review" ? "cancelling" : "cancelled";
      }
      if (!next) throw new Error("Cannot "+command+" a "+current+" job");
      if (current==="needs_review") this.db.prepare("DELETE FROM workspace_locks WHERE job=? AND pid=0").run(id);
      this.db.prepare("UPDATE jobs SET status=? WHERE id=?").run(next,id);
      this.event(id,next);
      return next;
    });
  }

  claim(owner:string,now=Date.now()):Claim|undefined {
    return atomic(this.db,()=>{
      const locks=this.locks();
      if (locks.filter(l=>l.job && l.pid!==0).length>=slots) return;
      const rows=this.db.prepare(`SELECT * FROM jobs WHERE owner=? AND status='queued' AND due<=?
        ORDER BY priority DESC,due,rowid`).all(owner,now);
      const row=rows.find(j=>!locks.some(l=>overlaps(String(l.workspace),String(j.workspace))));
      if (!row) return;
      const token=randomUUID(),id=String(row.id);
      const rules=policy.parse(JSON.parse(String(row.policy)));
      this.db.prepare("INSERT INTO workspace_locks VALUES(?,?,?,?)").run(token,row.workspace!,process.pid,id);
      this.db.prepare("UPDATE jobs SET status='running',token=? WHERE id=?").run(token,id);
      this.event(id,"Worker claimed workspace");
      return {...row,token,policy:rules,status:"running"} as Claim;
    });
  }

  state(job:Claim) {
    const row=this.db.prepare("SELECT status FROM jobs WHERE id=? AND token=?").get(job.id,job.token);
    if (!row) throw new Error("Lost queue claim");
    return String(row.status);
  }

  progress(job:Claim,text:string,task?:string) {
    this.state(job);
    if (task) this.db.prepare("UPDATE jobs SET task=? WHERE id=? AND token=?").run(task,job.id,job.token);
    this.event(job.id,text);
  }

  acknowledgePause(job:Claim) {
    if (this.db.prepare("UPDATE jobs SET status='paused' WHERE id=? AND token=? AND status='pausing'")
      .run(job.id,job.token).changes) this.event(job.id,"Paused at a safe boundary");
  }

  finish(job:Claim,status:"completed"|"cancelled"|"failed",detail:string) {
    return atomic(this.db,()=>{
      const current=this.state(job);
      if (current==="cancelling" && status!=="completed") status="cancelled";
      if (!this.db.prepare("DELETE FROM workspace_locks WHERE token=? AND pid=? AND job=?")
        .run(job.token,process.pid,job.id).changes) throw new Error("Lost workspace lock");
      this.db.prepare("UPDATE jobs SET status=?,token=NULL WHERE id=? AND token=?").run(status,job.id,job.token);
      this.event(job.id,status+" | "+detail);
      return status;
    });
  }
}
