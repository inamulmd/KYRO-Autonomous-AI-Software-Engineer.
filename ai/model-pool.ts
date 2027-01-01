import { redact } from "./providers.js";
import path from "node:path";
import { z } from "zod";

const positive = z.number().int().positive();
const price = z.number().nonnegative().optional();
export const modelSchema = z.strictObject({
  id: z.string().regex(/^[a-z0-9_.-][a-z0-9_.:/-]{0,159}$/i).refine(id => redact(id) === id && !id.includes("..")),
  provider: z.string().regex(/^[a-z0-9-]+$/).default("openrouter"),
  protocol: z.enum(["chat","responses"]).optional(),
  enabled: z.boolean().default(true),
  priority: z.number().default(100),
  billing: z.enum(["free", "paid", "unknown"]).default("unknown"),
  inputCost: price,
  outputCost: price,
  context: positive.default(32_768),
  maxOutput: positive.default(4096),
  tools: z.boolean().default(false),
  structured: z.boolean().default(false),
  reasoning: z.boolean().default(false),
  vision: z.boolean().default(false),
  tasks: z.array(z.string()).default([]),
  quality: z.number().min(0).max(1).default(0.5),
  timeoutMs: positive.max(600_000).default(30_000),
  cooldownMs: positive.max(86_400_000).default(15_000),
}).refine(m => m.maxOutput < m.context)
  .refine(m=>m.protocol!=="responses" || ["openai","xai"].includes(m.provider));

export type Model = z.output<typeof modelSchema>;
export const strategies = ["priority", "speed", "reliable", "task", "quality", "cost", "balanced", "adaptive"] as const;
const workspace = z.string().refine(value => path.isAbsolute(value));
const providerOptions = z.strictObject({
  enabled: z.boolean().default(true),
  priority: z.number().int().nonnegative().optional(),
  workspaces: z.array(workspace).optional(),
  unbilled: z.boolean().default(false),
  concurrency: positive.max(10).default(1),
});
const dollars=z.number().nonnegative().max(10000).refine(n=>n===0 || n>=0.000001).default(0);
const profile = z.strictObject({
  models:z.array(z.string()).min(1).max(100),
  strategy:z.enum(strategies).default("adaptive"),
  complexity:z.enum(["auto","simple","complex"]).default("auto"),
  maxRequests:positive.max(500).optional(),
  maxReportedTokens:positive.optional(),
  maxCostUsd:dollars,
});
export type Profile = z.output<typeof profile>;
const schema = z.strictObject({
  profiles:z.record(z.string().regex(/^[a-z][a-z0-9_-]{0,39}$/),profile).default({}),
  maxDailyCostUsd:dollars,
  providerOptions: z.record(z.string(), providerOptions).default({}),
  localWorkspaces: z.array(workspace).default([]),
  localOnly: z.boolean().default(false),
  privacyFirst: z.boolean().default(false),
  autoResume: z.boolean().default(false),
  autoProviderSwitch: z.boolean().default(true),
  autoModelSwitch: z.boolean().default(true),
  models: z.array(modelSchema).min(1).max(100),
  strategy: z.enum(strategies).default("priority"),
  maxAttempts: positive.max(10).default(4),
  maxRequests: positive.max(500).default(80),
  maxReportedTokens: positive.default(500_000),
  concurrency: positive.max(10).default(2),
  allowedProviders: z.array(z.string()).default(["openrouter"]),
}).refine(c => new Set(c.models.map(m => m.id)).size === c.models.length);

export type Pool = z.output<typeof schema>;
export type PoolInput = z.input<typeof schema>;
export const defaultPool: PoolInput = {
  models: [{ id: "openrouter/free", billing: "free", inputCost: 0, outputCost: 0,
    tools: true, structured: true, priority: 1 }],
};

export function parsePool(input: PoolInput) {
  const parsed = schema.safeParse(input);
  if (!parsed.success) throw new Error("Invalid KYRO model pool configuration");
  const pool=parsed.data;
  for (const [name,p] of Object.entries(pool.profiles)) {
    const paid=p.maxCostUsd>0;
    if (redact(name)!==name || new Set(p.models).size!==p.models.length ||
        (paid && (!pool.maxDailyCostUsd || pool.providerOptions.openrouter?.unbilled || !pool.providerOptions.openrouter?.workspaces?.length)) ||
        p.models.some(id=>{
          const model=pool.models.find(m=>m.id===id);
          return !model || !pool.allowedProviders.includes(model.provider) ||
            !(paid ? priced(model) : isFree(model));
        })) throw new Error("Invalid model profile or billing policy");
  }
  return pool;
}

export function configuredPool(): PoolInput {
  if (!process.env.KYRO_MODEL_POOL) return defaultPool;
  try {
    return parsePool(JSON.parse(process.env.KYRO_MODEL_POOL));
  } catch {
    throw new Error("Invalid KYRO_MODEL_POOL. Check the JSON and model settings.");
  }
}

// A paid task can only use explicitly named OpenRouter models with both rates known.
export function priced(m:Model) {
  return m.provider==="openrouter" && m.billing==="paid" &&
    /^[a-z0-9_.-]+\/[a-z0-9_.-]+$/i.test(m.id) && !m.id.toLowerCase().startsWith("openrouter/") &&
    m.inputCost!==undefined && m.outputCost!==undefined && m.inputCost+m.outputCost>0;
}

export function isFree(m: Model) {
  return m.billing === "free" && m.inputCost === 0 && m.outputCost === 0 &&
    (m.provider !== "openrouter" || m.id === "openrouter/free" || /^[a-z0-9_.-]+\/[a-z0-9_.-]+:free$/i.test(m.id) && m.id.endsWith(":free"));
}

// Public metadata only. Never send a prompt, workspace path or credential.
export async function discoverFreeModels(signal?: AbortSignal): Promise<Model[]> {
  const response = await fetch("https://openrouter.ai/api/v1/models", {
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(8000)]) : AbortSignal.timeout(8000), redirect: "error",
  });
  if (!response.ok) throw new Error("Model catalog unavailable");
  const { data } = z.object({data:z.array(z.unknown())}).parse(await response.json());
  const models: Model[] = [];
  for (const row of data) {
    const result = z.object({
      id:z.string().endsWith(":free"), context_length:positive,
      pricing:z.record(z.string(), z.string().nullable()),
      supported_parameters:z.array(z.string()),
      architecture:z.object({input_modalities:z.array(z.string())}).optional(),
      top_provider:z.object({max_completion_tokens:positive.nullish()}).optional(),
    }).safeParse(row);
    if (!result.success) continue;
    const entry = result.data;
    const zero = (p: string | null | undefined) => !!p && /^0(?:\.0+)?$/.test(p);
    if (!zero(entry.pricing.prompt) || !zero(entry.pricing.completion) ||
        !Object.values(entry.pricing).every(v => v === null || zero(v))) continue;
    const parameters = entry.supported_parameters;
    const model = modelSchema.safeParse({
      id:entry.id, context:entry.context_length, billing:"free", inputCost:0, outputCost:0,
      maxOutput: Math.min(4096, entry.top_provider?.max_completion_tokens ?? 4096),
      tools:parameters.includes("tools"), structured:parameters.includes("structured_outputs"),
      reasoning:parameters.includes("reasoning"), vision:entry.architecture?.input_modalities.includes("image"),
    });
    if (model.success) models.push(model.data);
  }
  return models;
}
