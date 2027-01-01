import {normalizeEnvelope, responsesRequest, usesResponses} from "./provider-formats.js";
import {readCompletionStream} from "./completion-stream.js";
import { randomUUID } from "node:crypto";
import { InvalidOutput, ModelFailure } from "./model-errors.js";
import type { Attempt } from "./model-gateway.js";
import { ollamaCloudId, redact } from "./providers.js";
import type { ToolHistory } from "./tool-history.js";

interface Profile {
  limit:"completion"|"legacy"|"sdk";
  completeTools:boolean;
  hostedTags?:boolean;
}

const profiles:Record<string,Profile>={
  openrouter:{limit:"sdk",completeTools:false},
  gemini:{limit:"legacy",completeTools:true},
  groq:{limit:"completion",completeTools:false},
  ollama:{limit:"legacy",completeTools:false},
  "ollama-cloud":{limit:"legacy",completeTools:true,hostedTags:true},
  openai:{limit:"completion",completeTools:true},
  xai:{limit:"completion",completeTools:true},
};

export function profileFor(provider:string){
  if(!Object.hasOwn(profiles,provider))throw new ModelFailure("configuration");
  return profiles[provider]!;
}

// Reviewed builds and the model compatibility probe consume a complete proposal.
// OpenRouter's SDK otherwise parses the same tool stream again after assembly.
export function needsCompleteTools(provider:string,reviewed:boolean){
  return profileFor(provider).completeTools || reviewed && provider==="openrouter";
}

// Tool input is validated locally with the original Zod schema. Drop only
// metadata and defaults unsupported by some providers' schema parsers.
function portableParameters(value:unknown){
  if(!object(value))return;
  delete value.$schema;
  delete value.default;
  if(object(value.properties))Object.values(value.properties).forEach(portableParameters);
  if(object(value.items))portableParameters(value.items);
  for(const key of ["anyOf","oneOf","allOf"])if(Array.isArray(value[key]))value[key].forEach(portableParameters);
}

// Translate a fresh SDK request on each attempt. Never mutate retained history.
export function encodeRequest(attempt:Attempt,raw:string,toolHistory?:ToolHistory){
  const {model}=attempt;
  const profile=profileFor(model.provider);
  const body = JSON.parse(raw);
  if (body.model !== model.id) throw new ModelFailure("configuration");
  const structured=!!body.response_format || attempt.purpose==="plan";
  if(!Array.isArray(body.messages))throw new ModelFailure("configuration");
  if(model.provider!=="openai"){
    // SDK heuristics can infer OpenAI developer roles from another vendor's model name.
    for(const message of body.messages)if(message.role==="developer")message.role="system";
    for(const tool of body.tools ?? [])portableParameters(tool.function?.parameters);
  }
  if(model.provider==="groq" && body.response_format?.type==="json_schema" &&
     !/^openai\/gpt-oss-(?:20|120)b$/.test(model.id)){
    // Models outside Groq's strict-mode list can use best-effort generation.
    body.response_format.json_schema.strict=false;
  }
  if(model.provider==="ollama" || profile.hostedTags)delete body.tool_choice;
  if (profile.hostedTags) {
    body.model=ollamaCloudId(model.id);
    if(!body.model)throw new ModelFailure("configuration");
  }
  if(profile.hostedTags || attempt.promptSchema){
    // generateObject still parses and validates the returned JSON locally.
    if(attempt.promptSchema && !body.response_format)throw new ModelFailure("unsupported");
    if(body.response_format){
      const schema=body.response_format.json_schema?.schema;
      if(!schema || !Array.isArray(body.messages))throw new ModelFailure("unsupported");
      const instructions="Return only a JSON object matching this schema. No Markdown or commentary.\n"+JSON.stringify(schema);
      const system=body.messages.find((m:{role:string})=>m.role==="system" || m.role==="developer");
      // The OpenRouter adapter wraps system text in parts. Keep the schema
      // and the plan correction together in a single instruction message.
      if(!system)body.messages.unshift({role:"system",content:instructions});
      else if(typeof system.content==="string")system.content+="\n"+instructions;
      else if(Array.isArray(system.content)){
        const part=system.content[0];
        if(system.content.length===1 && part?.type==="text" && typeof part.text==="string" && Object.keys(part).length===2)
          system.content=part.text+"\n"+instructions;
        else system.content.push({type:"text",text:instructions});
      }else throw new ModelFailure("unsupported");
      delete body.response_format;
    }
  }
  if(profile.limit==="completion" && body.max_tokens!==undefined){
    body.max_completion_tokens ??= body.max_tokens;
    delete body.max_tokens;
  }
  if (profile.limit==="legacy") {
    if (body.max_completion_tokens !== undefined) {
      body.max_tokens = body.max_completion_tokens;
      delete body.max_completion_tokens;
    }
  }
  // Spend less of the same output budget on internal reasoning after truncation.
  // Do not send vendor-only parameters to unrelated compatibility endpoints.
  if(attempt.compactRetry){
    if(model.provider==="openrouter")body.reasoning={effort:"low"};
    if(model.provider==="groq" && /^openai\/gpt-oss-/.test(model.id) ||
      model.provider==="gemini" && /^gemini-(?:2\.5|3|4)[.-]/.test(model.id) ||
      model.provider==="openai" && /^(?:gpt-5(?!.*(?:chat|pro))|o[34](?!-pro))/.test(model.id))
      body.reasoning_effort="low";
  }
  // Redact string values before encoding, leaving the authorization header untouched.
  let payload = JSON.stringify(body, (_key, value) => typeof value === "string" ? redact(value) : value);
  if(toolHistory){
    const wire=JSON.parse(payload);
    wire.messages=toolHistory.prepare(attempt,wire.messages);
    payload=JSON.stringify(wire);
  }
  const responses=usesResponses(model);
  if(responses)payload=JSON.stringify(responsesRequest(JSON.parse(payload)));
  return {payload,responses,provider:model.provider,model:body.model as string,usage:attempt.usage,
    stream:body.stream===true,structured,tools:!!body.tools,liveText:attempt.purpose==="chat" && !structured};
}

function object(value:unknown):value is Record<string,unknown>{
  return !!value && typeof value==="object" && !Array.isArray(value);
}

// Only native function fields can become tools. Text, including JSON examples
// and fenced code, stays text. The SDK and local tool schemas still validate.
function normalizeMessage(message:Record<string,unknown>,structured:boolean){
  if(message.refusal)throw new InvalidOutput("blocked");
  if(message.role!==undefined && message.role!=="assistant")throw new InvalidOutput("response-format");
  if(Array.isArray(message.content)){
    message.content=message.content.map(part=>{
      if(!object(part))throw new InvalidOutput("response-format");
      if(part.type==="refusal")throw new InvalidOutput("blocked");
      if(part.type==="reasoning" || part.type==="thinking" || part.type==="reasoning_text")return "";
      if((part.type==="text" || part.type==="output_text") && typeof part.text==="string")return part.text;
      throw new InvalidOutput("response-format");
    }).join("");
  }
  if(structured && message.content!=null && message.content!=="" && object(message.parsed))
    throw new InvalidOutput("response-format");
  if(structured && object(message.content))message.content=JSON.stringify(message.content);
  if(structured && (message.content==null || message.content==="") && object(message.parsed))message.content=JSON.stringify(message.parsed);
  if(message.function_call!=null){
    if(message.tool_calls!=null)throw new InvalidOutput("invalid-tool");
    message.tool_calls=[{type:"function",function:message.function_call}];
    delete message.function_call;
  }
  if(message.tool_calls==null)return;
  if(!Array.isArray(message.tool_calls))throw new InvalidOutput("invalid-tool");
  if(structured && message.tool_calls.length)throw new InvalidOutput("invalid-tool");
  const ids=new Set<string>();
  for(const call of message.tool_calls){
    if(!object(call) || !object(call.function) || (call.type!=null && call.type!=="function") ||
      typeof call.function.name!=="string" || !call.function.name)throw new InvalidOutput("invalid-tool");
    call.type="function";
    call.id??="kyro_local_"+randomUUID().replaceAll("-","");
    if(typeof call.id!=="string" || !call.id.trim() || ids.has(call.id))throw new InvalidOutput("invalid-tool");
    ids.add(call.id);
    if(object(call.function.arguments))call.function.arguments=JSON.stringify(call.function.arguments);
    if(typeof call.function.arguments!=="string")throw new InvalidOutput("invalid-tool");
  }
}

// Streaming SDKs expect SSE even when an endpoint ignores stream=true.
// Convert only a complete, single JSON choice. Never synthesize a finish reason.
export async function decodeResponse(response:Response,request:{
  stream:boolean;structured:boolean;liveText?:boolean;tools?:boolean;
  provider?:string;model?:string;usage?:Attempt["usage"];
}){
  if(!response.ok)return response;
  const type=response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase();
  let body:unknown;
  if(type==="text/event-stream"){
    // Keep incremental output in interactive CLI calculator chat. Agent tools
    // have no live UI and need a complete, validated call before approval.
    if(request.liveText && request.stream)return response;
    body=await readCompletionStream(response);
  }else{
    if(type && type!=="application/json" && !type.endsWith("+json") && type!=="text/plain")return response;
    const raw=await response.text();
    try{body=JSON.parse(raw);}catch{throw new InvalidOutput("response-format");}
  }
  const headers=new Headers(response.headers);
  headers.delete("content-length");
  headers.delete("content-encoding");
  const reply=(text:string)=>new Response(text,{status:response.status,headers});
  // Preserve embedded provider errors for provider-specific status classification.
  headers.set("content-type","application/json");
  if(!object(body))throw new InvalidOutput("response-format");
  if(body.error)return reply(JSON.stringify(body));
  const result=normalizeEnvelope(body,request.provider,request.model);
  if(!Array.isArray(result.choices) || result.choices.length!==1)throw new InvalidOutput("response-format");
  const choice=result.choices[0];
  if(!object(choice) || (choice.index!=null && choice.index!==0))throw new InvalidOutput("response-format");
  if(choice.error)throw {name:"AI_APICallError",statusCode:response.status,data:choice.error};
  if(!object(choice.message))throw new InvalidOutput("response-format");
  if(choice.finish_reason==="content_filter" || choice.message.refusal)throw new InvalidOutput("blocked");
  if(choice.finish_reason==="length" && (request.structured || request.tools || choice.message.tool_calls ||
      choice.message.function_call || !choice.message.content)){
    // The SDK never sees a rejected partial result. Count reported usage once here.
    const u=result.usage;
    if(object(u))request.usage?.({inputTokens:typeof u.prompt_tokens==="number"?u.prompt_tokens:undefined,
      outputTokens:typeof u.completion_tokens==="number"?u.completion_tokens:undefined});
    throw new InvalidOutput("output-limit");
  }
  if(choice.finish_reason==="function_call" && choice.message.function_call)choice.finish_reason="tool_calls";
  if(typeof choice.finish_reason!=="string" || !["stop","tool_calls","length"].includes(choice.finish_reason))throw new InvalidOutput("response-format");
  normalizeMessage(choice.message,request.structured);
  if(choice.finish_reason==="tool_calls" && !(Array.isArray(choice.message.tool_calls) && choice.message.tool_calls.length))
    throw new InvalidOutput("missing-tool");
  if(!request.stream)return reply(JSON.stringify(result));
  const delta=choice.message;
  if(Array.isArray(delta.tool_calls))delta.tool_calls=delta.tool_calls.map((call,index)=>({...call,index}));
  headers.set("content-type","text/event-stream");
  const {id,model,created,usage}=result;
  const chunk=(part:unknown,finish:unknown,counts?:unknown)=>"data: "+JSON.stringify({
    id,model,created,object:"chat.completion.chunk",usage:counts,choices:[{index:0,delta:part,finish_reason:finish}],
  })+"\n\n";
  return reply(chunk(delta,null)+chunk({},choice.finish_reason,usage)+"data: [DONE]\n\n");
}
