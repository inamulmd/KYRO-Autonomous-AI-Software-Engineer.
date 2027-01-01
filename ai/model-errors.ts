export type Reason = "rate-limit" | "daily-quota" | "account-quota" | "provider-down" |
  "overload" | "timeout" | "network" | "unavailable" | "context" | "unsupported" |
  "invalid-output" | "authentication" | "denied" | "budget" | "configuration";

export class ModelFailure extends Error {
  constructor(readonly reason: Reason, readonly retryMs = 0, readonly scope?: string) {
    super(reason);
  }
}

// Only these fixed labels can reach the task journal. Provider messages may
// include prompts, credentials or source code, even for a rejected request.
export const requestIssues = ["invalid-model","invalid-parameter","upstream-rejection","schema-rejected","generation-failed",
  "connection-refused","dns-failure","connection-reset","certificate-error"] as const;
export type RequestIssue = typeof requestIssues[number];
export class RequestFailure extends ModelFailure {
  constructor(reason: "configuration" | "network", readonly issue: RequestIssue) { super(reason); }
}

// Only explicit schema incompatibility can trigger a locally validated plan retry.
export class SchemaUnavailable extends ModelFailure {
  constructor(retryMs=0){super("unsupported",retryMs);}
}

// Persist only a fixed diagnostic, never the rejected response or tool arguments.
export const outputIssues=["missing-tool","invalid-tool","incomplete","output-limit","response-format","invalid-json","schema-mismatch","plan-constraints","repeated-tool","tool-history","blocked"] as const;
export type OutputIssue=typeof outputIssues[number];
// These local explanations are safe for the sidebar, journal and correction prompt.
export const planProblems={
  ids:"The plan repeats a task or requirement ID. Give each one a distinct ID",
  dependencies:"A dependency is missing or circular. Use existing task IDs without cycles",
  references:"A task repeats a requirement or dependency ID. List each ID once",
  unknown:"A task references an unknown requirement. Use only declared requirement IDs",
  coverage:"A requirement has no implementation task. Map each requirement to a task",
  reserved:"The plan uses a reserved path. Choose a project source or test path",
  duplicate:"Multiple tasks edit the same file. Combine those changes into one task",
  testFile:"The plan lists the acceptance test as an implementation target. Keep testFile separate",
  tests:"The plan includes a test-only task. KYRO adds tests separately",
} as const;
export type PlanProblem=typeof planProblems[keyof typeof planProblems];
export class InvalidOutput extends ModelFailure {
  constructor(readonly issue:OutputIssue, readonly planIssue?:PlanProblem){super("invalid-output");}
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

// The OpenRouter SDK reports an error inside an HTTP 200 response as
// AI_APICallError, with the provider's numeric code in data.code.
export function embeddedProviderCode(error: unknown, provider?: string) {
  const e = record(error);
  if (provider !== "openrouter" || e.name !== "AI_APICallError" || e.statusCode !== 200) return;
  const code = Number(record(e.data).code);
  return Number.isInteger(code) && code >= 400 && code <= 599 ? code : undefined;
}

// Classify third-party errors locally. Never forward response bodies to logs or clients.
export function classify(error: unknown, now: number, provider?: string): ModelFailure {
  if (error instanceof ModelFailure) return error;
  const e = record(error);
  const embedded = embeddedProviderCode(error, provider);
  const data = record(embedded ? e.data : record(e.data).error);
  const status = embedded ?? Number(e.statusCode ?? e.status ?? data.code);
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
  if (status === 402) {
    // An explicit shared billing limit applies even to different saved keys.
    const shared = /account|organization|project.wide|provider.wide|shared|balance|depleted|out of credits|insufficient credits|payment failed/.test(message);
    return new ModelFailure("budget",0,shared ? "shared" : undefined);
  }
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
  if([400,404,422].includes(status)){
    if(/data policy|privacy settings|guardrail|permission denied|access denied|no allowed providers/.test(message))
      return new ModelFailure("denied");
    if(provider==="groq" && status===400 && data.code==="tool_use_failed")return new InvalidOutput("invalid-tool");
    if(/response[_ -]?format|json[_ -]?schema|structured[_ -]?outputs?/.test(message) &&
      /unsupported|not supported|does not support|doesn't support|no endpoints|invalid schema|invalid json[_ -]?schema|not available|not permitted in schema/.test(message))
      return provider==="openrouter"?new SchemaUnavailable(wait):new RequestFailure("configuration","schema-rejected");
  }
  if (/tools?.*(unsupported|not supported)|does not support.*tool|no endpoints.*tool/.test(message))
    return new ModelFailure("unsupported");
  if (status === 404 && /model|no endpoints/.test(message)) return new ModelFailure("unavailable");
  if ([400,404,422].includes(status)) {
    if (data.code==="json_validate_failed" || /failed to generate (?:valid )?json/.test(message))
      return new RequestFailure("configuration","generation-failed");
    if (/invalid (?:json[_ -]?)?schema|response[_ -]format.*(?:not supported|invalid)|unsupported.*json[_ -]?schema/.test(message))
      return new RequestFailure("configuration","schema-rejected");
    if (/invalid model|model.{0,100}(?:not a valid|does not exist|not found)|not a valid model/.test(message))
      return new RequestFailure("configuration","invalid-model");
    if (/invalid (?:request )?parameter|unsupported parameter|unknown parameter|unrecognized request argument/.test(message))
      return new RequestFailure("configuration","invalid-parameter");
    if (/provider returned error|upstream error/.test(message))
      return new RequestFailure("configuration","upstream-rejection");
  }
  if (/econnrefused/.test(message)) return new RequestFailure("network","connection-refused");
  if (/enotfound|eai_again/.test(message)) return new RequestFailure("network","dns-failure");
  if (/econnreset|socket hang up/.test(message)) return new RequestFailure("network","connection-reset");
  if (/cert_has_expired|unable_to_verify_leaf_signature|self_signed_cert|err_tls_cert/.test(message))
    return new RequestFailure("network","certificate-error");
  if (/fetch failed|network error/.test(message))
    return new ModelFailure("network");
  if (["AI_InvalidToolInputError","AI_NoSuchToolError"].includes(String(e.name))) return new InvalidOutput("invalid-tool");
  if (e.name==="AI_NoObjectGeneratedError") {
    if (e.finishReason==="length") return new InvalidOutput("output-limit");
    if (e.finishReason==="content-filter") return new InvalidOutput("blocked");
    if (record(e.cause).name==="AI_JSONParseError") return new InvalidOutput("invalid-json");
    if (record(e.cause).name==="AI_TypeValidationError") return new InvalidOutput("schema-mismatch");
  }
  if (["AI_NoContentGeneratedError","AI_NoObjectGeneratedError","AI_JSONParseError","AI_InvalidResponseDataError","AI_NoOutputGeneratedError",
      "AI_TypeValidationError","ZodError"].includes(String(e.name))) return new InvalidOutput("response-format");
  return new ModelFailure("configuration");
}
