import { randomUUID } from "node:crypto";
import { statSync } from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { redact, workspaceIdentity } from "../../ai/providers.js";
import { contentDigest } from "../agent/action-tracker.js";
import { terms } from "../repository/index.js";

export const categories = ["session","project","preference","decision","failure","solution","instruction"] as const;
const category = z.enum(categories);
type Category = z.infer<typeof category>;
const timestamp=z.number().int().nonnegative();
const schema=z.object({
  id:z.string().uuid(), category, source:z.enum(["cli","telegram"]),
  body:z.string().min(1).max(500), created:timestamp, updated:timestamp, expires:timestamp.nullable(),
});
export type MemoryEntry=z.infer<typeof schema> & {stale:boolean};
const day=86_400_000;
const limit=200;
const identifier=z.string().uuid();
const columns="id,category,source,body,created,updated,expires";
const fields="(id TEXT PRIMARY KEY, scope TEXT NOT NULL, category TEXT NOT NULL, source TEXT NOT NULL,"+
  "body TEXT NOT NULL, created INTEGER NOT NULL, updated INTEGER NOT NULL, expires INTEGER) STRICT";

// Apply the same checks to edits and records read after credentials have changed.
function sensitive(body:string) {
  return redact(body)!==body ||
    /(?:^|\s)(?:[\w-]*(?:pwd|passphrase|auth|key|secret|token|password|connection[_-]?string))\s*[:=]/i.test(body) ||
    /(?:[a-z][a-z\d+.\-]*:\/\/)[^\s/]*@/i.test(body) ||
    /[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/.test(body) ||
    /(?:password|passwd|api[_ -]?key|access[_ -]?key|secret|token|credential|authorization|bearer|private[_ -]?key|cookie)\b\s*(?:["']?\s*[:=]|\s+(?:is\s+)?\S+)/i.test(body) ||
    /-----BEGIN |\b(?:gh[pousr]_|github_pat_|xox[baprs]-|AKIA|ASIA|sk-|gsk_|AIza)[\w-]+|\b\d{6,}:[\w-]{12,}|[\w+/=-]{32,}|eyJ[\w-]+\.[\w-]+\./i.test(body);
}

function validate(input:string) {
  const body=input.trim();
  if (!body || body.length>500 || sensitive(body)) throw new Error("Use one short note without credentials or control characters (1-500 characters).");
  return body;
}

function scopeFor(owner:string,workspace:string) {
  if (!owner || !path.isAbsolute(workspace)) throw new Error("Choose an absolute project directory.");
  const root=workspaceIdentity(workspace);
  const stat=statSync(root,{throwIfNoEntry:false,bigint:true});
  if (!stat?.isDirectory() || root===path.parse(root).root) throw new Error("Choose an existing project directory.");
  // A replacement directory at the same path must not inherit the original project's notes.
  return contentDigest(JSON.stringify([owner,root,String(stat.dev),String(stat.ino),String(stat.birthtimeNs)]));
}

function expiry(kind:Category,now:number) {
  return kind==="session" ? null : now+(kind==="failure" ? 14 : 90)*day;
}

const tableFor=(kind:Category)=>kind==="session" ? "session_memory" : "project_memory";
const stop=new Set("the is of in and for with this that use from to on how should add update change fix please".split(" "));

export class ProjectMemory {
  constructor(private readonly db:DatabaseSync,private readonly clock:()=>number=Date.now) {
    db.exec("PRAGMA temp_store=MEMORY;"+
      "CREATE TABLE IF NOT EXISTS project_memory "+fields+";"+
      "CREATE INDEX IF NOT EXISTS memory_by_scope ON project_memory(scope,updated DESC);"+
      "CREATE TEMP TABLE session_memory "+fields);
  }

  private rows(scope:string) {
    const rows=this.db.prepare("SELECT "+columns+" FROM project_memory WHERE scope=? UNION ALL "+
      "SELECT "+columns+" FROM session_memory WHERE scope=? ORDER BY updated DESC,id").all(scope,scope);
    const now=this.clock();
    return rows.map(row=>{
      const entry=schema.safeParse(row);
      if (!entry.success) throw new Error("Cannot read a memory entry. Check local storage.");
      const data=entry.data;
      const blocked=sensitive(data.body);
      return {...data,body:blocked ? "[withheld]" : data.body,stale:blocked || (data.expires!==null && data.expires<=now)};
    });
  }

  list(owner:string,workspace:string) {
    return this.rows(scopeFor(owner,workspace));
  }

  add(owner:string,workspace:string,kind:string,input:string) {
    const parsed=category.safeParse(kind);
    if (!parsed.success) throw new Error("Choose a category from "+categories.join(", "));
    const scope=scopeFor(owner,workspace);
    const body=validate(input), now=this.clock(), id=randomUUID();
    const table=tableFor(parsed.data);
    const result=this.db.prepare("INSERT INTO "+table+" (scope,"+columns+") SELECT ?,?,?,?,?,?,?,? "+
      "WHERE (SELECT COUNT(*) FROM "+table+" WHERE scope=?)<?")
      .run(scope,id,parsed.data,owner==="cli" ? "cli" : "telegram",body,now,now,expiry(parsed.data,now),scope,limit);
    if (!result.changes) throw new Error("Memory full. Delete an old note first.");
    return id;
  }

  change(owner:string,workspace:string,id:string,action:"edit"|"delete"|"expire",input="") {
    const scope=scopeFor(owner,workspace);
    const entry=identifier.safeParse(id).success && this.rows(scope).find(row=>row.id===id);
    if (!entry) throw new Error("Memory unavailable.");
    const table=tableFor(entry.category);
    const where=" WHERE scope=? AND id=? AND updated=?";
    const args=[scope,id,entry.updated] as const;
    const now=Math.max(this.clock(),entry.updated+1);
    let result;
    if (action==="delete") result=this.db.prepare("DELETE FROM "+table+where).run(...args);
    else if (action==="expire") result=this.db.prepare("UPDATE "+table+" SET updated=?,expires=?"+where).run(now,this.clock(),...args);
    else result=this.db.prepare("UPDATE "+table+" SET body=?,updated=?,expires=?"+where)
      .run(validate(input),now,expiry(entry.category,now),...args);
    if (!result.changes) throw new Error("Memory changed. Review the latest entry.");
  }

  find(owner:string,workspace:string,query:string,automatic=false) {
    const words=[...terms(query.slice(0,4000))].filter(w=>!automatic || !stop.has(w));
    return this.list(owner,workspace).filter(row=>!row.stale).map(row=>{
      const tokens=terms(row.body);
      const overlap=words.filter(w=>tokens.has(w)).length;
      const general=automatic && (row.category==="instruction" || row.category==="preference");
      return {row,score:overlap*2+(general ? 1 : 0)};
    }).filter(item=>item.score>0).sort((a,b)=>b.score-a.score).map(item=>item.row);
  }

  context(owner:string,workspace:string,query:string) {
    // No project yet, unreadable memory or a moved directory should not block ordinary work.
    try {
      const entries:string[]=[];
      for (const row of this.find(owner,workspace,query,true)) {
        const line=JSON.stringify({category:row.category,source:row.source,note:row.body});
        if (Buffer.byteLength([...entries,line].join("\n"))<=1500) entries.push(line);
        if (entries.length===5) break;
      }
      return entries.join("\n");
    } catch { return ""; }
  }
}
