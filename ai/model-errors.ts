export type Reason = "rate-limit" | "daily-quota" | "account-quota" | "provider-down" |
  "overload" | "timeout" | "network" | "unavailable" | "context" | "unsupported" |
  "invalid-output" | "authentication" | "denied" | "budget" | "configuration";

export class ModelFailure extends Error {
  constructor(readonly reason: Reason, readonly retryMs = 0, readonly scope?: string) {
    super(reason);
  }
}

// Persist only a fixed diagnostic, never the rejected response or tool arguments.
export const outputIssues=["missing-tool","invalid-tool","incomplete","response-format","repeated-tool","tool-history","blocked"] as const;
export type OutputIssue=typeof outputIssues[number];
export class InvalidOutput extends ModelFailure {
  constructor(readonly issue:OutputIssue){super("invalid-output");}
}

export class RoutingPaused extends Error {
  constructor(readonly reason: string, readonly retryAt?: number) {
    super("Routing paused (" + reason + "). " + (retryAt
      ? "Next eligibility check " + new Date(retryAt).toISOString()
      : "No known reset. Check model configuration or quota."));
  }
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" ? value as Record<string, unknown> : {};
}

function delay(headers: Record<string, unknown>, now: number) {
  const h = Object.fromEntries(Object.entries(headers).map(([k,v])=>[k.toLowerCase(),String(v)]));
  const retry = h["retry-after"];
  const raw = Number(h["x-ratelimit-reset"]);
  const reset = raw > 1e12 ? raw : raw * 1000;
  const ms = retry ? (/^\d+(\.\d+)?$/.test(retry) ? Number(retry)*1000 : Date.parse(retry)-now) : reset-now;
  return Number.isFinite(ms) && ms > 0 && ms + now < 8.64e15 ? Math.ceil(ms) : 0;
}

// Classify third-party errors locally. Never forward response bodies to logs or clients.
export function classify(error: unknown, now: number, provider?: string): ModelFailure {
  if (error instanceof ModelFailure) return error;
  const e = record(error);
  const data = record(record(e.data).error);
  const status = Number(e.statusCode ?? e.status ?? data.code);
  const headers = e.responseHeaders ?? e.headers;
  const wait = delay(headers instanceof Headers ? Object.fromEntries(headers.entries()) : record(headers), now);
  const message = [e.message, e.code, record(e.cause).code, data.message, e.responseBody,
    e.scope, record(data.metadata).scope].join(" ").toLowerCase();
  if(status>=200 && status<300 && e.name==="AI_APICallError" && e.message==="Invalid JSON response")
    return new InvalidOutput("response-format");
  if (status === 400 && /api.key.invalid|invalid api key|api key not valid/.test(message)) return new ModelFailure("authentication");
  if(status===400 && provider==="gemini" && /thought[_ ]?signature/.test(message))return new InvalidOutput("tool-history");
  if (status === 401) return new ModelFailure("authentication");
  if (status === 403) return new ModelFailure("denied");
  if (status === 402) return new ModelFailure("budget");
  if (status === 429) {
    if (/model.specific|scope\W+model\b/.test(message) && !/shared|account.wide|project.wide|organization.wide/.test(message)) {
      return new ModelFailure("rate-limit", wait, "model");
    }
    const scope = /organization/.test(message) ? "organization" :
      /project/.test(message) || provider === "gemini" ? "project" :
      /provider.wide/.test(message) ? "provider" : "account";
    if (/daily|per.day|requests.day|free-models-per-day/.test(message)) return new ModelFailure("daily-quota", wait, scope);
    if (/account|organization|perproject|project.wide|per project|provider.wide|shared|global|quota.exhaust|free-models-per-min/.test(message) ||
        ((provider === "gemini" || provider === "groq") && !/model.specific/.test(message)))
      return new ModelFailure("account-quota", wait, scope);
    // An ambiguous 429 cannot establish that another saved key has its own limit.
    if (e.scope==="key" || record(data.metadata).scope==="key") return new ModelFailure("rate-limit", wait, "key");
    return new ModelFailure("rate-limit", wait);
  }
  if (status === 408 || status === 504 || e.name === "TimeoutError" || /timed out|etimedout/.test(message))
    return new ModelFailure("timeout", wait);
  if ([500,502,503].includes(status)) return new ModelFailure(
    /provider.wide|service outage/.test(message) ? "provider-down" : "overload", wait);
  if (/context.length|context.window|maximum context|too many tokens/.test(message)) return new ModelFailure("context");
  if (/tools?.*(unsupported|not supported)|does not support.*tool|no endpoints.*tool/.test(message))
    return new ModelFailure("unsupported");
  if (status === 404 && /model|no endpoints/.test(message)) return new ModelFailure("unavailable");
  if (/econnreset|enotfound|eai_again|fetch failed|network error|econnrefused|socket hang up/.test(message))
    return new ModelFailure("network");
  if (["AI_InvalidToolInputError","AI_NoSuchToolError"].includes(String(e.name))) return new InvalidOutput("invalid-tool");
  if (["AI_NoObjectGeneratedError","AI_JSONParseError","AI_InvalidResponseDataError","AI_NoOutputGeneratedError",
      "AI_TypeValidationError","ZodError"].includes(String(e.name))) return new InvalidOutput("response-format");
  return new ModelFailure("configuration");
}
