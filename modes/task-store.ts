import {outputIssues, planProblems, requestIssues} from "../ai/model-errors.js";
import {JobQueue} from "./queue/store.js";
import { DailySpend, usd } from "../ai/task-routing.js";
import { capture, ChangeReview, initializeCheckpoints } from "./git/checkpoints.js";
import { specificationSchema, stepsFor, trace } from "./spec/specification.js";
import { ProjectMemory } from "./memory/store.js";
import { DatabaseSync } from "node:sqlite";
import { mkdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { z } from "zod";
import { redact, workspaceIdentity } from "../ai/providers.js";
import type { Plan } from "./planner/types.js";
import type { TaskRun } from "./agent/agent.js";
import { actionDigest, contentDigest } from "./agent/action-tracker.js";

const count = z.number().int().nonnegative();
const step = z.object({
  id: z.string().min(1), description: z.string().min(1), dependencies: z.array(z.string()),
  status: z.enum(["pending","in_progress","completed","failed","skipped"]),
  result: z.string().optional(), error: z.string().optional(),
});
const event = z.object({
  at: count, model: z.string(), event: z.enum(["selected","switch","retry","failure","paused","resumed"]),
  provider: z.string().optional(), previousProvider: z.string().optional(), keySlot: z.number().int().positive().optional(),
  position: z.number().int().min(1).max(100).optional(),
  billingScope: z.enum(["shared","key"]).optional(),
  planIssue: z.enum(planProblems).optional(),
  outputIssue: z.enum(outputIssues).optional(), requestIssue: z.enum(requestIssues).optional(),
  elapsedMs: count.optional(), httpStatus: count.min(200).max(599).optional(),
  providerCode: count.min(400).max(599).optional(), localTimeout: z.boolean().optional(),
  reason: z.string().optional(), from: z.string().optional(), retryAt: count.optional(),
});
const digest = z.string().regex(/^[0-9a-f]{64}$/);
const action = z.object({
  id: z.string().uuid(), stepId: z.string(), timestamp: count, path: z.string(),
  type: z.enum(["code_analysis","file_create","file_modify","file_delete","folder_create","folder_delete","tool_execute"]),
  status: z.enum(["pending","approved","running","executed","failed","cancelled","expired","rejected"]),
  userApproved: z.boolean().optional(), evidence: z.string().optional(),
  toolCallId: z.string().optional(), effectHash: digest, contentHash: digest.optional(),
});
const deadlines = z.array(z.tuple([z.string(),count]));
const snapshot = z.object({
  specification: specificationSchema.optional(),
  kind: z.enum(["plan","project","repair","browser","team"]).default("plan"),
  version: z.literal(1), id: z.string(), goal: z.string(), workspace: z.string(),
  identity: z.string(), created: count, steps: z.array(step).min(1), actions: z.array(action),
  deadline: count, turns: count, tools: count, maxTurns: count, maxTools: count,
  readOnly: z.boolean(), localLocked: z.boolean(), requests: count, tokens: count,
  cooldowns: z.object({providers:deadlines,models:deadlines}),
  active: z.string(), history: z.array(event), providers: z.array(z.string()),
  requestLimit: count, tokenLimit: count,
  permittedModels:z.array(z.object({id:z.string(),provider:z.string()})).optional(),
  policy:z.object({name:z.string(),paid:z.boolean(),models:z.array(z.object({id:z.string(),provider:z.string()}))}).optional(),
  costMicros:count.default(0), missingUsage:count.default(0),
});
export type SavedTask = z.infer<typeof snapshot>;
export type Recovery = { data: SavedTask; revision: number };

function live(pid: number) {
  try { process.kill(pid, 0); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code !== "ESRCH"; }
}

function decode(payload: unknown, id: string) {
  try {
    const saved = snapshot.parse(JSON.parse(String(payload)));
    if (saved.specification) {
      const expected=stepsFor(saved.specification);
      if (saved.kind!=="plan" || expected.length!==saved.steps.length ||
          expected.some((step,i)=>step.id!==saved.steps[i]?.id || step.description!==saved.steps[i]?.description ||
            step.dependencies.join()!==saved.steps[i]?.dependencies.join())) throw new Error("Invalid specification steps");
    }
    if (saved.id === id && new Set(saved.steps.map(s=>s.id)).size === saved.steps.length) return saved;
  } catch { /* Do not include the contents of a corrupt record in the error. */ }
  throw new Error("Invalid or unsupported task checkpoint");
}

function statusOf(row: Record<string,unknown>, data: SavedTask) {
  const status = String(row.status);
  if (status !== "in_progress" && status !== "paused") return status;
  if (live(Number(row.pid))) return status;
  if (data.kind !== "plan") return "needs_review";
  if (data.actions.some(a=>a.status==="running" && a.type==="tool_execute")) return "needs_review";
  if (data.deadline <= Date.now()) return "timed_out";
  return "interrupted";
}

// A single SQLite statement commits the plan, approval states, evidence and counters together.
// A revision check also prevents two processes from claiming the same interrupted task.
export class TaskStore {
  private readonly db: DatabaseSync;
  readonly memory: ProjectMemory;
  readonly spending: DailySpend;
  readonly queue: JobQueue;

  constructor(readonly directory = path.join(homedir(), ".kyro")) {
    mkdirSync(directory, {recursive:true, mode:0o700});
    this.db = new DatabaseSync(path.join(directory, "tasks.sqlite"));
    this.db.exec(`
      PRAGMA busy_timeout=5000;
      PRAGMA synchronous=FULL;
      CREATE TABLE IF NOT EXISTS tasks (
        id TEXT PRIMARY KEY, owner TEXT NOT NULL, pid INTEGER NOT NULL, revision INTEGER NOT NULL,
        status TEXT NOT NULL, updated INTEGER NOT NULL, payload TEXT NOT NULL
      ) STRICT;
      CREATE INDEX IF NOT EXISTS tasks_by_owner ON tasks(owner,updated DESC);
    `);
    this.queue=new JobQueue(this.db);
    this.spending=new DailySpend(this.db);
    initializeCheckpoints(this.db);
    this.memory=new ProjectMemory(this.db);
  }

  close() { this.db.close(); }

  list(owner: string) {
    const rows = this.db.prepare("SELECT * FROM tasks WHERE owner=? ORDER BY updated DESC LIMIT 20").all(owner);
    return rows.map(row => {
      const id = String(row.id);
      try {
        const data = decode(row.payload,id);
        return {id, status:statusOf(row,data), goal:redact(data.goal), updated:Number(row.updated)};
      } catch {
        return {id,status:"unreadable",goal:"Checkpoint unavailable",updated:Number(row.updated)};
      }
    });
  }

  summary(owner: string, id?: string) {
    if (!id) return this.list(owner).map(t=>t.id+" | "+t.status+" | "+t.goal.slice(0,90)).join("\n") || "No saved tasks.";
    const {data,status} = this.inspect(owner,id);
    return redact([
      id+" | "+status, data.goal, data.workspace,
      ...(data.specification ? ["Specification revision "+data.specification.revision+
        (data.specification.parent ? " | previous "+data.specification.parent : ""),
        data.specification.product,data.specification.design,trace(data.specification,data.steps,data.actions)] : []),
      ...(data.policy ? ["Profile "+data.policy.name+" | "+data.policy.models.map(m=>m.provider+"/"+m.id).join(", ")] : []),
      "Reported tokens "+data.tokens+"/"+data.tokenLimit+" | incomplete usage "+data.missingUsage+
        " | estimated cost including reservations "+usd(data.costMicros),
      "Model requests "+data.requests+" | turns "+data.turns+" | tools "+data.tools,
      ...data.steps.map(s=>s.status+" | "+s.description+(data.kind==="repair" || data.kind==="browser" || data.kind==="team" || data.specification ? " | "+(s.error ?? s.result ?? "") : "")),
      ...data.actions.map(a=>[a.status,a.type,a.path,a.userApproved ? "approved" : "",a.evidence].filter(Boolean).join(" | ")),
    ].join("\n"));
  }

  inspect(owner: string, id: string) {
    const row = this.db.prepare("SELECT * FROM tasks WHERE owner=? AND id=?").get(owner,id);
    if (!row) throw new Error("Task unavailable");
    const data = decode(row.payload,id);
    return {data, status:statusOf(row,data), revision:Number(row.revision)};
  }

  changes(owner:string,id:string) {
    const {data,status}=this.inspect(owner,id);
    if (!["completed","failed","cancelled","timed_out"].includes(status)) {
      throw new Error("Wait for the task to finish or resolve its interruption first.");
    }
    return new ChangeReview(this.db,owner,data,this.queue);
  }

  recover(owner: string, id: string): Recovery {
    const item = this.inspect(owner,id);
    if (item.status === "needs_review" && item.data.kind==="team") {
      throw new Error("Interrupted team run. Review the target before starting a fresh team task.");
    }
    if (item.status === "needs_review" && item.data.kind==="browser") {
      throw new Error("Interrupted browser check. Review the workspace and run /browser again.");
    }
    if (item.status === "needs_review" && item.data.kind==="repair") {
      throw new Error("Interrupted repair. Review changes and run a fresh check with /repair.");
    }
    if (item.status === "needs_review" && item.data.kind==="project") {
      throw new Error("Interrupted project setup. Inspect the destination before starting a new project.");
    }
    if (item.status === "needs_review") throw new Error("Shell outcome unknown. Inspect the workspace before starting a new task.");
    if (item.status !== "interrupted") throw new Error("Task cannot resume (" + item.status + ")");
    if (!statSync(item.data.workspace,{throwIfNoEntry:false})?.isDirectory()) throw new Error("Workspace missing");
    if (workspaceIdentity(item.data.workspace) !== item.data.identity) throw new Error("Workspace identity changed");
    return item;
  }

  cancel(owner: string, id: string) {
    const item = this.inspect(owner,id);
    if (!["interrupted","needs_review","timed_out"].includes(item.status)) throw new Error("Task cannot be cancelled here");
    const result = this.db.prepare("UPDATE tasks SET status='cancelled', revision=revision+1, updated=? WHERE id=? AND owner=? AND revision=?")
      .run(Date.now(),id,owner,item.revision);
    if (!result.changes) throw new Error("Task already claimed");
  }

  journal(owner: string, plan: Plan, task: TaskRun, previous?: Recovery, kind: SavedTask["kind"] = "plan") {
    let revision = previous?.revision ?? 0;
    const routing = task.routing;
    const workspace = task.workspace;
    const identity = routing.workspace;
    const prior = previous?.data.actions.filter(a=>["pending","approved","expired","cancelled"].includes(a.status))
      .map(a=>({...a, status:"expired" as const})) ?? [];
    const providers = previous?.data.providers ?? routing.gateway.config.allowedProviders
      .filter(id=>routing.gateway.allowed(id,identity) && (routing.permittedProviders?.includes(id) ?? true));
    const save = () => {
      const status = task.signal.aborted ? "cancelled" : plan.status === "pending" ? "in_progress" : plan.status;
      const records=task.tracker.getActions();
      for (const action of records) if (action.status==="running") capture(this.db,owner,action);
      const actions = records.map(a=>({
        id:a.id, stepId:a.stepId, timestamp:a.timestamp.getTime(), path:a.path,
        type:a.type, status:a.status, userApproved:a.userApproved, evidence:a.evidence,
        toolCallId:a.details.toolCallId, effectHash:actionDigest(a),
        contentHash:a.contentHash ?? (a.details.after !== undefined && ["file_create","file_modify"].includes(a.type)
          ? contentDigest(a.details.after) : undefined),
      }));
      const payload = JSON.stringify(snapshot.parse({
        kind, version:1, id:plan.id, goal:plan.goal, workspace, identity, created:plan.createdAt.getTime(),
        specification:plan.specification, steps:plan.steps, actions:[...prior,...actions], deadline:task.deadline, ...task.counters(),
        ...(kind!=="plan" && {tools:actions.filter(a=>["running","executed","failed"].includes(a.status)).length}),
        readOnly:!!task.options.readOnly, localLocked:routing.localLocked, providers,
        cooldowns:routing.cooldowns(),
        permittedModels:routing.permittedModels,policy:routing.policy,costMicros:routing.costMicros,missingUsage:routing.missingUsage,
        requests:routing.requests, tokens:routing.reportedTokens, active:routing.active, history:routing.history,
        requestLimit:routing.requestLimit, tokenLimit:routing.tokenLimit,
      }), (_key,value)=> typeof value==="string" ? redact(value) : value);
      const now = Date.now();
      if (!revision) {
        this.db.prepare("INSERT INTO tasks (id,owner,pid,revision,status,updated,payload) VALUES (?,?,?,1,?,?,?)")
          .run(plan.id,owner,process.pid,status,now,payload);
      } else {
        const written = this.db.prepare(`UPDATE tasks SET pid=?,revision=revision+1,status=?,updated=?,payload=?
          WHERE id=? AND owner=? AND revision=?`).run(process.pid,status,now,payload,plan.id,owner,revision);
        if (!written.changes) throw new Error("Task already claimed");
      }
      revision++;
    };
    save();
    return save;
  }
}
