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
  ["ollama", {name:"Ollama (local)", endpoint:"http://127.0.0.1:11434/v1", local:true, priority:4}],
  ["ollama-cloud", {name:"Ollama Cloud", endpoint:"https://ollama.com/v1", key:"OLLAMA_API_KEY", priority:5}],
  ["openai", {name:"OpenAI (GPT)", endpoint:"https://api.openai.com/v1", key:"OPENAI_API_KEY", priority:6}],
  ["xai", {name:"xAI (Grok)", endpoint:"https://api.grok.com/v1", key:"XAI_API_KEY", priority:7}],
]);

// The saved route is distinct from an installed model with the same tag.
// The hosted API takes the bare ID, without the local CLI's cloud suffix.
export function ollamaCloudId(id:string) {
  return id.replace(/^ollama-cloud\//i,"").replace(/[:-]cloud$/i,"");
}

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

// Desktop keys are scoped to a concrete model object in one workspace gateway.
// Never attach a key to serializable model metadata or to the shell environment.
const modelKeys=new WeakMap<Readonly<Model>,{keys:readonly string[];selected:number}>();
const redactions=new Map<string,number>();
function protectCredential(key:string) {
  redactions.set(key,(redactions.get(key) ?? 0)+1);
  return ()=>{
    const remaining=(redactions.get(key) ?? 1)-1;
    if (remaining) redactions.set(key,remaining);
    else redactions.delete(key);
  };
}

export function bindModelKeys(model:Readonly<Model>,keys:readonly string[],selected:number) {
  if (!keys[selected] || modelKeys.has(model)) throw new Error("Invalid model key selection");
  const binding={keys:[...keys],selected};
  modelKeys.set(model,binding);
  const releases=binding.keys.map(protectCredential);
  return ()=>{
    if(modelKeys.get(model)!==binding)return;
    modelKeys.delete(model);
    for(const release of releases)release();
  };
}

// Routing sees only slot numbers. Resolving the secret stays inside the adapter.
export function modelKeyOrder(model:Readonly<Model>,preferred?:number) {
  const binding=modelKeys.get(model);
  if(!binding)return [];
  const {keys,selected}=binding;
  const start=preferred ?? selected;
  const slots=new Map<string,number>();
  for(let i=0;i<keys.length;i++){
    const index=(start+i)%keys.length;
    const key=keys[index]!;
    if(!slots.has(key))slots.set(key,index);
  }
  return [...slots.values()];
}

// Compare credentials only here. The router receives slot numbers, never key material.
export function matchingKeySlots(source: Readonly<Model>, slot: number | undefined, other: Readonly<Model>) {
  if (source.provider !== other.provider) return [];
  const provider = registry.get(source.provider);
  if (!provider) return [];
  const rejected = credential(provider, source, slot);
  if (!rejected) return [];
  const keys = modelKeys.get(other)?.keys ?? [credential(provider, other)];
  return keys.flatMap((key, index) => key === rejected ? [index] : []);
}

export function credential(provider: Provider,model?:Readonly<Model>,keyIndex?:number) {
  const binding=model && modelKeys.get(model);
  if (binding) return binding.keys[keyIndex ?? binding.selected];
  if (keyIndex!==undefined) return undefined;
  return provider.key ? process.env[provider.key]?.trim() : undefined;
}

export function redact(text: string): string {
  for (const key of [...registry.values()].map(provider=>credential(provider)).concat(process.env.TELEGRAM_BOT_TOKEN,...redactions.keys())) {
    if (key && key.length >= 4) text = text.replaceAll(key, "[REDACTED]");
  }
  return text
    .replace(/\b(?:(?:sk|xai)-[\w-]{16,}|gsk_[\w-]{16,}|AIza[\w-]{24,})/g, "[REDACTED]")
    .replace(/((?:api[_-]?key|password|secret|access[_-]?token|authorization)["']?\s*[:=]\s*["']?(?:bearer\s+)?)[^\s"',}]+/gi, "$1[REDACTED]");
}

function contains(parent: string, child: string) {
  return parent === child || child.startsWith(parent.endsWith(path.sep) ? parent : parent + path.sep);
}

export function permitted(pool: Pool, id: string, workspace: string, localOnly: boolean, model?:Readonly<Model>) {
  const provider = registry.get(id);
  const opts = pool.providerOptions[id];
  if (!provider || !pool.allowedProviders.includes(id) || opts?.enabled === false) return false;
  if (opts?.workspaces && !opts.workspaces.includes(workspace)) return false;
  if (provider.local) return true;
  // A task at a parent directory can also read the protected subtree.
  if (localOnly || pool.localOnly || pool.localWorkspaces.some(root =>
    contains(root, workspace) || contains(workspace, root))) return false;
  if (!(model ? credential(provider,model) : credential(provider) ||
        pool.models.some(m=>m.provider===id && modelKeys.has(m)))) return false;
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
