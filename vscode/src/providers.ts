import {ProgressLocation,window} from "vscode";
import type {Engine,Routes} from "./bridge.js";

type Choice={label:string;description?:string;detail?:string;action:string};
const choose=(items:Choice[],title:string)=>window.showQuickPick(items,{title,ignoreFocusOut:true,matchOnDescription:true});
const password=(title:string)=>window.showInputBox({title,password:true,ignoreFocusOut:true,
  prompt:"Saved in VS Code SecretStorage for your projects on this computer.",
  validateInput:v=>/^[\x21-\x7e]{8,2048}$/.test(v.trim())?undefined:"Paste the full key without spaces."});
const examples:Record<string,string>={openrouter:"openrouter/free",gemini:"gemini-3.1-flash-lite",groq:"",ollama:""};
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
    const menu:Choice[]=[{label:"$(add) Add a model",action:"add",detail:"OpenRouter, Google Gemini, Groq or local Ollama"}];
    if(routes.custom)for(const item of routes.items){
      const org=provider(item.provider);
      menu.push({label:item.id,description:org.name,action:item.id,
        detail:[org.authorized?item.status:"Allow for this project",item.keyCount?"Key "+(item.selected+1)+" of "+item.keyCount:"Local",
          item.retry?"Retry after "+new Date(item.retry).toLocaleTimeString():""].filter(Boolean).join(" · ")});
    }
    const picked=await choose(menu,"KYRO  /  Models in fallback order");
    if(!picked)return;
    const item=routes.items.find(m=>m.id===picked.action && routes.custom && picked!==menu[0]);
    let action="add";
    if(item){
      const cloud=item.provider!=="ollama",org=provider(item.provider);
      const actions:Choice[]=[];
      const add=(label:string,action:string)=>actions.push({label,action});
      if(cloud){
        add(org.authorized?"Revoke provider for this project":"Allow provider for this project",org.authorized?"revoke":"allow");
        if(org.authorized && item.enabled)add("Test selected key","test");
        if(item.keyCount>1)add("Select first key for routing","selectKey");
        if(org.authorized){
          add("Add backup key","addKey");
          add("Replace selected key","replace");
        }
        if(item.keyCount>1)add("Delete selected key","deleteKey");
      }
      if(org.authorized)add("Edit model ID","edit");
      add(item.enabled?"Disable model":"Enable model","toggle");
      const same=routes.items.filter(m=>m.provider===item.provider);
      if(same[0]!==item)add("Move model up","up");
      if(same.at(-1)!==item)add("Move model down","down");
      if(routes.items[0]?.provider!==item.provider)add("Move provider up","providerUp");
      if(routes.items.at(-1)?.provider!==item.provider)add("Move provider down","providerDown");
      add("Remove model and keys","remove");
      const option=await choose(actions,item.id+(cloud?"  /  Key "+(item.selected+1):""));
      if(!option)continue;
      action=option.action;
    }
    const org=item?provider(item.provider):await window.showQuickPick(routes.providers.map(p=>({...p,label:p.name,description:p.endpoint})),
      {title:"KYRO  /  Choose a provider",ignoreFocusOut:true});
    if(!org)continue;
    const id=item?.id;
    const permit=()=>org.id==="ollama" || confirm("Allow "+org.name+" for this folder?",
      workspace+"\n\nRequests may include source code and project context. Confirm free or unbilled access with tools and structured output. KYRO cannot verify billing.","Allow provider");
    if(action==="test"){
      const check=await window.withProgress({location:ProgressLocation.Notification,title:"KYRO · Testing key"},()=>engine.call<{message:string;ok:boolean}>(
        {type:"testKey",workspace,revision,provider:org.id,model:id,source:id,confirmed:true}));
      if(check.ok)void window.showInformationMessage(check.message);
      else void window.showWarningMessage(check.message);
      return;
    }
    if(action==="add" || action==="edit"){
      const model=await window.showInputBox({title:org.name+"  /  Model ID or model page URL",
        value:id ?? examples[org.id] ?? "",ignoreFocusOut:true,
        prompt:org.id==="openrouter"?"Use openrouter/free or an ID ending in :free.":"Enter the model ID. Keep the API key for the next step."});
      if(!model?.trim())continue;
      if(!await permit())continue;
      const needsKey=!item && org.id!=="ollama";
      const key=needsKey?await password(org.name+"  /  API key"):undefined;
      if(needsKey && !key)continue;
      await update({kind:action,model,confirmed:true,...(item?{id}:{provider:org.id}),...(key && {key})});
    }else if(action==="allow" || action==="revoke"){
      if(action==="allow" && !await permit())continue;
      await update({kind:action,provider:org.id});
    }else if(action==="addKey" || action==="replace"){
      const key=await password(org.name+"  /  "+picked.label);
      if(!key)continue;
      await update({kind:action,id,key});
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
