import type { PauseRecord } from "./checkpoint.js";
import { setTimeout as sleep } from "node:timers/promises";
import { observeQuota, permitted, quotaReset, registry, supportsLocal, workspaceIdentity, type Quota } from "./providers.js";
import { limited } from "./timeout.js";
import { classify, ModelFailure, RoutingPaused, type Reason } from "./model-errors.js";
import { configuredPool, discoverFreeModels, isFree, parsePool, type Model, type PoolInput } from "./model-pool.js";

export type Purpose = "chat" | "plan" | "code" | "debug" | "review" | "docs" | "vision" | "inspect";
export interface RouteEvent {
  at: number;
  model: string;
  provider?: string;
  previousProvider?: string;
  retryAt?: number;
  event: "selected" | "switch" | "failure" | "paused" | "resumed";
  reason?: string;
  from?: string;
}

export interface RoutingHooks {
  save?: (record: PauseRecord) => void;
  notify?: (event: RouteEvent) => void;
  pause?: (error: RoutingPaused, signal: AbortSignal) => Promise<boolean>;
}

export interface Request {
  purpose: Purpose;
  signal: AbortSignal;
  timeoutMs?: number | undefined;
  minimumContext?: number;
  structured?: boolean;
  checkBeforeResume?: () => void;
  checkpoint?: (error: RoutingPaused) => PauseRecord;
}

export interface Attempt {
  purpose: Purpose;
  headers: (headers: Headers) => void;
  authorize: () => boolean;
  model: Readonly<Model>;
  signal: AbortSignal;
  usage: (counts: {inputTokens?: number | undefined; outputTokens?: number | undefined}) => void;
}

export class RoutingSession {
  readonly history: RouteEvent[] = [];
  checkpoint?: PauseRecord;
  onPaused?: (paused:boolean) => void;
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
  requestLimit: number;
  tokenLimit: number;
  requests = 0;
  active = "";
  preferred = "";
  preferredFor?: Purpose;
  reportedTokens = 0;
  lastFailure = "";
  constructor(readonly gateway: ModelGateway, readonly hooks: RoutingHooks = {}) {
    this.requestLimit = gateway.config.maxRequests;
    this.tokenLimit = gateway.config.maxReportedTokens;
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
    const provider = this.gateway.config.models.find(m => m.id === event.model)?.provider;
    const item = { ...event, ...(provider && {provider}), at: this.gateway.now() };
    this.history.push(item);
    this.gateway.recent.push(item);
    if (this.gateway.recent.length > 100) this.gateway.recent.shift();
    try { this.hooks.notify?.(item); } catch { /* UI delivery cannot trigger inference retries */ }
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

  allowed(id: string, workspace:string) {
    return !this.disabled.has(id) && permitted(this.config,id,workspace,this.localOnly);
  }

  eligible(m: Model, workspace = workspaceIdentity(process.cwd())) {
    return m.enabled && isFree(m) && this.allowed(m.provider, workspace) &&
      (!this.manual || m.id === this.manual);
  }

  resetAt(m: Model) {
    return Math.max(this.health.get(m.id)!.cooldownUntil, this.providers.get(m.provider) ?? 0,
      quotaReset(this.quotas.get(m.provider) ?? {}, this.now()));
  }

  private score(m: Model, purpose: Purpose) {
    const h = this.health.get(m.id)!;
    const reliability = (h.successes + h.verified + 2) / (h.successes + h.failures + h.tasks + 3);
    const latency = h.latencyMs || 1000;
    const suitability = Number(m.tasks.includes(purpose)) + Number(m.reasoning &&
      ["plan","debug","review"].includes(purpose)) * 0.25;
    switch (this.config.strategy) {
      case "speed": return latency;
      case "reliable": return -reliability;
      case "quality": return -m.quality;
      case "task": return -suitability;
      case "balanced": return latency / 10_000 - reliability - m.quality - suitability;
      case "cost": return m.inputCost! + m.outputCost!;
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
    const tried = new Set<string>();
    let reason = session.lastFailure || "no compatible free model";
    for (;;) {
      req.signal.throwIfAborted();
      if (session.requests >= Math.min(session.requestLimit, this.config.maxRequests)) throw new Error("Model request budget exhausted");
      if (session.reportedTokens >= Math.min(session.tokenLimit, this.config.maxReportedTokens)) throw new Error("Reported token budget exhausted");
      const workspace = session.workspace;
      const last = this.config.models.find(m => m.id === session.active)?.provider;
      const candidates = this.config.models.filter(m => this.eligible(m,workspace) &&
        (!session.permittedProviders || session.permittedProviders.includes(m.provider)) &&
        (!session.localLocked || m.provider === "ollama") && supportsLocal(m, req.purpose) &&
        (this.config.autoProviderSwitch || !last || last === m.provider) &&
        (this.config.autoModelSwitch || last !== m.provider || session.active === m.id) &&
        ((req.purpose === "plan" || req.structured) ? m.structured : m.tools) &&
        (req.purpose !== "vision" || m.vision) &&
        m.context - m.maxOutput >= (req.minimumContext ?? 0));
      const now = this.now();
      const ready = candidates.filter(m => !tried.has(m.id) && this.resetAt(m) <= now);
      const preferred = session.preferredFor === req.purpose ? session.preferred : "";
      // A model fault stays within this provider first. Shared limits remove the whole group.
      const rank = (m: Model) => this.privacyFirst && m.provider === "ollama" ? -2 :
        (tried.size > 0 || session.preferred) && m.provider === last ? -1 : this.prioritiesByProvider.get(m.provider)!;
      ready.sort((a,b) => rank(a) - rank(b) || Number(b.id === preferred) - Number(a.id === preferred) ||
        this.score(a, req.purpose) - this.score(b, req.purpose) || a.priority - b.priority);
      const model = ready[0];
      if (!model || tried.size >= this.config.maxAttempts) {
        const next = Math.min(...candidates.map(m => this.resetAt(m)));
        if (next > now && Number.isFinite(next) && !tried.size) reason = "cooldown";
        throw new RoutingPaused(reason, Number.isFinite(next) && next > now ? next : undefined);
      }

      await this.acquire(model.provider,req.signal);
      try {
        req.signal.throwIfAborted();
        if (!this.eligible(model,session.workspace) || (session.localLocked && model.provider !== "ollama") || this.resetAt(model) > this.now()) continue;
        tried.add(model.id);
        if (model.id !== session.active) {
          session.record(session.active ?
            {event:"switch", from:session.active, ...(last && {previousProvider:last}), model:model.id, reason:session.lastFailure || "capability or policy"} :
            {event:"selected",model:model.id});
          session.active = model.id;
        }
        const h = this.health.get(model.id)!;
        const planning = req.purpose === "plan";
        if (planning) h.plans++;
        else h.toolTurns++;
        session.requests++;
        session.onChange?.();
        const usage: Attempt["usage"] = counts => {
          if (counts.inputTokens == null && counts.outputTokens == null) return;
          session.reportedTokens += (counts.inputTokens ?? 0) + (counts.outputTokens ?? 0);
          session.onChange?.();
          h.usageReports++;
          h.inputTokens += counts.inputTokens ?? 0;
          h.outputTokens += counts.outputTokens ?? 0;
        };
        try {
          const result = await limited(req.signal, Math.min(model.timeoutMs, req.timeoutMs ?? Infinity),
            "Provider", signal => run({ model, signal, usage, purpose:req.purpose,
              authorize: () => this.eligible(model,session.workspace) && (!session.localLocked || model.provider === "ollama"),
              headers: headers => observeQuota(this.quotas.get(model.provider)!,headers,this.now()) }));
          req.signal.throwIfAborted();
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
          session.preferred = "";
          session.lastFailure = reason = failure.reason;
          session.record({event:"failure", model:model.id, reason});
          if (["authentication","configuration","denied","budget"].includes(reason)) {
            h.failures++;
            h.reason = failure.reason;
            throw new ModelFailure(failure.reason);
          }
          this.fail(model,failure);
          if (["network","overload","timeout"].includes(reason) &&
              [...tried].filter(id=>this.config.models.find(m=>m.id===id)?.provider===model.provider).length >= 2 &&
              candidates.some(m=>m.provider !== model.provider)) {
            this.providers.set(model.provider,Math.max(this.providers.get(model.provider) ?? 0,h.cooldownUntil));
          }
          session.onChange?.();
          if (this.discoverOnFailure && !this.discovered && !this.manual && model.provider === "openrouter" &&
              this.config.models.length === 1 && (this.providers.get(model.provider) ?? 0) <= this.now() &&
              ["rate-limit","overload","timeout","unsupported","unavailable","context"].includes(reason)) {
            this.discovered = true;
            try { await this.discover(req.signal,session.workspace); } catch { /* pause if metadata is unavailable */ }
          }
        } finally {
          const elapsed = this.now() - now;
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
