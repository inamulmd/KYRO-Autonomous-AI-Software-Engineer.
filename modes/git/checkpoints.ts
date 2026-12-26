import type {JobQueue} from "../queue/store.js";
import type {DatabaseSync} from "node:sqlite";
import fs from "node:fs";
import path from "node:path";
import {redact, workspaceIdentity} from "../../ai/providers.js";
import {ActionTracker,contentDigest} from "../agent/action-tracker.js";
import {ToolExecutor} from "../agent/tool-executor.js";
import {defaultAgentConfig,type ActionLog} from "../agent/types.js";
import type {SavedTask} from "../task-store.js";
import {cleanDisplay,fileAction,patch,suggest} from "./review.js";

function identity(workspace:string) {
  const root=workspaceIdentity(workspace);
  const stat=fs.statSync(root,{bigint:true});
  return contentDigest(JSON.stringify([root,String(stat.dev),String(stat.ino),String(stat.birthtimeNs)]));
}

export function initializeCheckpoints(db:DatabaseSync) {
  db.exec("CREATE TABLE IF NOT EXISTS file_checkpoints ("+
    "action TEXT PRIMARY KEY,task TEXT NOT NULL,owner TEXT NOT NULL,root TEXT NOT NULL,"+
    "file TEXT NOT NULL,original TEXT,mode INTEGER,restored INTEGER) STRICT;"+
    "CREATE INDEX IF NOT EXISTS checkpoint_task ON file_checkpoints(owner,task);");
}

// Persist before the write. Only confirmed executions will ever be offered for rollback.
export function capture(db:DatabaseSync,owner:string,action:ActionLog) {
  if (!fileAction(action) || action.status!=="running" || !action.userApproved) return;
  const before=action.details.before;
  const stat=before===undefined ? undefined : fs.lstatSync(path.join(action.workspace,action.path),{throwIfNoEntry:false});
  const mode=stat ? stat.mode & 0o777 : null;
  db.prepare("INSERT OR IGNORE INTO file_checkpoints(action,task,owner,root,file,original,mode) VALUES(?,?,?,?,?,?,?)")
    .run(action.id,action.taskId,owner,identity(action.workspace),action.path,before ?? null,mode);
}

interface Point {
  file:string;
  before:string|undefined;
  afterHash:string|undefined;
  mode:number|null;
  root:string;
  conflict:boolean;
}

export class ChangeReview {
  private readonly points=new Map<string,Point>();
  private readonly reader:ToolExecutor;
  constructor(private readonly db:DatabaseSync,private readonly owner:string,private readonly data:SavedTask,private readonly queue:JobQueue) {
    this.reader=new ToolExecutor(new ActionTracker(),defaultAgentConfig(data.workspace));
    const rows=db.prepare("SELECT * FROM file_checkpoints WHERE owner=? AND task=?").all(owner,data.id);
    for (const action of data.actions) {
      if (!fileAction(action) || action.status!=="executed" || !action.userApproved) continue;
      const row=rows.find(r=>r.action===action.id && r.file===action.path);
      if (!row) throw new Error("Task predates file checkpoints or its checkpoint is unavailable.");
      if (row.restored!==null) continue;
      const before=row.original===null ? undefined : String(row.original);
      const prior=this.points.get(action.path);
      const beforeHash=before===undefined ? undefined : contentDigest(before);
      const afterHash=action.contentHash;
      if (prior) {
        if (prior.afterHash!==beforeHash || prior.root!==row.root) prior.conflict=true;
        prior.afterHash=afterHash;
      } else {
        this.points.set(action.path,{file:action.path,before,afterHash,root:String(row.root),
          mode:row.mode===null ? null : Number(row.mode),conflict:false});
      }
    }
    for (const [file,point] of this.points) {
      if (!point.conflict && point.afterHash===(point.before===undefined ? undefined : contentDigest(point.before))) {
        this.points.delete(file);
      }
    }
  }

  private read(file:string) {
    const point=this.points.get(file);
    if (!point || point.conflict || point.root!==identity(this.data.workspace) ||
        workspaceIdentity(this.data.workspace)!==this.data.identity) throw new Error("Checkpoint conflict. Review manually.");
    const body=this.reader.getEffectiveText(file);
    const stat=fs.lstatSync(path.join(this.data.workspace,file),{throwIfNoEntry:false});
    if ((body===undefined && stat) || (body===undefined ? undefined : contentDigest(body))!==point.afterHash) {
      throw new Error("File changed after KYRO wrote it. Preserving "+file);
    }
    if ([file,body,point.before].some(value=>value && redact(value)!==value)) throw new Error("Sensitive file blocked");
    return {point,body};
  }

  list() {
    return [...this.points.values()].map(point=>{
      let blocked=false;
      try { this.read(point.file); } catch { blocked=true; }
      const status=point.before===undefined ? "A" : point.afterHash===undefined ? "D" : "M";
      return {file:point.file,status,blocked};
    });
  }

  summary() {
    const files=this.list();
    if (!files.length) return "No remaining KYRO file changes.";
    return cleanDisplay([this.data.id,this.data.workspace,...files.map(f=>f.status+" "+f.file+(f.blocked ? " (conflict)" : "")),
      "Suggested commit message",suggest(files.map(f=>f.file))].join("\n"));
  }

  diff(file:string,reverse=false) {
    const {point,body}=this.read(file);
    return cleanDisplay(reverse ? patch(file,body,point.before) : patch(file,point.before,body));
  }

  async rollback(files:readonly string[],approve:(preview:string)=>Promise<boolean>,signal:AbortSignal) {
    return this.queue.exclusive(this.data.workspace,()=>this.applyRollback(files,approve,signal));
  }

  private async applyRollback(files:readonly string[],approve:(preview:string)=>Promise<boolean>,signal:AbortSignal) {
    const selected=[...new Set(files)];
    if (!selected.length) throw new Error("Select at least one file.");
    const tracker=new ActionTracker(this.data.id,this.data.workspace);
    const executor=new ToolExecutor(tracker,defaultAgentConfig(this.data.workspace));
    const preview=()=>cleanDisplay("Undo KYRO changes for "+this.data.id+" in "+this.data.workspace+"\n"+
      selected.map(file=>this.diff(file,true)).join("\n"));
    signal.throwIfAborted();
    const shown=preview();
    if (await approve(shown)!==true) return [];
    signal.throwIfAborted();
    if (shown!==preview()) throw new Error("Rollback changed during approval.");
    // Prepare and validate the whole selection before applying any inverse operation.
    for (const file of selected) {
      const {point,body}=this.read(file);
      if (point.before===undefined) executor.deleteFile(file,"undo");
      else if (body===undefined) executor.createFile(file,point.before,"undo");
      else executor.modifyFile(file,point.before,"undo");
    }
    const restored:string[]=[];
    for (const action of tracker.getPendingMutations()) {
      signal.throwIfAborted();
      const {point}=this.read(action.path);
      const active=this.db.prepare("SELECT 1 FROM file_checkpoints WHERE owner=? AND task=? AND file=? AND restored IS NULL")
        .get(this.owner,this.data.id,action.path);
      if (!active) throw new Error("File was already restored.");
      tracker.updateStatus(action.id,"approved");
      await executor.executeApproved(action.id,signal,30_000);
      if (action.type==="file_create" && point.mode!==null) fs.chmodSync(path.join(this.data.workspace,action.path),point.mode);
      this.db.prepare("UPDATE file_checkpoints SET restored=?,original=NULL WHERE owner=? AND task=? AND file=?")
        .run(Date.now(),this.owner,this.data.id,action.path);
      this.points.delete(action.path);
      restored.push(action.path);
    }
    return restored;
  }
}
