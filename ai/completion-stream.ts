import {createParser} from "eventsource-parser";
import {InvalidOutput} from "./model-errors.js";

function record(value:unknown):value is Record<string,unknown>{
  return !!value && typeof value==="object" && !Array.isArray(value);
}

type Call = {
  id?:string;
  type:"function";
  function:{name:string;arguments?:string|Record<string,unknown>};
  extra_content?:unknown;
};

// Assemble only native call deltas, never text. An absent index is unambiguous
// for a single call. Never guess which parallel call a fragment belongs to.
function append(calls:Map<number,Call>,parts:unknown[]){
  const seen=new Set<number>();
  for(const part of parts){
    if(!record(part) || (part.type!=null && part.type!=="function"))throw new InvalidOutput("invalid-tool");
    const index=part.index ?? (parts.length===1 && calls.size<=1 ? 0 : undefined);
    if(typeof index!=="number" || !Number.isSafeInteger(index) || index<0 || index>=80 || seen.has(index))
      throw new InvalidOutput("invalid-tool");
    seen.add(index);
    const call:Call=calls.get(index) ?? {type:"function",function:{name:""}};
    if(part.id!=null && part.id!==""){
      if(typeof part.id!=="string" || (call.id && call.id!==part.id))throw new InvalidOutput("invalid-tool");
      call.id=part.id;
    }
    if(part.extra_content!=null)call.extra_content=part.extra_content;
    const fn=part.function;
    if(fn!=null){
      if(!record(fn))throw new InvalidOutput("invalid-tool");
      if(fn.name!=null){
        if(typeof fn.name!=="string")throw new InvalidOutput("invalid-tool");
        if(fn.name!==call.function.name)call.function.name+=fn.name;
      }
      if(fn.arguments!=null && fn.arguments!==""){
        const prev=call.function.arguments;
        if(typeof fn.arguments==="string" && (prev===undefined || typeof prev==="string"))
          call.function.arguments=(prev ?? "")+fn.arguments;
        else if(record(fn.arguments) && prev===undefined)call.function.arguments=fn.arguments;
        else throw new InvalidOutput("invalid-tool");
      }
    }
    calls.set(index,call);
  }
}

// The agent waits for a full decision before any proposal can be staged.
// Buffer one bounded choice and apply the same checks as for complete JSON.
export async function readCompletionStream(response:Response){
  if(!response.body)throw new InvalidOutput("incomplete");
  const calls=new Map<number,Call>();
  const content:unknown[]=[];
  const metadata:Record<string,unknown>={};
  let finish:string|undefined,done=false,legacy=false;
  const limit=8*1024*1024;
  const parser=createParser({maxBufferSize:limit,onError(){throw new InvalidOutput("response-format");},onEvent({data}){
    if(done)throw new InvalidOutput("response-format");
    if(data.trim()==="[DONE]"){done=true;return;}
    let chunk:unknown;
    try{chunk=JSON.parse(data);}catch{throw new InvalidOutput("response-format");}
    if(!record(chunk))throw new InvalidOutput("response-format");
    if(chunk.error)throw {name:"AI_APICallError",statusCode:response.status,data:chunk.error};
    for(const key of ["id","model","created","usage"])if(chunk[key]!=null)metadata[key]=chunk[key];
    if(!metadata.usage && record(chunk.x_groq) && record(chunk.x_groq.usage))metadata.usage=chunk.x_groq.usage;
    if(!Array.isArray(chunk.choices) || chunk.choices.length>1)throw new InvalidOutput("response-format");
    if(!chunk.choices.length)return; // Usage only, including after finish_reason.
    const choice=chunk.choices[0];
    if(!record(choice) || (choice.index!=null && choice.index!==0) || finish)throw new InvalidOutput("response-format");
    if(choice.error)throw {name:"AI_APICallError",statusCode:response.status,data:choice.error};
    const delta=choice.delta ?? {};
    if(!record(delta) || (delta.role!=null && delta.role!=="assistant"))throw new InvalidOutput("response-format");
    if(delta.refusal || choice.finish_reason==="content_filter")throw new InvalidOutput("blocked");
    if(typeof delta.content==="string")content.push({type:"text",text:delta.content});
    else if(Array.isArray(delta.content))content.push(...delta.content);
    else if(delta.content!=null)throw new InvalidOutput("response-format");
    if(delta.function_call!=null){
      if(!legacy && calls.size)throw new InvalidOutput("invalid-tool");
      legacy=true;
      append(calls,[{function:delta.function_call}]);
    }
    if(delta.tool_calls!=null){
      if(legacy || !Array.isArray(delta.tool_calls))throw new InvalidOutput("invalid-tool");
      append(calls,delta.tool_calls);
    }
    if(choice.finish_reason!=null){
      if(typeof choice.finish_reason!=="string")throw new InvalidOutput("response-format");
      finish=choice.finish_reason;
    }
  }});
  const reader=response.body.getReader();
  const decoder=new TextDecoder();
  let size=0;
  try{
    while(!done){
      const part=await reader.read();
      if(part.done)break;
      size+=part.value.byteLength;
      if(size>limit)throw new InvalidOutput("incomplete");
      parser.feed(decoder.decode(part.value,{stream:true}));
    }
    if(!done)parser.feed(decoder.decode());
  }finally{
    void reader.cancel().catch(()=>{});
  }
  if(!finish)throw new InvalidOutput("incomplete");
  const ordered=Array.from({length:calls.size},(_,index)=>{
    const call=calls.get(index);
    if(!call)throw new InvalidOutput("invalid-tool");
    return call;
  });
  const message={role:"assistant",content:content.length?content:null,
    ...(legacy?{function_call:ordered[0]?.function}:ordered.length?{tool_calls:ordered}:{})};
  return {...metadata,object:"chat.completion",choices:[{index:0,message,finish_reason:finish}]};
}
