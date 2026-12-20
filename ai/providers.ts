import fs from "node:fs";
import path from "node:path";
import type { Model, Pool } from "./model-pool.js";

export interface Provider {
  name: string;
  endpoint: string;
  key?: string;
  priority: number;
  local?: boolean;
}

export const registry = new Map<string, Provider>([
  ["openrouter", {name:"OpenRouter", endpoint:"https://openrouter.ai/api/v1", key:"OPENROUTER_API_KEY", priority:1}],
  ["gemini", {name:"Google Gemini", endpoint:"https://generativelanguage.googleapis.com/v1beta/openai", key:"GEMINI_API_KEY", priority:2}],
  ["groq", {name:"Groq", endpoint:"https://api.groq.com/openai/v1", key:"GROQ_API_KEY", priority:3}],
  ["ollama", {name:"Ollama", endpoint:"http://127.0.0.1:11434/v1", local:true, priority:4}],
]);

// Resolve existing ancestors too, since a proposed workspace may not exist yet.
export function workspaceIdentity(workspace: string): string {
  let ancestor = path.resolve(workspace);
  const suffix: string[] = [];
  while (!fs.lstatSync(ancestor, {throwIfNoEntry:false})) {
    const parent = path.dirname(ancestor);
    if (parent === ancestor) throw new Error("Invalid workspace");
    suffix.unshift(path.basename(ancestor));
    ancestor = parent;
  }
  const resolved = path.join(fs.realpathSync.native(ancestor), ...suffix);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

export function credential(provider: Provider) {
  return provider.key ? process.env[provider.key]?.trim() : undefined;
}

export function redact(text: string): string {
  for (const key of [...registry.values()].map(credential).concat(process.env.TELEGRAM_BOT_TOKEN)) {
    if (key && key.length >= 4) text = text.replaceAll(key, "[REDACTED]");
  }
  return text
    .replace(/\b(?:sk-[\w-]{16,}|gsk_[\w-]{16,}|AIza[\w-]{24,})/g, "[REDACTED]")
    .replace(/((?:api[_-]?key|password|secret|access[_-]?token|authorization)["']?\s*[:=]\s*["']?(?:bearer\s+)?)[^\s"',}]+/gi, "$1[REDACTED]");
}

function contains(parent: string, child: string) {
  return parent === child || child.startsWith(parent.endsWith(path.sep) ? parent : parent + path.sep);
}

export function permitted(pool: Pool, id: string, workspace: string, localOnly: boolean) {
  const provider = registry.get(id);
  const opts = pool.providerOptions[id];
  if (!provider || !pool.allowedProviders.includes(id) || opts?.enabled === false) return false;
  if (opts?.workspaces && !opts.workspaces.includes(workspace)) return false;
  if (provider.local) return true;
  // A task at a parent directory can also read the protected subtree.
  if (localOnly || pool.localOnly || pool.localWorkspaces.some(root =>
    contains(root, workspace) || contains(workspace, root))) return false;
  if (!credential(provider)) return false;
  // A zero-priced model setting cannot guarantee the account has no paid billing.
  return id === "openrouter" || (!!opts?.unbilled && !!opts.workspaces?.includes(workspace));
}

export function supportsLocal(model: Model, task: string) {
  if (model.provider !== "ollama") return true;
  return model.tasks.includes(task) && !/(?:^|[-:/])cloud(?:$|[-:/])/i.test(model.id);
}

export interface Quota {
  requestsLeft?: number;
  tokensLeft?: number;
  requestsLimit?: number;
  tokensLimit?: number;
  requestsReset?: number;
  tokensReset?: number;
  observedAt?: number;
  lastRateLimit?: number;
  retryAt?: number;
  scope?: string;
}

// Groq uses compound durations such as 2m59.56s for its reset headers.
export function observeQuota(q: Quota, headers: Headers, now: number) {
  for (const kind of ["requests","tokens"] as const) {
    for (const metric of ["remaining","limit","reset"] as const) {
      const raw = headers.get("x-ratelimit-" + metric + "-" + kind);
      if (!raw) continue;
      if (metric === "reset") {
        if (!/^(?:\d+(?:\.\d+)?(?:ms|s|m|h|d))+$/.test(raw)) continue;
        let ms = 0;
        for (const part of raw.matchAll(/(\d+(?:\.\d+)?)(ms|s|m|h|d)/g)) {
          ms += Number(part[1]) * ({ms:1,s:1000,m:60000,h:3600000,d:86400000}[part[2]!] ?? 0);
        }
        if (Number.isFinite(ms)) q[`${kind}Reset`] = now + Math.ceil(ms);
      } else if (/^\d+$/.test(raw)) {
        const key = metric === "remaining" ? "Left" : "Limit";
        q[`${kind}${key}`] = Number(raw);
      }
      q.observedAt = now;
    }
  }
}

export function quotaReset(q: Quota, now: number) {
  let reset = 0;
  for (const kind of ["requests","tokens"] as const) {
    const at = q[`${kind}Reset`];
    if (q[`${kind}Left`] === 0 && at && at > now) reset = Math.max(reset,at);
  }
  return reset;
}
