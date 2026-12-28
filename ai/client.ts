import "dotenv/config";
import { createOpenRouter } from "@openrouter/ai-sdk-provider";
import { createOpenAI } from "@ai-sdk/openai";
import type { LanguageModel } from "ai";
import type { Attempt } from "./model-gateway.js";
import type { GeminiTools } from "./gemini-tools.js";
import { isFree, priced } from "./model-pool.js";
import { ModelFailure } from "./model-errors.js";
import { credential, redact, registry } from "./providers.js";

async function checkLocal({model, signal, purpose, requiresTools}: Attempt) {
  const response = await fetch("http://127.0.0.1:11434/api/show", {
    method: "POST", signal, redirect: "error",
    headers: {"Content-Type":"application/json"}, body: JSON.stringify({model:model.id}),
  });
  if (!response.ok) throw new ModelFailure("unavailable");
  const info = await response.json() as {
    remote_model?: string; remote_host?: string; capabilities?: string[];
  };
  if (info.remote_model || info.remote_host || !Array.isArray(info.capabilities) ||
      !info.capabilities.includes("completion") ||
      (requiresTools && !info.capabilities.includes("tools")) ||
      (purpose === "vision" && !info.capabilities.includes("vision"))) {
    throw new ModelFailure("unsupported");
  }
}

export async function resolveModel(attempt: Attempt, geminiTools?:GeminiTools): Promise<LanguageModel> {
  const {model, signal} = attempt;
  const provider = registry.get(model.provider);
  if (!provider || (!isFree(model) && !priced(model)) || !attempt.authorize()) throw new ModelFailure("configuration");
  if (provider.local) await checkLocal(attempt);
  signal.throwIfAborted();
  const apiKey = provider.local ? "ollama" : credential(provider,model,attempt.keyIndex);
  if (!apiKey) throw new ModelFailure("configuration");

  let sent=false;
  const transport: typeof fetch = async (url, init) => {
    signal.throwIfAborted();
    if (sent || !attempt.authorize()) throw new ModelFailure("denied");
    const endpoint = url instanceof Request ? url.url : String(url);
    if (endpoint !== provider.endpoint + "/chat/completions" || typeof init?.body !== "string") {
      throw new ModelFailure("configuration");
    }
    const body = JSON.parse(init.body);
    if (body.model !== model.id) throw new ModelFailure("configuration");
    if (provider.local || model.provider === "gemini") {
      if (body.max_completion_tokens !== undefined) {
        body.max_tokens = body.max_completion_tokens;
        delete body.max_completion_tokens;
      }
    }
    // Redact string values before encoding, leaving the authorization header untouched.
    let payload = JSON.stringify(body, (_key, value) => typeof value === "string" ? redact(value) : value);
    if(model.provider==="gemini" && geminiTools){
      const wire=JSON.parse(payload);
      wire.messages=geminiTools.prepare(attempt,wire.messages);
      payload=JSON.stringify(wire);
    }
    sent=true;
    const response = await fetch(endpoint, {...init, body:payload, signal, redirect:"error"});
    attempt.headers(response.headers,response.status);
    return response;
  };
  const options = {baseURL:provider.endpoint, apiKey, fetch:transport};
  if (model.provider === "openrouter") return createOpenRouter(options)(model.id);
  return createOpenAI(options).chat(model.id);
}
