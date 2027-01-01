import "dotenv/config";
import { createOpenRouter } from "@openrouter/ai-sdk-provider";
import { createOpenAI } from "@ai-sdk/openai";
import type { LanguageModel } from "ai";
import type { Attempt } from "./model-gateway.js";
import type { ToolHistory } from "./tool-history.js";
import { isFree, priced } from "./model-pool.js";
import { ModelFailure } from "./model-errors.js";
import { encodeRequest, decodeResponse } from "./compatibility.js";
import { credential, registry } from "./providers.js";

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

export async function resolveModel(attempt: Attempt, toolHistory?:ToolHistory): Promise<LanguageModel> {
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
    const request=encodeRequest(attempt,init.body,toolHistory);
    sent=true;
    const target=request.responses ? provider.endpoint+"/responses" : endpoint;
    const response = await fetch(target, {...init, body:request.payload, signal, redirect:"error"});
    attempt.headers(response.headers,response.status);
    return decodeResponse(response,request);
  };
  const options = {baseURL:provider.endpoint, apiKey, fetch:transport};
  if (model.provider === "openrouter") return createOpenRouter(options)(model.id);
  return createOpenAI(options).chat(model.id);
}
