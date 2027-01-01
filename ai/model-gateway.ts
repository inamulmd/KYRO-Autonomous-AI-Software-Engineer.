import { adaptiveScore, complexity, estimate, limitMicros, reservation, usd, type Policy, type Spending, type DailySpend } from "./task-routing.js";
import type { PauseRecord } from "./checkpoint.js";
import { setTimeout as sleep } from "node:timers/promises";
import { matchingKeySlots, modelKeyOrder, observeQuota, permitted, quotaReset, registry, supportsLocal, workspaceIdentity, type Quota } from "./providers.js";
import { AttemptTimeout, limited } from "./timeout.js";
import { classify, embeddedProviderCode, InvalidOutput, type OutputIssue, type PlanProblem, RequestFailure, type RequestIssue, ModelFailure, RoutingPaused, SchemaUnavailable, type Reason } from "./model-errors.js";
import { configuredPool, discoverFreeModels, isFree, priced, parsePool, type Model, type Profile, type PoolInput } from "./model-pool.js";

export type Purpose = "chat" | "plan" | "code" | "debug" | "review" | "docs" | "vision" | "inspect";
export interface RouteEvent {
  at: number;
  model: string;
  provider?: string;
  previousProvider?: string;
  keySlot?: number;
  position?: number;
  elapsedMs?: number;
  httpStatus?: number;
  providerCode?: number;
  billingScope?: "shared" | "key";
  localTimeout?: boolean;
  outputIssue?: OutputIssue;
  planIssue?: PlanProblem;
  requestIssue?: RequestIssue;
  retryAt?: number;
  event: "selected" | "switch" | "retry" | "failure" | "paused" | "resumed";
  reason?: string;
  from?: string;
}

export interface RoutingHooks {
  fallbackOnConfiguration?: boolean;
  numberedModels?: boolean;
  retryRecovered?:boolean;
  retryToolCall?:boolean;
  save?: (record: PauseRecord) => void;
  notify?: (event: RouteEvent) => void;
  pause?: (error: RoutingPaused, signal: AbortSignal) => Promise<boolean>;
}

export interface Request {
  purpose: Purpose;
  signal: AbortSignal;
  timeoutMs?: number | undefined;
  deadline?: number;
  minimumContext?: number;
  preferredContext?: number;
  structured?: boolean;
  plainText?: boolean;
  retryToolCall?: boolean;
  repairPlan?: boolean;
  checkBeforeResume?: () => void;
  checkpoint?: (error: RoutingPaused) => PauseRecord;
}

export interface Attempt {
  compactRetry?: boolean;
  promptSchema?: boolean;
  retryToolCall?: boolean;
  keyIndex?: number | undefined;
  purpose: Purpose;
  requiresTools:boolean;
  headers: (headers: Headers, status?:number) => void;
  authorize: () => boolean;
  model: Readonly<Model>;
  signal: AbortSignal;
  usage: (counts: {inputTokens?: number | undefined; outputTokens?: number | undefined}) => void;
}

export class RoutingSession {
  readonly history: RouteEvent[] = [];
  checkpoint?: PauseRecord;
  onPaused?: (paused:boolean) => void;
  beforeAttempt?:(signal:AbortSignal)=>Promise<void>;
  private root?: string;
  private identity?: string;
  localLocked = false;
  bindWorkspace(workspace: string) {
    this.localLocked ||= this.gateway.localOnly || this.gateway.config.localOnly;
    const canonical = workspaceIdentity(workspace);
    if (this.identity && this.identity !== canonical) throw new Error("Routing workspace changed");
    this.root = workspace;
    this.identity = canonical;
  }

  get workspace() {
    this.bindWorkspace(this.root ?? process.cwd());
    return this.identity!;
  }

  onChange?: () => void;
  permittedProviders?: readonly string[];
  permittedModels?:Policy["models"];
  requestLimit: number;
  tokenLimit: number;
  requests = 0;
  active = "";
  readonly preferredKeys = new Map<string,number>();
  // Keep a billing rejection out of subsequent tool turns in the same task.
  private readonly blockedSlots = new Map<string,Set<number>>();
  private readonly rejectedModels = new Set<string>();

  get orderedAuto() {
    return this.hooks.numberedModels && !this.permittedModels && !this.policy && !this.gateway.manual;
  }

  skipRejected(model:Model, keyIndex:number|undefined, failure:ModelFailure) {
    this.rejectedModels.add(model.id);
    if(failure.reason!=="budget")return;
    for(const other of this.gateway.config.models){
      if(other.provider!==model.provider)continue;
      if(failure.scope==="shared"){
        this.rejectedModels.add(other.id);
        continue;
      }
      const slots=matchingKeySlots(model,keyIndex,other);
      if(!slots.length)continue;
      const blocked=this.blockedSlots.get(other.id) ?? new Set<number>();
      for(const slot of slots)blocked.add(slot);
      this.blockedSlots.set(other.id,blocked);
      if(blocked.size >= (modelKeyOrder(other).length || 1))this.rejectedModels.add(other.id);
    }
  }

  available(model:Model) {return !this.rejectedModels.has(model.id);}

  keyOrder(model:Model) {
    const blocked=this.blockedSlots.get(model.id);
    return modelKeyOrder(model,this.preferredKeys.get(model.id)).filter(i=>!blocked?.has(i));
  }
  preferred = "";
  preferredFor?: Purpose;
  reportedTokens = 0;
  lastFailure = "";
  constructor(readonly gateway: ModelGateway, readonly hooks: RoutingHooks = {}) {
    this.requestLimit = gateway.config.maxRequests;
    this.tokenLimit = gateway.config.maxReportedTokens;
  }

  private selection?:{profile:Profile;policy:Policy};
  private billing?:{ledger:DailySpend;epoch:number};
  costMicros=0;
  missingUsage=0;
  get profile() {return this.selection?.profile;}
  get policy() {return this.selection?.policy;}

  async useProfile(name:string,approval?:Spending,previous?:Policy) {
    if (this.selection || this.requests) throw new Error("Select a profile before starting a task");
    const {profiles,models,maxDailyCostUsd}=this.gateway.config;
    if (!Object.hasOwn(profiles,name)) throw new Error("Unknown task profile");
    const profile=structuredClone(profiles[name]!);
    const paid=profile.maxCostUsd>0;
    const targets=profile.models.map(id=>models.find(m=>m.id===id)!);
    const policy={name,paid,models:targets.map(({id,provider})=>({id,provider}))};
    if (previous && (previous.name!==name || previous.paid || paid || policy.models.some(m=>
        !previous.models.some(old=>old.id===m.id && old.provider===m.provider)))) {
      throw new Error("Task profile changed or needs a new paid authorization. Start a new task.");
    }
    if (paid) {
      const epoch=this.gateway.billingEpoch;
      if (!approval || !this.gateway.allowed("openrouter",this.workspace) || this.localLocked ||
          !this.gateway.config.providerOptions.openrouter?.workspaces?.includes(this.workspace)) {
        throw new Error("Paid profiles require an authorized CLI workspace and explicit confirmation");
      }
      const description=[
        "Paid OpenRouter task in "+this.workspace+" using "+name+".",
        ...targets.map(m=>m.id+" | USD per input/output token "+m.inputCost+"/"+m.outputCost+
          " | maximum estimated reservation per request "+usd(reservation(m))),
        "Task estimate limit "+usd(limitMicros(profile.maxCostUsd))+" | UTC daily estimate limit "+usd(limitMicros(maxDailyCostUsd)),
        "Automatic retries may use any listed model. Rates are user supplied. Provider charges may differ.",
      ].join("\n");
      if (await approval.confirm(description)!==true || epoch!==this.gateway.billingEpoch || this.selection || this.requests)
        throw new Error("Paid task declined");
      this.billing={ledger:approval.ledger,epoch};
    }
    this.selection={profile,policy};
    this.requestLimit=Math.min(this.requestLimit,profile.maxRequests ?? Infinity);
    this.tokenLimit=Math.min(this.tokenLimit,profile.maxReportedTokens ?? Infinity);
  }

  permits(m:Model) {
    if (this.permittedProviders && !this.permittedProviders.includes(m.provider)) return false;
    if (this.localLocked && m.provider!=="ollama") return false;
    if (this.permittedModels && !this.permittedModels.some(t=>t.id===m.id && t.provider===m.provider)) return false;
    if (this.policy && !this.policy.models.some(t=>t.id===m.id && t.provider===m.provider)) return false;
    if (!this.billing) return isFree(m);
    return this.billing.epoch===this.gateway.billingEpoch && priced(m) &&
      !!this.gateway.config.providerOptions.openrouter?.workspaces?.includes(this.workspace);
  }

  affordable(m:Model) {
    return !this.billing || this.costMicros+reservation(m)<=limitMicros(this.profile!.maxCostUsd);
  }

  dailyRemaining() {
    if (!this.billing) return Infinity;
    const day=new Date(this.gateway.now()).toISOString().slice(0,10);
    return limitMicros(this.gateway.config.maxDailyCostUsd)-this.billing.ledger.total(day);
  }

  reserve(m:Model) {
    if (!this.billing) return;
    if (!this.affordable(m)) throw new Error("Task model cost budget exhausted");
    const {ledger}=this.billing;
    const amount=reservation(m);
    const day=new Date(this.gateway.now()).toISOString().slice(0,10);
    ledger.reserve(day,amount,limitMicros(this.gateway.config.maxDailyCostUsd));
    this.costMicros+=amount;
    return (input:number,output:number)=>{
      const delta=estimate(m,input,output)-amount;
      ledger.adjust(day,delta);
      this.costMicros+=delta;
    };
  }

  cooldowns() {
    const gateway = this.gateway;
    const now = gateway.now();
    const providers: [string,number][] = [];
    const models: [string,number][] = [];
    for (const [id,quota] of gateway.quotas) {
      const until = Math.max(gateway.providers.get(id) ?? 0,quotaReset(quota,now));
      if (until > now) providers.push([id,until]);
    }
    for (const [id,health] of gateway.health) {
      if (health.cooldownUntil > now) models.push([id,health.cooldownUntil]);
    }
    return {providers,models};
  }

  restoreCooldowns(saved: ReturnType<RoutingSession["cooldowns"]>) {
    for (const [id,until] of saved.providers) {
      if (registry.has(id)) this.gateway.providers.set(id,Math.max(until,this.gateway.providers.get(id) ?? 0));
    }
    for (const [id,until] of saved.models) {
      const health = this.gateway.health.get(id);
      if (health) health.cooldownUntil = Math.max(until,health.cooldownUntil);
    }
  }

  finished(verified: boolean) {
    const h = this.gateway.health.get(this.active);
    if (h) {
      h.tasks++;
      if (verified) h.verified++;
    }
  }

  record(event: Omit<RouteEvent, "at">) {
    const index = this.gateway.config.models.findIndex(m => m.id === event.model);
    const provider = this.gateway.config.models[index]?.provider;
    const item = { ...event, ...(provider && {provider}),
      ...(this.hooks.numberedModels && index>=0 && {position:index+1}), at: this.gateway.now() };
    this.history.push(item);
    this.gateway.recent.push(item);
    if (this.gateway.recent.length > 100) this.gateway.recent.shift();
    try { this.hooks.notify?.(item); } catch { /* UI delivery cannot trigger inference retries */ }
  }

  // Allow time for saved backup keys without extending ordinary single-key
  // requests or changing the per-model timeout, attempt cap or caller signal.
  interactiveDeadline(parent?:AbortSignal, purpose?:Purpose) {
    const gateway=this.gateway;
    const workspace=this.workspace;
    const ready=gateway.config.models.filter(m=>this.available(m) && gateway.eligible(m,workspace,this) && gateway.resetAt(m)<=gateway.now());
    const slots=ready.map(m=>this.keyOrder(m).length || 1);
    const attempts=Math.min(gateway.config.maxAttempts,this.requestLimit-this.requests,
      slots.reduce((total,n)=>total+n,0));
    const slowPlan=purpose==="plan" && this.hooks.numberedModels && ready.some(m=>m.id==="openrouter/free");
    const duration=slowPlan || slots.some(n=>n>1) ?
      Math.min(120_000,Math.max(60_000,attempts*30_000+(slowPlan?30_000:0))) : 60_000;
    const deadline=Date.now()+duration;
    const timeout=AbortSignal.timeout(duration);
    return {deadline,signal:parent ? AbortSignal.any([parent,timeout]) : timeout};
  }

  async request<T>(request: Request, operation: (attempt: Attempt) => Promise<T>): Promise<T> {
    for (;;) {
      try {
        return await this.gateway.route(this, request, operation);
      } catch (error) {
        if (!(error instanceof RoutingPaused)) throw error;
        this.record({event:"paused", model:this.active, reason:error.reason, ...(error.retryAt && {retryAt:error.retryAt})});
        if (request.checkpoint) {
          this.checkpoint = request.checkpoint(error);
          this.hooks.save?.(this.checkpoint);
        }
        this.onPaused?.(true);
        try {
          const delay = (error.retryAt ?? 0) - this.gateway.now();
          if (this.gateway.config.autoResume && delay > 0 && delay <= 900_000) {
            await this.gateway.wait(delay, request.signal);
          } else if (!this.hooks.pause || !(await this.hooks.pause(error, request.signal))) {
            request.signal.throwIfAborted();
            throw error;
          }
          request.signal.throwIfAborted();
          request.checkBeforeResume?.();
          this.record({event:"resumed", model:this.active});
        } finally {
          this.onPaused?.(false);
        }
      }
    }
  }
}

function counters() {
  return {
    successes:0, failures:0, consecutive:0, rateLimits:0, latencyMs:0,
    lastSuccess:0, cooldownUntil:0, inputTokens:0, outputTokens:0, usageReports:0,
    plans:0, validPlans:0, toolTurns:0, validTurns:0, verified:0, tasks:0,
    reason:"" as Reason | "",
  };
}

type Health = ReturnType<typeof counters>;
type Clock = { now?: () => number; random?: () => number; wait?: (ms:number, signal:AbortSignal) => Promise<void> };

export class ModelGateway {
  readonly config;
  readonly wait: NonNullable<Clock["wait"]>;
  readonly now: () => number;
  private readonly random: () => number;
  readonly recent: RouteEvent[] = [];
  readonly health = new Map<string, Health>();
  readonly providers = new Map<string, number>();
  readonly quotas = new Map<string,Quota>();
  readonly disabled = new Set<string>();
  readonly prioritiesByProvider = new Map<string,number>();
  localOnly = false;
  privacyFirst = false;
  private readonly queue: {provider:string; grant:()=>void}[] = [];
  private readonly busy = new Map<string,number>();
  private running = 0;
  billingEpoch=0;
  manual = "";
  readonly initiallyEnabled: Set<string>;
  readonly initialStrategy;
  readonly priorities: Map<string, number>;
  private discovered = false;

  constructor(pool: PoolInput, clock: Clock = {}, private readonly discoverOnFailure = false) {
    this.config = parsePool(pool);
    this.config.localWorkspaces = this.config.localWorkspaces.map(workspaceIdentity);
    for (const [id, options] of Object.entries(this.config.providerOptions)) {
      if (!registry.has(id)) throw new Error("Unknown provider configuration");
      if (options.workspaces) options.workspaces = options.workspaces.map(workspaceIdentity);
    }
    for (const [id,provider] of registry) {
      this.prioritiesByProvider.set(id,this.config.providerOptions[id]?.priority ?? provider.priority);
      this.quotas.set(id,{});
    }
    this.privacyFirst = this.config.privacyFirst;
    this.initialStrategy = this.config.strategy;
    this.priorities = new Map(this.config.models.map(m => [m.id,m.priority]));
    this.initiallyEnabled = new Set(this.config.models.filter(m=>m.enabled).map(m=>m.id));
    this.now = clock.now ?? Date.now;
    this.wait = clock.wait ?? ((ms, signal) => sleep(ms, undefined, { signal }));
    this.random = clock.random ?? Math.random;
    for (const m of this.config.models) this.health.set(m.id, counters());
  }

  async discover(signal?: AbortSignal, workspace = workspaceIdentity(process.cwd())) {
    if (!this.allowed("openrouter",workspace)) return 0;
    let added = 0;
    for (const m of await discoverFreeModels(signal)) {
      if (this.config.models.length >= 100 || this.health.has(m.id)) continue;
      this.priorities.set(m.id,m.priority);
      if (!isFree(m)) continue;
      this.config.models.push(m);
      this.health.set(m.id,counters());
      added++;
    }
    return added;
  }

  private hasRoom(provider:string) {
    const cap = this.config.providerOptions[provider]?.concurrency ?? this.config.concurrency;
    return this.running < this.config.concurrency && (this.busy.get(provider) ?? 0) < cap;
  }

  private async acquire(provider:string, signal: AbortSignal) {
    signal.throwIfAborted();
    if (this.queue.length >= 100) throw new RoutingPaused("queue full");
    await new Promise<void>((resolve,reject) => {
      const entry = { provider, grant: () => {
        signal.removeEventListener("abort", cancel);
        this.running++;
        this.busy.set(provider,(this.busy.get(provider) ?? 0)+1);
        resolve();
      }};
      const cancel = () => {
        const i = this.queue.indexOf(entry);
        if (i >= 0) this.queue.splice(i,1);
        reject(signal.reason);
      };
      if (this.hasRoom(provider)) return entry.grant();
      signal.addEventListener("abort",cancel,{once:true});
      this.queue.push(entry);
    });
  }

  private release(provider:string) {
    this.running--;
    this.busy.set(provider,this.busy.get(provider)! - 1);
    const next = this.queue.findIndex(entry => this.hasRoom(entry.provider));
    if (next >= 0) this.queue.splice(next,1)[0]!.grant();
  }

  allowed(id: string, workspace:string, model?:Model) {
    return !this.disabled.has(id) && permitted(this.config,id,workspace,this.localOnly,model);
  }

  eligible(m: Model, workspace = workspaceIdentity(process.cwd()), session?:RoutingSession) {
    return m.enabled && (session ? session.permits(m) : isFree(m)) && this.allowed(m.provider, workspace, m) &&
      (!this.manual || m.id === this.manual);
  }

  resetAt(m: Model) {
    return Math.max(this.health.get(m.id)!.cooldownUntil, this.providers.get(m.provider) ?? 0,
      quotaReset(this.quotas.get(m.provider) ?? {}, this.now()));
  }

  private score(m: Model, req:Request, session:RoutingSession) {
    const {purpose}=req;
    const profile=session.profile;
    const h = this.health.get(m.id)!;
    const reliability = (h.successes + h.verified + 2) / (h.successes + h.failures + h.tasks + 3);
    const latency = h.latencyMs || 1000;
    const suitability = Number(m.tasks.includes(purpose)) + Number(m.reasoning &&
      ["plan","debug","review"].includes(purpose)) * 0.25;
    switch (profile?.strategy ?? this.config.strategy) {
      case "adaptive": return adaptiveScore(m,req,profile,reliability,latency,
        profile?.maxCostUsd ? reservation(m)/limitMicros(profile.maxCostUsd) : 0);
      case "speed": return latency;
      case "reliable": return -reliability;
      case "quality": return -m.quality;
      case "task": return -suitability;
      case "balanced": return latency / 10_000 - reliability - m.quality - suitability;
      case "cost": return reservation(m);
      default: return m.priority;
    }
  }

  private fail(m: Model, failure: ModelFailure) {
    const h = this.health.get(m.id)!;
    h.failures++;
    h.reason = failure.reason;
    h.consecutive++;
    const shared = ["daily-quota","account-quota","provider-down"].includes(h.reason);
    if (["rate-limit","daily-quota","account-quota"].includes(h.reason)) h.rateLimits++;
    const backoff = Math.min(600_000, m.cooldownMs * 2 ** Math.min(h.consecutive-1,6));
    const delay = Math.max(failure.retryMs, m.cooldownMs,
      Math.ceil(backoff * (1 + this.random() * 0.2)),
      h.reason === "daily-quota" && !failure.retryMs ? 86_400_000 : 0);
    h.cooldownUntil = Math.max(h.cooldownUntil, this.now() + delay);
    if (["rate-limit","account-quota","daily-quota"].includes(h.reason)) {
      const q = this.quotas.get(m.provider)!;
      q.lastRateLimit = this.now();
      q.scope = failure.scope ?? (shared ? "account" : "model");
      if (failure.retryMs) q.retryAt = this.now() + failure.retryMs;
    }
    if (shared) this.providers.set(m.provider, Math.max(this.providers.get(m.provider) ?? 0, h.cooldownUntil));
  }

  async route<T>(session: RoutingSession, req: Request, run: (attempt: Attempt) => Promise<T>): Promise<T> {
    // Start new tasks at #1. After a valid reply, continue from that model
    // across plan approval and tool turns. Recovered earlier models come last.
    const models=this.config.models;
    const start=session.orderedAuto && session.preferred ? models.findIndex(m=>m.id===session.preferred) : 0;
    const sequence=start>0 ? [...models.slice(start),...models.slice(0,start)] : models;
    const tried = new Set<string>();
    const transient = new Set<string>();
    const rejectedProviders = new Set<string>();
    let pending: {model: Model; slots: number[]; retryToolCall?: boolean; promptSchema?:boolean; compactRetry?:boolean} | undefined;
    const retriedPlan=new Set<string>();
    let retriedToolCall=false;
    let attempts=0;
    let reason = session.lastFailure || (session.policy?.paid ? "no eligible authorized model" : "no compatible free model");
    const plainText=req.purpose==="inspect" && req.plainText && !req.structured;
    const requiresTools=!(plainText || req.purpose==="plan" || req.structured);
    const checkBudget=()=>{
      if (session.requests >= Math.min(session.requestLimit, this.config.maxRequests)) throw new Error("Model request budget exhausted");
      if (session.reportedTokens >= Math.min(session.tokenLimit, this.config.maxReportedTokens)) throw new Error("Reported token budget exhausted");
    };
    for (;;) {
      if (session.beforeAttempt) await session.beforeAttempt(req.signal);
      req.signal.throwIfAborted();
      checkBudget();
      const workspace = session.workspace;
      const last = this.config.models.find(m => m.id === session.active)?.provider;
      const compatible = sequence.filter(m => session.available(m) && this.eligible(m,workspace,session) &&
        supportsLocal(m, req.purpose) &&
        (this.config.autoProviderSwitch || !last || last === m.provider) &&
        (this.config.autoModelSwitch || last !== m.provider || session.active === m.id) &&
        (plainText || (requiresTools ? m.tools : m.structured)) &&
        (req.purpose !== "vision" || m.vision) &&
        m.context - m.maxOutput >= (req.minimumContext ?? 0));
      const now = this.now();
      const affordable=compatible.filter(m=>session.affordable(m));
      const remaining=session.dailyRemaining();
      const candidates=affordable.filter(m=>reservation(m)<=remaining);
      if (compatible.length && !candidates.length) {
        const scope=affordable.length ? "Daily" : "Task";
        throw new Error(scope+" model cost budget exhausted"+(tried.size ? " after "+reason : ""));
      }
      const ready = candidates.filter(m => !rejectedProviders.has(m.provider) && (!tried.has(m.id) || m===pending?.model) && this.resetAt(m) <= now);
      // During a long failover a previous route may have finished cooling down.
      // Allow one more inference only, after all distinct options have been tried.
      if(!ready.length && !session.orderedAuto && session.hooks.retryRecovered && req.checkBeforeResume &&
         !session.permittedModels && !session.policy && tried.size>=2 && attempts===tried.size &&
         attempts<this.config.maxAttempts && transient.has(session.active)){
        const recovered=candidates.filter(m=>!rejectedProviders.has(m.provider) && m.id!==session.active && transient.has(m.id) && this.resetAt(m)<=now);
        if(recovered.length){
          req.checkBeforeResume();
          ready.push(...recovered);
        }
      }
      const strategy=session.profile?.strategy ?? this.config.strategy;
      const preferred = strategy!=="adaptive" && strategy!=="cost" && session.preferredFor === req.purpose ? session.preferred : "";
      // A model fault stays within this provider first. Shared limits remove the whole group.
      const rank = (m: Model) => this.privacyFirst && m.provider === "ollama" ? -2 :
        (tried.size > 0 || session.preferred) && m.provider === last ? -1 : this.prioritiesByProvider.get(m.provider)!;
      // VS Code stores one ordered list across providers. Filtering preserves
      // its positions, including when two models from one company are separated.
      if(!session.orderedAuto)ready.sort((a,b) => rank(a) - rank(b) || Number(b.id === preferred) - Number(a.id === preferred) ||
        this.score(a, req,session) - this.score(b, req,session) || a.priority - b.priority);
      const model = ready.find(m=>m===pending?.model) ?? ready[0];
      if (!model || attempts >= this.config.maxAttempts) {
        const next = Math.min(...candidates.filter(m=>!rejectedProviders.has(m.provider)).map(m => this.resetAt(m)));
        if (next > now && Number.isFinite(next) && !tried.size) reason = "cooldown";
        throw new RoutingPaused(reason, Number.isFinite(next) && next > now ? next : undefined);
      }

      await this.acquire(model.provider,req.signal);
      try {
        req.signal.throwIfAborted();
        checkBudget();
        if (!this.eligible(model,session.workspace,session) || this.resetAt(model)>this.now() ||
            !session.affordable(model)) continue;
        const retry = pending?.model===model ? pending : undefined;
        if(retry)req.checkBeforeResume?.();
        const order=session.keyOrder(model);
        const slots=retry?.slots ?? order;
        const [keyIndex,...remainingKeys]=slots;
        const slot=keyIndex!==undefined && (session.hooks.numberedModels || order.length>1) ? {keySlot:keyIndex+1} : {};
        pending=undefined;
        const settle=session.reserve(model);
        tried.add(model.id);
        attempts++;
        if(retry?.compactRetry && req.purpose==="plan"){
          session.record({event:"retry",model:model.id,...slot,reason:"compact-plan"});
        }else if(retry?.promptSchema){
          session.record({event:"retry",model:model.id,...slot,reason:"local-schema-validation"});
        }else if (retry?.retryToolCall) {
          session.record({event:"retry",model:model.id,...slot,reason:"invalid-output"});
        } else if (retry) {
          session.record({event:"switch",from:model.id,model:model.id,previousProvider:model.provider,...slot,reason:session.lastFailure});
        } else if (model.id !== session.active) {
          session.record(session.active ?
            {event:"switch", ...slot, from:session.active, ...(last && {previousProvider:last}), model:model.id, reason:session.lastFailure || "capability or policy"} :
            {event:"selected",...slot,model:model.id,reason:strategy+" | "+complexity(req,session.profile)+" | "+(plainText?"text":requiresTools?"tools":"structured")});
          session.active = model.id;
        }
        const started=this.now();
        const h = this.health.get(model.id)!;
        const planning = req.purpose === "plan";
        const slowPlan=session.hooks.numberedModels && planning && model.provider==="openrouter" &&
          model.id==="openrouter/free" && model.timeoutMs===30_000;
        const hasNext=session.orderedAuto && attempts<this.config.maxAttempts &&
          session.requests+1<Math.min(session.requestLimit,this.config.maxRequests) &&
          ready.some(m=>m!==model && (m.provider===model.provider?this.config.autoModelSwitch:this.config.autoProviderSwitch));
        if (planning) h.plans++;
        else h.toolTurns++;
        session.requests++;
        session.onChange?.();
        let closed=false, reported=false;
        let httpStatus:number|undefined;
        const usage: Attempt["usage"] = counts => {
          if (closed || reported || req.signal.aborted) return;
          const valid=(v:number|undefined):v is number=>v!==undefined && Number.isSafeInteger(v) && v>=0;
          if ((!valid(counts.inputTokens) && counts.inputTokens!=null) ||
              (!valid(counts.outputTokens) && counts.outputTokens!=null) ||
              (counts.inputTokens==null && counts.outputTokens==null)) return;
          reported=true;
          if (valid(counts.inputTokens) && counts.inputTokens>0 && valid(counts.outputTokens)) settle?.(counts.inputTokens,counts.outputTokens);
          else session.missingUsage++;
          session.reportedTokens += (counts.inputTokens ?? 0) + (counts.outputTokens ?? 0);
          session.onChange?.();
          h.usageReports++;
          h.inputTokens += counts.inputTokens ?? 0;
          h.outputTokens += counts.outputTokens ?? 0;
        };
        try {
          // Reserve time for a fallback and for reporting the final attempt
          // before the outer cancellation signal fires.
          let cap=req.timeoutMs ?? Infinity;
          if(req.deadline!==undefined && (slowPlan || retry || remainingKeys.length || ready.length>1)){
            const slots=Math.min(1+remainingKeys.length+Number(ready.length>1),this.config.maxAttempts-attempts+1);
            cap=Math.min(cap,Math.max(1,Math.floor((req.deadline-Date.now()-100)/slots)));
          }
          // No speculative requests. Limit silence on an unproven route only
          // when another model is ready. A response restores the normal budget.
          const timeout=Math.min(model.timeoutMs,cap);
          const firstResponse=hasNext && session.preferred!==model.id ? Math.min(timeout,12_000) : timeout;
          const result = await limited(req.signal, firstResponse,
            "Provider", (signal,extendTo) => run({ model, keyIndex, signal, requiresTools, compactRetry:!!retry?.compactRetry,
              retryToolCall:!!retry?.retryToolCall, promptSchema:!!retry?.promptSchema, usage:counts=>{if (!signal.aborted) usage(counts);}, purpose:req.purpose,
              authorize: () => !closed && !signal.aborted && this.eligible(model,session.workspace,session),
              headers: (headers,status) => {
                if (closed || signal.aborted) return;
                httpStatus=status;
                if(status===200)extendTo(slowPlan?Math.min(60_000,cap):timeout);
                observeQuota(this.quotas.get(model.provider)!,headers,this.now());
              } }));
          req.signal.throwIfAborted();
          if (keyIndex!==undefined) session.preferredKeys.set(model.id,keyIndex);
          session.preferredFor = req.purpose;
          session.preferred = model.id;
          session.lastFailure = "";
          h.successes++;
          if (planning) h.validPlans++;
          else h.validTurns++;
          h.lastSuccess = this.now();
          h.consecutive = 0;
          h.reason = "";
          return result;
        } catch (error) {
          req.signal.throwIfAborted();
          const failure = classify(error,this.now(),model.provider);
          const providerCode=embeddedProviderCode(error,model.provider);
          const elapsedMs=Math.max(0,Math.round(this.now()-started));
          session.preferred = "";
          session.lastFailure = reason = failure.reason;
          session.record({event:"failure", ...slot, model:model.id, reason,
            ...(failure instanceof InvalidOutput && {outputIssue:failure.issue}),
            ...(failure instanceof InvalidOutput && failure.planIssue && {planIssue:failure.planIssue}),
            ...(failure instanceof RequestFailure && {requestIssue:failure.issue}),
            elapsedMs,
            ...(httpStatus!==undefined && httpStatus>=200 && httpStatus<=599 && {httpStatus}),
            ...(providerCode && {providerCode}),
            ...(reason==="budget" && session.orderedAuto && (httpStatus===402 || providerCode===402) &&
              {billingScope:failure.scope==="shared"?"shared":"key"}),
            ...(error instanceof AttemptTimeout && {localTimeout:true})});
          // A fresh plan can repair a wire-format failure, never a refusal.
          // Reserve room for untried routes. No tool calls or edits are replayed.
          const truncated=failure instanceof InvalidOutput && (failure.issue==="output-limit" || failure.issue==="incomplete");
          const malformed=truncated || failure instanceof InvalidOutput &&
            ["invalid-json","response-format","schema-mismatch","plan-constraints"].includes(failure.issue);
          const rejected=failure instanceof RequestFailure &&
            (failure.issue==="generation-failed" || failure.issue==="schema-rejected");
          const correctable=req.repairPlan && (malformed || rejected || failure instanceof SchemaUnavailable);
          const routerFallback=failure instanceof SchemaUnavailable && model.id==="openrouter/free" && !hasNext;
          // A slow invalid plan already used a full start window. Combine the
          // correction with the backup attempt instead of splitting the remaining
          // time between another try on this key and the next eligible route.
          const slowInvalid=slowPlan && malformed && elapsedMs>=model.timeoutMs;
          const nextModel=slowInvalid && !remainingKeys.length && hasNext;
          if(!nextModel && !retriedPlan.has(model.id) && (correctable || routerFallback) && planning && req.structured &&
             isFree(model) && !session.policy?.paid && !failure.retryMs && attempts+ready.length<=this.config.maxAttempts &&
             session.requests+ready.length<=Math.min(session.requestLimit,this.config.maxRequests) &&
             this.resetAt(model)<=this.now()){
            h.failures++;
            h.reason=failure.reason;
            retriedPlan.add(model.id);
            // After a cut-off, preserve schema enforcement and shorten the requested plan.
            pending={model,slots:slowInvalid && remainingKeys.length ? remainingKeys : slots,
              promptSchema:!truncated,compactRetry:truncated};
            session.onChange?.();
            continue;
          }
          if (["authentication","configuration","denied","budget"].includes(reason)) {
            h.failures++;
            h.reason = failure.reason;
            // Only an actual provider 402 can advance Auto. Never retry a local
            // spending limit, the rejected model or a billing-blocked key.
            const billing=reason==="budget" && (httpStatus===402 || providerCode===402);
            if(session.orderedAuto && (reason==="configuration" || billing)){
              session.skipRejected(model,keyIndex,failure);
              const next=candidates.some(m=>session.available(m) && !tried.has(m.id) &&
                (m.provider===model.provider?this.config.autoModelSwitch:this.config.autoProviderSwitch) &&
                this.resetAt(m)<=this.now());
              if(next && attempts<this.config.maxAttempts){
                session.onChange?.();
                continue;
              }
              throw new ModelFailure(failure.reason);
            }
            // A rejected request shape is unlikely to improve with another key.
            // Only Auto may take it to a different, already authorized free provider.
            if(reason==="configuration" && session.hooks.fallbackOnConfiguration && !session.permittedModels &&
               !session.policy && this.config.autoProviderSwitch && attempts<this.config.maxAttempts &&
               candidates.some(m=>m.provider!==model.provider && !rejectedProviders.has(m.provider) &&
                 !tried.has(m.id) && this.resetAt(m)<=this.now())){
              rejectedProviders.add(model.provider);
              session.onChange?.();
              continue;
            }
            throw new ModelFailure(failure.reason);
          }
          // Retry inference through the normal admission and budget checks. Delay
          // model-wide cooldown until the last distinct key has been attempted.
          const retryable = ["timeout","network","overload"].includes(reason) ||
            (reason==="rate-limit" && failure.scope==="key");
          // One fresh, non-streamed decision for a reviewed file step. Reuse
          // the same key and model, without resubmitting any rejected content.
          const repair=!hasNext && req.retryToolCall && requiresTools && !retriedToolCall &&
            (ready.length===1 || attempts+1<this.config.maxAttempts) &&
            failure instanceof InvalidOutput && failure.issue!=="blocked" && failure.issue!=="repeated-tool" &&
            !session.policy && (httpStatus===undefined || httpStatus<400 ||
              (httpStatus===400 && model.provider==="groq" && failure.issue==="invalid-tool"));
          // Another key cannot reconnect an unreachable server. Preserve key
          // fallback for provider responses and when this is the only model.
          const unreachable=hasNext && httpStatus===undefined && (reason==="timeout" || reason==="network");
          if ((repair || retryable && !unreachable && remainingKeys.length) && !failure.retryMs &&
              attempts<this.config.maxAttempts && this.resetAt(model)<=this.now()) {
            h.failures++;
            h.reason=failure.reason;
            if(reason==="rate-limit")h.rateLimits++;
            if(repair){
              retriedToolCall=true;
              pending={model,slots,retryToolCall:true,compactRetry:truncated};
            }else pending={model,slots:remainingKeys,promptSchema:!!retry?.promptSchema,compactRetry:!!retry?.compactRetry};
            session.onChange?.();
            continue;
          }
          if(["timeout","network","overload","provider-down"].includes(reason))transient.add(model.id);
          // A malformed plan is specific to the goal. The tried set still
          // prevents loops in this request. Keep the route available for
          // unrelated questions and new plans, honoring any real quota reset.
          if(planning && malformed && !failure.retryMs){
            h.failures++;
            h.reason=failure.reason;
          }else this.fail(model,failure);
          if (["network","overload","timeout"].includes(reason) &&
              [...tried].filter(id=>this.config.models.find(m=>m.id===id)?.provider===model.provider).length >= 2 &&
              candidates.some(m=>m.provider !== model.provider)) {
            this.providers.set(model.provider,Math.max(this.providers.get(model.provider) ?? 0,h.cooldownUntil));
          }
          session.onChange?.();
          if (!session.policy && !session.permittedModels && this.discoverOnFailure && !this.discovered && !this.manual && model.provider === "openrouter" &&
              this.config.models.length === 1 && (this.providers.get(model.provider) ?? 0) <= this.now() &&
              ["rate-limit","overload","timeout","unsupported","unavailable","context"].includes(reason)) {
            this.discovered = true;
            try { await this.discover(req.signal,session.workspace); } catch { /* pause if metadata is unavailable */ }
          }
        } finally {
          closed=true;
          if (!reported) session.missingUsage++;
          const elapsed = this.now() - started;
          h.latencyMs += (elapsed - h.latencyMs) / Math.max(1, h.successes + h.failures);
        }
      } finally {
        this.release(model.provider);
      }
    }
  }
}

let shared: ModelGateway | undefined;
export function modelGateway() {
  if (!shared) {
    const pool = configuredPool();
    // Only registered adapters can receive real workspace context.
    if (pool.models.some(m => m.provider && !registry.has(m.provider))) {
      throw new Error("No adapter registered for configured provider");
    }
    shared = new ModelGateway(pool, {}, !process.env.KYRO_MODEL_POOL);
  }
  return shared;
}
