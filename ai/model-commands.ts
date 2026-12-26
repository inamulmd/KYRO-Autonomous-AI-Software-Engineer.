import { credential, registry, quotaReset } from "./providers.js";
import { modelGateway, type RouteEvent } from "./model-gateway.js";
import { isFree, strategies } from "./model-pool.js";

export function formatEvent(e: RouteEvent) {
  if (e.event === "paused") return "[PAUSED] " + e.reason +
    (e.retryAt ? " | Next eligibility check " + new Date(e.retryAt).toISOString() : " | Reset unknown");
  if (e.event === "failure") return "[WARNING] " + e.model + " " + e.reason;
  if (e.event === "switch") return "[SWITCH] " + e.from + " -> " + e.model + " (" + e.reason + ")";
  return "[" + e.event.toUpperCase() + "] " + e.model + (e.reason ? " | "+e.reason : "");
}

export function isRoutingCommand(input: string) {
  return /^\/(?:models?|providers?|budget)(?:@[\w]+)?(?:\s|$)/i.test(input);
}

function providerCommand(args: string[], gateway: ReturnType<typeof modelGateway>) {
  const [command = "status", id = "", priority] = args;
  const provider = registry.get(id);
  const pool = gateway.config;
  if (command === "history") return gateway.recent.slice(-12).map(formatEvent).join("\n") || "No provider events.";
  if (command === "auto") {
    gateway.manual = "";
    gateway.localOnly = false;
    gateway.privacyFirst = pool.privacyFirst;
  } else if (["enable","disable","priority"].includes(command)) {
    if (!provider || !pool.allowedProviders.includes(id) || pool.providerOptions[id]?.enabled === false)
      return "Provider is outside the configured allowlist.";
    if (command === "priority") {
      if (!priority || !/^\d{1,4}$/.test(priority)) return "Use /provider priority ID NUMBER";
      gateway.prioritiesByProvider.set(id,Number(priority));
    } else if (command === "disable") gateway.disabled.add(id);
    else gateway.disabled.delete(id);
  } else if (!["status","usage","health"].includes(command)) {
    return "/providers | /provider status, health, usage, history, auto, enable ID, disable ID, priority ID NUMBER";
  }

  const now = gateway.now();
  const last = gateway.recent.at(-1);
  const mode = pool.localOnly || gateway.localOnly ? "LOCAL_ONLY" :
    gateway.privacyFirst ? "PRIVACY_FIRST" : gateway.manual ? "MANUAL" : "AUTO";
  const lines = [`Default FREE_ONLY / ${mode} / USD 0. Last route ${last?.provider ?? "-"}/${last?.model ?? "-"}`];
  for (const [key,p] of registry) {
    const models = pool.models.filter(m => m.provider === key);
    const health = models.map(m => gateway.health.get(m.id)!);
    const q = gateway.quotas.get(key)!;
    const reset = Math.max(gateway.providers.get(key) ?? 0,quotaReset(q,now));
    const cooldown = Math.max(reset, models.length ? Math.min(...models.map(m=>gateway.resetAt(m))) : 0);
    const options = pool.providerOptions[key];
    const needsAuthorization = !p.local && key !== "openrouter" && (!options?.unbilled || !options.workspaces?.length);
    const unavailable = health.some(h=>h.reason==="authentication" || h.reason==="configuration");
    const disabled = !pool.allowedProviders.includes(key) || gateway.disabled.has(key) ||
      options?.enabled === false || (!p.local && (pool.localOnly || gateway.localOnly));
    const misconfigured = !models.some(m => m.enabled && isFree(m)) || needsAuthorization ||
      (!p.local && !credential(p)) || unavailable;
    const quotaLimited = quotaReset(q,now) > now || health.some(h =>
      h.cooldownUntil > now && ["daily-quota","account-quota"].includes(h.reason));
    let state = health.some(h => h.successes) ? "HEALTHY" : "UNCHECKED";
    if (disabled) state = "DISABLED";
    else if (misconfigured) state = "MISCONFIGURED";
    else if (reset > now) state = quotaLimited ? "QUOTA_EXHAUSTED" : "UNAVAILABLE";
    else if (cooldown > now) state = health.some(h=>h.reason==="rate-limit") ? "RATE_LIMITED" : "COOLDOWN";
    else if (health.some(h=>h.consecutive>0)) state = "DEGRADED";
    const switches = gateway.recent.filter(e=>e.event==="switch" && e.provider===key && e.previousProvider!==key).length;
    const remaining = (value?:number, at?:number) => value === undefined || (at && at <= now) ? "unknown" : value;
    const tokens = health.reduce((sum,h)=>sum+h.inputTokens+h.outputTokens,0);
    const requests = health.reduce((sum,h)=>sum+h.successes+h.failures,0);
    const restrictions = options?.workspaces ? " | authorized workspaces " + options.workspaces.length : "";
    lines.push(`${key} (#${gateway.prioritiesByProvider.get(key)}) ${state} | ${models.map(m=>m.id).join(", ") || "-"}${restrictions}`,
      `Local attempts ${requests} | last reported requests/tokens left ${remaining(q.requestsLeft,q.requestsReset)}/${remaining(q.tokensLeft,q.tokensReset)} | reported usage ${health.some(h=>h.usageReports) ? tokens : "unknown"} tokens`,
      `Cooldown ${Math.max(0,Math.ceil((cooldown-now)/1000))}s | scope ${q.scope ?? "-"} | recent switches ${switches}`);
  }
  return lines.join("\n");
}

export async function modelCommand(input: string, gateway = modelGateway()) {
  const [name, ...parts] = input.trim().split(/\s+/);
  if (name?.startsWith("/provider")) return providerCommand(parts,gateway);
  const [command = name?.startsWith("/budget") ? "budget" : "status", ...args] = parts;
  const pool = gateway.config;
  const models = pool.models;
  const target = models.find(m => m.id === args[0]);
  switch (command) {
    case "profiles":
      return Object.entries(pool.profiles).map(([name,p])=>name+" | "+p.strategy+" | "+p.complexity+
        " | "+p.models.join(", ")+" | "+(p.maxCostUsd ? "CLI confirmation required, task USD "+p.maxCostUsd : "FREE_ONLY"))
        .join("\n") || "No task profiles configured.";
    case "budget":
      return "Default FREE_ONLY, USD 0. "+(pool.maxDailyCostUsd ?
        "Confirmed CLI profiles only. UTC daily estimate limit USD "+pool.maxDailyCostUsd : "Paid and unknown prices are disabled.");
    case "history":
      return gateway.recent.slice(-12).map(formatEvent).join("\n") || "No routing events.";
    case "discover":
      try {
        return "Added " + await gateway.discover() + " free OpenRouter models for this process.";
      } catch {
        return "Catalog unavailable. Model pool unchanged.";
      }
    case "local":
    case "privacy":
      if (command==="local") gateway.billingEpoch++;
      gateway.localOnly = command === "local";
      gateway.privacyFirst = true;
      gateway.manual = "";
      break;
    case "reset":
    case "free":
    case "auto":
      if (command==="free" || command==="reset") gateway.billingEpoch++;
      gateway.manual = "";
      gateway.localOnly = false;
      gateway.privacyFirst = pool.privacyFirst;
      if (command === "reset") {
        pool.strategy = gateway.initialStrategy;
        for (const m of models) {
          m.enabled = gateway.initiallyEnabled.has(m.id);
          m.priority = gateway.priorities.get(m.id)!;
        }
      }
      break;
    case "use":
      if (!target || !target.enabled || !isFree(target) || !pool.allowedProviders.includes(target.provider))
        return "Select an enabled, authorized free model.";
      gateway.manual = target.id;
      break;
    case "enable":
    case "disable":
      if (!target || !isFree(target)) return "Unknown or ineligible model.";
      target.enabled = command === "enable";
      break;
    case "strategy": {
      const strategy = strategies.find(v => v === args[0]);
      if (!strategy) return "Strategies: " + strategies.join(", ");
      pool.strategy = strategy;
      break;
    }
    case "fallback":
      if (args.length) {
        if (new Set(args).size !== args.length || args.some(id => !models.some(m => m.id === id && isFree(m))))
          return "List distinct free model IDs from /models.";
        const order = [...args, ...models.map(m=>m.id).filter(id=>!args.includes(id))];
        for (const m of models) m.priority = order.indexOf(m.id);
        pool.strategy = "priority";
        gateway.manual = "";
      }
      break;
    case "health":
    case "usage":
    case "status": break;
    default:
      return "/providers | /budget | /models | /model auto, free, local, privacy, use ID, discover, enable ID, disable ID, fallback ID ..., strategy NAME, reset, health, usage, history, profiles, budget";
  }
  const lines = [...models].sort((a,b)=>a.priority-b.priority).map(m => {
    const h = gateway.health.get(m.id)!;
    const left = Math.ceil((gateway.resetAt(m)-gateway.now())/1000);
    const state = !gateway.eligible(m) ? "disabled or excluded" : left > 0 ? "cooldown " + left + "s" : "eligible";
    if (command === "usage") return m.id + " reported input/output tokens " +
      (h.usageReports ? h.inputTokens + "/" + h.outputTokens : "unknown") + (isFree(m) ? ", USD 0" : ", see task cost records");
    if (command === "health") return m.id + " " + state + ", ok/fail " + h.successes + "/" + h.failures +
      ", limits " + h.rateLimits + ", avg " + Math.round(h.latencyMs) + "ms, valid plans " +
      h.validPlans + "/" + h.plans + ", valid turns " + h.validTurns + "/" + h.toolTurns +
      ", verified " + h.verified + "/" + h.tasks + ", last success " +
      (h.lastSuccess ? new Date(h.lastSuccess).toISOString() : "none");
    return m.id + " " + state + (m.tools ? " tools" : "") + (m.structured ? " plans" : "");
  });
  const active = gateway.recent.at(-1)?.model || "none";
  return (gateway.localOnly || pool.localOnly ? "LOCAL_ONLY | " : gateway.privacyFirst ? "PRIVACY_FIRST | " : "") + "FREE_ONLY | " + (gateway.manual || pool.strategy) + " | Last route " + active + "\n" + lines.join("\n");
}
