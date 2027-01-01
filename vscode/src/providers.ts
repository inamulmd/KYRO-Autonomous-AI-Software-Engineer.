import {ProgressLocation,window} from "vscode";
import type {Engine,Routes} from "./bridge.js";

type Choice={label:string;description?:string;detail?:string;action:string};
const choose=(items:Choice[],title:string)=>window.showQuickPick(items,{title,ignoreFocusOut:true,matchOnDescription:true});
const password=(title:string,provider:string)=>window.showInputBox({title,password:true,ignoreFocusOut:true,
  prompt:(provider==="openai"?"Get an API key at https://platform.openai.com/api-keys. ":
    provider==="xai"?"Get an API key at https://console.x.ai/. ":provider==="ollama-cloud"?"Get a key at https://ollama.com/settings/keys. ":"")+
    "Save in VS Code SecretStorage and check this key with the provider. No prompts or project files are sent.",
  validateInput:v=>/^[\x21-\x7e]{8,2048}$/.test(v.trim())?undefined:"Paste the full key without spaces."});
const examples:Record<string,string>={openrouter:"openrouter/free",gemini:"gemini-3.1-flash-lite",groq:"",ollama:"","ollama-cloud":"gemma4:31b"};
const confirm=async(title:string,detail:string,button:string)=>
  await window.showWarningMessage(title,{modal:true,detail},button)===button;

export async function configure(engine:Engine){
  for(;;){
    const state=await engine.call({type:"state"});
    if(state.active || state.planning || state.draft)throw Error("Finish or cancel the current plan first.");
    const routes:Routes=state.routes;
    if(routes.blocked)throw Error("VS Code could not access KYRO secrets. Unlock your key store and reopen the folder.");
    const {workspace,revision}=routes;
    const update=(change:object)=>engine.call({type:"routes",workspace,revision,change});
    const provider=(id:string)=>routes.providers.find(p=>p.id===id)!;
    const menu:Choice[]=[{label:"$(add) Add a model",action:"add",detail:"OpenAI GPT, xAI Grok, OpenRouter, Gemini, Groq and Ollama (cloud or local)"}];
    if(routes.custom)for(const [index,item] of routes.items.entries()){
      const org=provider(item.provider);
      menu.push({label:"#"+(index+1)+"  "+item.id,description:org.name,action:item.id,
        detail:[org.authorized?item.status:"Allow for this project",item.keyCount?"Key "+(item.selected+1)+" of "+item.keyCount:"Local",
          item.retry?"Retry after "+new Date(item.retry).toLocaleTimeString():""].filter(Boolean).join(" · ")});
    }
    const picked=await choose(menu,"KYRO  /  Auto order · #1 runs first");
    if(!picked)return;
    const item=routes.items.find(m=>m.id===picked.action && routes.custom && picked!==menu[0]);
    let action="add";
    if(item){
      const cloud=item.provider!=="ollama",org=provider(item.provider);
      const actions:Choice[]=[];
      const add=(label:string,action:string)=>actions.push({label,action});
      const position=routes.items.indexOf(item)+1;
      if(routes.items.length>1)actions.push({label:"Set priority number",action:"position",
        detail:"Currently #"+position+" of "+routes.items.length+" across all providers"});
      if(cloud){
        add(org.authorized?"Revoke provider for this project":"Allow provider for this project",org.authorized?"revoke":"allow");
        if(org.authorized && item.enabled)actions.push({label:"Test selected key",action:"test",
          ...(org.id==="ollama-cloud" && {detail:"Checks the balance endpoint’s status and the public catalog. No generation or balance details."})});
        if(item.keyCount>1)add("Select first key for routing","selectKey");
        if(org.authorized){
          add("Add backup key","addKey");
          add("Replace selected key","replace");
        }
        if(item.keyCount>1)add("Delete selected key","deleteKey");
      }
      if(org.authorized && item.enabled)actions.push({label:"Test model compatibility",action:"compatibility",
        detail:"Check Ask, Plan and a sample file proposal. The sample is never saved or run."});
      if(org.authorized)add("Edit model ID","edit");
      add(item.enabled?"Disable model":"Enable model","toggle");
      if(position>1)add("Move model up","up");
      if(position<routes.items.length)add("Move model down","down");
      add("Remove model and keys","remove");
      const option=await choose(actions,item.id+(cloud?"  /  Key "+(item.selected+1):""));
      if(!option)continue;
      action=option.action;
      if(action==="position" || action==="up" || action==="down"){
        const max=routes.items.length;
        const target=action==="position"?await window.showInputBox({
          title:"Auto priority  /  "+item.id,ignoreFocusOut:true,value:String(position),
          prompt:"Choose 1 to "+max+". Other models shift automatically. Applies across projects.",
          validateInput:v=>/^[1-9]\d*$/.test(v.trim()) && Number(v)<=max?undefined:"Enter a whole number from 1 to "+max+".",
        }):String(position+(action==="up"?-1:1));
        if(target && Number(target)!==position)await update({kind:"position",id:item.id,position:Number(target)});
        continue;
      }
    }
    const org=item?provider(item.provider):await window.showQuickPick(routes.providers.map(p=>({...p,label:p.name,description:p.endpoint,
      ...(p.id==="ollama-cloud" && {detail:"Use an Ollama API key directly. No local server required."})})),
      {title:"KYRO  /  Choose a provider",ignoreFocusOut:true});
    if(!org)continue;
    const id=item?.id;
    const hosted=org.id==="ollama-cloud";
    const permit=()=>org.id==="ollama" || confirm("Allow "+org.name+" for this folder?",
      workspace+"\n\nRequests may include source code and project context. Confirm free or unbilled access. KYRO cannot verify billing. "+
      (hosted?"Use a model with tool calling for edits. KYRO checks plan JSON locally.":"Choose a model with tools and structured output."),"Allow provider");
    async function checkKey(current:Routes,model:string,providerId:string,key?:string){
      const prefix=key?"KYRO · Key saved. ":"KYRO · ";
      try{
        const check=await window.withProgress({location:ProgressLocation.Notification,title:prefix+"Checking key and model…"},
          ()=>engine.call<{message:string;ok:boolean;status?:number}>({
            type:"testKey",workspace:current.workspace,revision:current.revision,provider:providerId,model,confirmed:true,
            ...(key?{key}:{source:model}),
          }));
        const message=prefix+(check.status?"HTTP "+check.status+" · ":"")+check.message;
        if(check.ok)void window.showInformationMessage(message);
        else void window.showWarningMessage(message);
      }catch{
        void window.showWarningMessage(prefix+"Could not complete the key check. Reopen Models and use Test selected key.");
      }
    }
    if(action==="compatibility" && item){
      const label=item.id+(item.keyCount?" · Key "+(item.selected+1):"");
      if(!await confirm("Test "+label+"?",
        "Send up to four sample requests to this model only. These use quota and may incur provider charges. No project files or chat history are sent. No tools run.","Run checks"))continue;
      const result=await window.withProgress({location:ProgressLocation.Notification,title:"KYRO · Checking "+label+"…"},
        ()=>engine.call<{ok:boolean;message:string}>({type:"testModel",workspace,revision,provider:org.id,model:item.id,confirmed:true}));
      const message="KYRO · "+label+" · "+result.message;
      if(result.ok)void window.showInformationMessage(message);
      else void window.showWarningMessage(message);
      return;
    }
    if(action==="test"){
      await checkKey(routes,id!,org.id);
      return;
    }
    if(action==="add" || action==="edit"){
      const model=await window.showInputBox({title:org.name+"  /  Model ID or model page URL",
        value:(hosted?id?.replace(/^ollama-cloud\//,""):id) ?? examples[org.id] ?? "",ignoreFocusOut:true,
        prompt:org.id==="openai" || org.id==="xai"?
          "Enter a Chat Completions model ID with tool support. API charges may apply independently of chat subscriptions. Use only unbilled access.":
          hosted?"Use a model from https://ollama.com/search?c=cloud, such as gemma4:31b.":
          org.id==="ollama"?"Enter an installed local model tag. No API key needed.":
          org.id==="openrouter"?"Use openrouter/free or an ID ending in :free.":"Enter the model ID. Keep the API key for the next step."});
      if(!model?.trim())continue;
      if(!await permit())continue;
      const needsKey=!item && org.id!=="ollama";
      const key=needsKey?await password(org.name+"  /  API key",org.id):undefined;
      if(needsKey && !key)continue;
      const saved=await update({kind:action,model,confirmed:true,...(item?{id}:{provider:org.id}),...(key && {key})});
      if(key)return checkKey(saved.routes,model,org.id,key);
    }else if(action==="allow" || action==="revoke"){
      if(action==="allow" && !await permit())continue;
      await update({kind:action,provider:org.id});
    }else if(action==="addKey" || action==="replace"){
      const key=await password(org.name+"  /  "+picked.label,org.id);
      if(!key)continue;
      const saved=await update({kind:action,id,key});
      // Check the newly entered key, even if another key remains first in the list.
      return checkKey(saved.routes,id!,org.id,key);
    }else if(action==="selectKey"){
      const slot=await window.showQuickPick(Array.from({length:item!.keyCount},(_,index)=>({
        label:"Key "+(index+1),description:index===item!.selected?"Selected":"",index})),{title:"KYRO  /  Start with"});
      if(!slot)continue;
      await update({kind:action,id,index:slot.index});
    }else{
      if(["deleteKey","remove"].includes(action) && !await confirm("Remove from all projects?",picked.label,"Remove"))continue;
      await update({kind:action,id,...(action==="deleteKey" && {index:item!.selected})});
    }
    void window.showInformationMessage("KYRO settings saved.");
    return;
  }
}
