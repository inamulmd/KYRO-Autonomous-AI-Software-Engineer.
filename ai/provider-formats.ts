import { InvalidOutput, ModelFailure } from "./model-errors.js";
import type { Model } from "./model-pool.js";

type Row=Record<string,unknown>;
function row(value:unknown):value is Row{
  return !!value && typeof value==="object" && !Array.isArray(value);
}

export function usesResponses(model:Readonly<Model>){
  if(model.protocol)return model.protocol==="responses";
  return model.provider==="openai" && /^(?:gpt-5(?:\.\d+)?-(?:codex|pro)|o[13]-pro)(?:-|$)/.test(model.id);
}

// Stateless requests. Only the already scoped and redacted conversation goes
// on the wire. No previous_response_id or remote conversation to leak on switch.
export function responsesRequest(body:Row){
  const invalid=()=>new ModelFailure("unsupported");
  if(!Array.isArray(body.messages))throw invalid();
  const input:Row[]=[];
  for(const message of body.messages){
    if(!row(message))throw invalid();
    const {role,content,tool_calls}=message;
    if(role==="tool"){
      if(typeof message.tool_call_id!=="string" || typeof content!=="string")throw invalid();
      input.push({type:"function_call_output",call_id:message.tool_call_id,output:content});
      continue;
    }
    if(!["system","developer","user","assistant"].includes(String(role)))throw invalid();
    if(content!=null && content!==""){
      if(typeof content==="string")input.push({role,content});
      else if(Array.isArray(content)){
        input.push({role,content:content.map(part=>{
          if(row(part) && part.type==="text" && typeof part.text==="string")return {type:"input_text",text:part.text};
          if(role==="user" && row(part) && part.type==="image_url" && row(part.image_url) && typeof part.image_url.url==="string")
            return {type:"input_image",image_url:part.image_url.url,detail:part.image_url.detail ?? "auto"};
          throw invalid();
        })});
      }else throw invalid();
    }
    if(tool_calls!=null){
      if(role!=="assistant" || !Array.isArray(tool_calls))throw invalid();
      for(const call of tool_calls){
        if(!row(call) || !row(call.function) || typeof call.id!=="string")throw invalid();
        input.push({type:"function_call",call_id:call.id,name:call.function.name,arguments:call.function.arguments});
      }
    }
  }
  const request:Row={model:body.model,input,stream:false,store:false,
    max_output_tokens:body.max_completion_tokens ?? body.max_tokens};
  if(body.response_format!=null){
    const format=body.response_format;
    if(!row(format))throw invalid();
    if(format.type==="json_schema" && row(format.json_schema))
      request.text={format:{...format.json_schema,type:"json_schema"}};
    else if(format.type==="json_object")request.text={format:{type:"json_object"}};
    else throw invalid();
  }
  if(Array.isArray(body.tools))request.tools=body.tools.map(tool=>{
    if(!row(tool) || tool.type!=="function" || !row(tool.function))throw invalid();
    // The Chat API permits optional properties. Avoid implicit strict mode.
    return {type:"function",strict:false,...tool.function};
  });
  if(body.tool_choice!=null){
    const choice=body.tool_choice;
    if(typeof choice==="string")request.tool_choice=choice;
    else if(row(choice) && row(choice.function))request.tool_choice={type:"function",name:choice.function.name};
    else throw invalid();
  }
  if(body.reasoning_effort)request.reasoning={effort:body.reasoning_effort};
  for(const name of ["temperature","top_p","parallel_tool_calls"])if(body[name]!==undefined)request[name]=body[name];
  return request;
}

function usage(input:unknown,output:unknown,total?:unknown){
  if(typeof input!=="number" || typeof output!=="number")return;
  return {prompt_tokens:input,completion_tokens:output,total_tokens:total ?? input+output};
}

function completion(body:Row,model:string,message:Row,reason:string,counts?:Row){
  const calls=Array.isArray(message.tool_calls) && message.tool_calls.length;
  return {id:body.id ?? body.responseId ?? "kyro",created:typeof body.created_at==="number"?body.created_at:0,
    model,object:"chat.completion",usage:counts,choices:[{index:0,message:{role:"assistant",...message},
      finish_reason:reason==="stop" && calls?"tool_calls":reason}]};
}

function responsesResult(body:Row,model:string){
  const counts=row(body.usage)?usage(body.usage.input_tokens,body.usage.output_tokens,body.usage.total_tokens):undefined;
  if(body.status==="incomplete"){
    const reason=row(body.incomplete_details) && body.incomplete_details.reason;
    if(reason==="content_filter")throw new InvalidOutput("blocked");
    if(reason!=="max_output_tokens")throw new InvalidOutput("incomplete");
    // No partial function calls or uncommitted text from an incomplete response.
    return completion(body,model,{content:null},"length",counts);
  }
  if(body.status!=="completed" || !Array.isArray(body.output))throw new InvalidOutput("response-format");
  const calls:Row[]=[],content:Row[]=[];
  for(const item of body.output){
    if(!row(item))throw new InvalidOutput("response-format");
    if(item.type==="reasoning")continue;
    if(item.status!=null && item.status!=="completed")throw new InvalidOutput("incomplete");
    if(item.type==="function_call"){
      if(typeof item.call_id!=="string")throw new InvalidOutput("invalid-tool");
      calls.push({id:item.call_id,type:"function",function:{name:item.name,arguments:item.arguments}});
    }else if(item.type==="message" && item.role==="assistant" && Array.isArray(item.content)){
      for(const part of item.content){
        if(!row(part))throw new InvalidOutput("response-format");
        if(part.type==="refusal")throw new InvalidOutput("blocked");
        if(part.type!=="output_text" || typeof part.text!=="string")throw new InvalidOutput("response-format");
        content.push(part);
      }
    }else throw new InvalidOutput("response-format");
  }
  if(!content.length && !calls.length)throw new InvalidOutput("incomplete");
  return completion(body,model,{content,...(calls.length && {tool_calls:calls})},"stop",counts);
}

function geminiResult(body:Row,model:string){
  if(row(body.promptFeedback) && body.promptFeedback.blockReason)throw new InvalidOutput("blocked");
  if(!Array.isArray(body.candidates) || body.candidates.length!==1 || !row(body.candidates[0]))
    throw new InvalidOutput("response-format");
  const {finishReason,content,index}=body.candidates[0];
  if(index!=null && index!==0)throw new InvalidOutput("response-format");
  const meta=body.usageMetadata;
  const counts=row(meta)?usage(meta.promptTokenCount,
    typeof meta.totalTokenCount==="number" && typeof meta.promptTokenCount==="number"?
      meta.totalTokenCount-meta.promptTokenCount:meta.candidatesTokenCount,meta.totalTokenCount):undefined;
  if(finishReason==="MAX_TOKENS")return completion(body,model,{content:null},"length",counts);
  if(finishReason==="MALFORMED_FUNCTION_CALL" || finishReason==="UNEXPECTED_TOOL_CALL")throw new InvalidOutput("invalid-tool");
  if(["SAFETY","RECITATION","BLOCKLIST","PROHIBITED_CONTENT","SPII","IMAGE_SAFETY"].includes(String(finishReason)))
    throw new InvalidOutput("blocked");
  if(finishReason!=="STOP")throw new InvalidOutput("incomplete");
  if(!row(content) || content.role!=null && content.role!=="model" || !Array.isArray(content.parts))
    throw new InvalidOutput("response-format");
  const text:string[]=[],calls:Row[]=[];
  for(const part of content.parts){
    if(!row(part))throw new InvalidOutput("response-format");
    if(part.thought===true)continue;
    if(typeof part.text==="string" && part.functionCall==null)text.push(part.text);
    else if(row(part.functionCall) && part.text==null){
      const {id,name,args}=part.functionCall;
      calls.push({id,type:"function",function:{name,arguments:args},
        ...(typeof part.thoughtSignature==="string" && {extra_content:{google:{thought_signature:part.thoughtSignature}}})});
    }else throw new InvalidOutput("response-format");
  }
  if(!calls.length && !text.length)throw new InvalidOutput("incomplete");
  return completion(body,model,{content:text.join(""),...(calls.length && {tool_calls:calls})},"stop",counts);
}

// Decode only recognized top-level envelopes from the selected provider.
// Never scan prose, quoted data or reasoning for JSON actions.
export function normalizeEnvelope(body:Row,provider?:string,model="kyro"):Row{
  const native=Number(body.object==="response")+Number("candidates" in body || "promptFeedback" in body)+Number("done" in body);
  if("choices" in body && !native)return body;
  if(native!==1 || "choices" in body)throw new InvalidOutput("response-format");
  if((provider==="openai" || provider==="xai" || provider==="openrouter") && body.object==="response")
    return responsesResult(body,model);
  if(provider==="gemini" && ("candidates" in body || "promptFeedback" in body))return geminiResult(body,model);
  if((provider==="ollama" || provider==="ollama-cloud") && row(body.message)){
    if(body.done!==true)throw new InvalidOutput("incomplete");
    if(body.done_reason!=="stop" && body.done_reason!=="length")throw new InvalidOutput("response-format");
    const {role,content,tool_calls}=body.message;
    return completion(body,model,{role,content,tool_calls},body.done_reason,usage(body.prompt_eval_count,body.eval_count));
  }
  throw new InvalidOutput("response-format");
}
