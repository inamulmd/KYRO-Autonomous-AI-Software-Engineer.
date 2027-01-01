import {ollamaCloudId,registry} from "../ai/providers.js";
import {z} from "zod";

const catalog=z.object({data:z.array(z.object({id:z.string(),active:z.boolean().optional()}))});
const geminiCatalog=z.object({models:z.array(z.object({name:z.string()}))});
const keyInfo=z.object({data:z.object({is_free_tier:z.boolean()})});

// Fixed metadata URLs only. Keep raw provider responses in the worker.
export async function checkProvider(provider:"openrouter"|"gemini"|"groq"|"openai"|"xai"|"ollama-cloud",model:string,secret:string,signal:AbortSignal){
  const started=Date.now();
  const endpoint=registry.get(provider)!.endpoint;
  const bearer={Authorization:"Bearer "+secret};
  let accepted=false;
  const result=(ok:boolean,message:string,status?:number)=>({
    ok,message,elapsedMs:Date.now()-started,...(status && {status}),
  });
  const failed=(status:number,body:unknown)=>{
    if(accepted)return result(false,"Key accepted. The model catalog is unavailable. Try again later.",status);
    const error=z.object({error:z.object({message:z.string()})}).safeParse(body);
    if(status===401 || (status===400 || status===403) && error.success &&
        /api key not valid|invalid api key|api.key.invalid|api key expired/i.test(error.data.error.message)){
      return result(false,"API key rejected. Check the provider and replace this key.",status);
    }
    if(status===403)return result(false,"Access denied. Check API permissions and key restrictions.",status);
    if(status===402)return result(false,"Billing restriction. Check the account's free access.",status);
    if(status===429)return result(false,"Rate or quota limit reached. Wait before checking again.",status);
    if(status===408 || status===504)return result(false,"The provider timed out. Key validity is unknown.",status);
    if(status>=500)return result(false,"Provider temporarily unavailable. Try again later.",status);
    return result(false,"The provider could not verify the key. Check the provider settings.",status);
  };
  async function read(url:string,headers:Record<string,string>){
    const response=await fetch(url,{headers,redirect:"error",signal,cache:"no-store"});
    const body:unknown=await response.json().catch(()=>null);
    signal.throwIfAborted();
    return {response,body};
  }
  try{
    if(provider==="ollama-cloud"){
      // The model list is public. Check authentication separately, without
      // generating tokens or reading, storing or returning balance details.
      const response=await fetch("https://ollama.com/api/balance",{headers:bearer,redirect:"error",signal,cache:"no-store"});
      await response.body?.cancel();
      signal.throwIfAborted();
      if(!response.ok)return failed(response.status,null);
      accepted=true;
      model=ollamaCloudId(model);
    }
    if(provider==="openrouter"){
      const {response,body}=await read(endpoint+"/key",bearer);
      if(!response.ok)return failed(response.status,body);
      if(!keyInfo.safeParse(body).success)return result(false,"Could not confirm the key. Unexpected response from OpenRouter.");
      accepted=true;
    }
    const {response,body}=provider==="gemini" ?
      await read("https://generativelanguage.googleapis.com/v1beta/models?pageSize=1000",{"x-goog-api-key":secret}) :
      await read(endpoint+"/models",accepted?{}:bearer);
    if(!response.ok)return failed(response.status,body);
    let listed:boolean;
    if(provider==="gemini"){
      const data=geminiCatalog.parse(body);
      listed=data.models.some(m=>m.name==="models/"+model);
    }else{
      const data=catalog.parse(body);
      listed=data.data.some(m=>m.id===model && m.active!==false);
    }
    return listed ? result(true,"Key accepted. Model listed. Generation and tool support are untested.") :
      result(false,"Key accepted. Model not listed as active. Check the model ID and account access.");
  }catch(error){
    const prefix=accepted?"Key accepted. Model check incomplete. ":"";
    if(signal.aborted)return result(false,prefix+"Check timed out or was cancelled. Try again.");
    if(error instanceof z.ZodError)return result(false,prefix+"Unexpected model catalog response.");
    return result(false,prefix+"Could not reach the provider. Check your connection.");
  }
}
