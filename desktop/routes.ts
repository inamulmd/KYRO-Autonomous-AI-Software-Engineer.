import {checkProvider} from "./provider-check.js";
import {z} from "zod";
import {ModelGateway,modelGateway,RoutingSession} from "../ai/model-gateway.js";
import {isFree,modelSchema} from "../ai/model-pool.js";
import {bindModelKeys,credential,ollamaCloudId,registry} from "../ai/providers.js";
import {contentDigest} from "../modes/agent/action-tracker.js";

const provider=z.enum(["openrouter","gemini","groq","ollama","ollama-cloud","openai","xai"]);
type Provider=z.infer<typeof provider>;
const key=z.string().trim().min(8).max(2048).regex(/^[\x21-\x7e]+$/);
const legacyEntry=z.strictObject({
  provider,id:z.string().min(1).max(160),key:key.optional(),enabled:z.boolean(),
});
const entry=legacyEntry.extend({extra:z.array(key).max(9).default([]),selected:z.number().int().min(0).default(0)})
  .refine(row=>row.selected<=row.extra.length && (row.key || !row.extra.length));
type Entry=z.infer<typeof entry>;
const shared=z.strictObject({
  version:z.literal(2),rows:z.array(entry).max(100),
  grants:z.record(z.string().regex(/^[a-f0-9]{64}$/),z.array(provider)),
});
type Grants=z.infer<typeof shared>["grants"];
function activeKey(row:Entry){return row.selected?row.extra[row.selected-1]:row.key;}
const config=z.strictObject({
  version:z.literal(1),workspace:z.string(),rows:z.array(entry).max(10),
});
export type Vault={
  list?:()=>Promise<string[]>;
  load:(scope:string)=>Promise<string|null>;
  save:(scope:string,value:string)=>Promise<void>;
};
export const modelTestOperation=z.strictObject({
  type:z.literal("testModel"),workspace:z.string(),revision:z.number().int(),
  provider,model:z.string().min(1).max(160),confirmed:z.literal(true),
});
export const keyTestOperation=z.strictObject({
  type:z.literal("testKey"),workspace:z.string(),revision:z.number().int(),
  provider:provider.exclude(["ollama"]),model:z.string().trim().min(1).max(500),
  source:z.string().min(1).max(160).optional(),key:key.optional(),confirmed:z.literal(true),
});
export const routeOperation=z.strictObject({
  type:z.literal("routes"),workspace:z.string(),revision:z.number().int(),
  change:z.discriminatedUnion("kind",[
    z.strictObject({kind:z.literal("add"),provider,model:z.string().trim().min(1).max(500),
      key:key.optional(),reuse:z.string().optional(),confirmed:z.literal(true)}),
    z.strictObject({kind:z.enum(["remove","toggle","up","down","providerUp","providerDown"]),id:z.string()}),
    z.strictObject({kind:z.literal("position"),id:z.string(),position:z.number().int().min(1).max(100)}),
    z.strictObject({kind:z.literal("edit"),id:z.string(),model:z.string().trim().min(1).max(500),
      key:key.optional(),confirmed:z.literal(true)}),
    z.strictObject({kind:z.enum(["replace","addKey"]),id:z.string(),key}),
    z.strictObject({kind:z.enum(["selectKey","deleteKey"]),id:z.string(),index:z.number().int().min(0)}),
    z.strictObject({kind:z.enum(["allow","revoke"]),provider}),
    z.strictObject({kind:z.literal("reset")}),
  ]),
});
type Change=z.infer<typeof routeOperation>["change"];

const links:Record<Provider,RegExp>={
  openrouter:/^openrouter\.ai\/([^/]+\/[^/]+)$/,
  openai:/^(?:platform\.openai\.com\/docs|developers\.openai\.com\/api\/docs|api\.openai\.com\/v1)\/models\/([^/]+)$/,
  xai:/^(?:docs\.(?:x\.ai|grok\.com)(?:\/developers)?|api\.(?:x\.ai|grok\.com)\/v1)\/models\/([^/]+)$/,
  groq:/^console\.groq\.com\/docs\/model\/([^/]+)$/,
  gemini:/^(?:ai\.google\.dev\/gemini-api\/docs\/models|aistudio\.google\.com\/docs\/models|generativelanguage\.googleapis\.com\/v1beta\/models)\/([^/]+)$/,
  ollama:/^ollama\.com\/library\/([^/]+)$/,
  "ollama-cloud":/^ollama\.com\/library\/([^/]+)$/,
};

export function modelId(company:Provider,value:string){
  let id=value;
  if (/^https?:/i.test(value)) {
    const url=new URL(value);
    const match=links[company].exec(url.host+url.pathname.replace(/\/$/,""));
    if (url.protocol!=="https:" || url.username || url.password || !match) throw Error("Use a model ID or an official model page for this provider.");
    id=match[1]!;
  }
  if((company==="openai" || company==="xai") && (!/^[a-z0-9][\w.:-]*$/i.test(id) || /^(?:sk|xai)-/i.test(id)))
    throw Error("Enter the API model ID here. Paste the key in the API key field.");
  if(company==="gemini") id=id.replace(/^models\//,"");
  if(company==="ollama-cloud"){
    const tag=ollamaCloudId(id);
    if(!/^[a-z0-9][a-z0-9_.-]*(?::[a-z0-9][a-z0-9_.-]*)?$/i.test(tag) || tag!==ollamaCloudId(tag))
      throw Error("Enter an Ollama Cloud model ID such as gemma4:31b.");
    id="ollama-cloud/"+tag;
  }
  const parsed=modelSchema.safeParse({id,provider:company,billing:"free",inputCost:0,outputCost:0});
  if (!parsed.success || !isFree(parsed.data) || id.includes("://") || /(?:^|[-:/])cloud(?:$|[-:/])/i.test(id) && company==="ollama") {
    throw Error(company==="openrouter" ? "Use openrouter/free or an OpenRouter model ID ending in :free." : "Enter a valid local or free model ID.");
  }
  return id;
}

function build(workspace:string,rows:Entry[],allowed:Provider[]){
  const secrets=rows.flatMap(row=>row.key?[row.key,...row.extra]:[]);
  const base=modelGateway().config;
  if (!rows.length) return modelGateway();
  const explicit=process.env.KYRO_MODEL_POOL ? JSON.parse(process.env.KYRO_MODEL_POOL) : {};
  const companies=[...new Set(rows.map(row=>row.provider))];
  const models=rows.map(({id,provider,enabled},priority)=>{
    if (modelId(provider,id)!==id || secrets.some(secret=>id.includes(secret))) throw Error("Invalid model ID.");
    const existing=base.models.find(m=>m.provider===provider && (m.id===id ||
      provider==="ollama-cloud" && ollamaCloudId(m.id)===ollamaCloudId(id)));
    if(existing && (!isFree(existing) || !existing.enabled)) throw Error("This model is restricted by your local configuration.");
    return {
      billing:"free" as const,inputCost:0,outputCost:0,tools:true,structured:true,
      tasks:["plan","code","review","debug","docs","inspect","chat"],...existing,
      id,provider,enabled,priority,
    };
  });
  const providerOptions=Object.fromEntries(companies.map((name,priority)=>{
    const inherited=base.providerOptions[name];
    const enabled=(!explicit.allowedProviders || base.allowedProviders.includes(name)) &&
      inherited?.enabled!==false && (!inherited?.workspaces || inherited.workspaces.includes(workspace)) &&
      (name==="ollama" || allowed.includes(name));
    return [name,{...inherited,enabled,priority,workspaces:[workspace],unbilled:true}];
  }));
  const slots=rows.reduce((total,row)=>total+(row.enabled ? 1+row.extra.length : 0),0);
  const gateway=new ModelGateway({
    ...base,models,allowedProviders:companies,providerOptions,profiles:{},strategy:"priority",
    maxAttempts:explicit.maxAttempts ?? Math.min(10,Math.max(base.maxAttempts,slots+1)),
  });
  if (new Set(rows.map(row=>row.id)).size!==rows.length) throw Error("Each model ID must be unique.");
  return gateway;
}

export class WorkspaceRoutes {
  private rows:Entry[]=[];
  private disposeKeys:(()=>void)[]=[];
  private workspace="";
  private scope="";
  private grants:Grants={};
  private snapshot:string|null=null;
  private revision=0;
  private custom=false;
  private blocked=false;
  gateway=modelGateway();
  constructor(private readonly vault?:Vault,readonly numberedModels=false){}

  private activate(rows:Entry[],gateway:ModelGateway,custom:boolean) {
    const cooldowns=new RoutingSession(this.gateway).cooldowns();
    this.clear();
    this.rows=rows;
    this.custom=custom;
    this.gateway=gateway;
    for(const [i,row] of rows.entries()) {
      if(row.key)this.disposeKeys.push(bindModelKeys(gateway.config.models[i]!,[row.key,...row.extra],row.selected));
    }
    new RoutingSession(gateway).restoreCooldowns(cooldowns);
    this.revision++;
  }

  clear(){
    for (const release of this.disposeKeys) release();
    this.disposeKeys=[];
    this.rows=[];
  }

  async open(workspace:string){
    this.workspace=workspace;
    this.scope=contentDigest(workspace);
    this.blocked=false;
    this.grants={};
    this.snapshot=null;
    try {
      if(!this.vault)return this.activate([],modelGateway(),false);
      let raw=await this.vault.load("shared");
      if(!raw){
        // Import the original per-folder files once. Each grant stays tied to its original folder.
        const scopes=await this.vault.list?.() ?? [this.scope];
        const rows:Entry[]=[];
        const imported:string[]=[];
        for(const scope of scopes){
          const old=await this.vault.load(scope);
          if(!old)continue;
          const previous=config.parse(JSON.parse(old));
          if(contentDigest(previous.workspace)!==scope)throw Error();
          this.grants[scope]=[...new Set(previous.rows.map(r=>r.provider))];
          for(const row of previous.rows){
            const match=rows.find(r=>r.id===row.id);
            if(!match)rows.push(row);
            else if(match.provider!==row.provider)throw Error();
            else if(row.key && !match.key)match.key=row.key;
            else if(row.key && row.key!==match.key && !match.extra.includes(row.key))match.extra.push(row.key);
          }
          imported.push(scope);
        }
        if(!imported.length)return this.activate([],modelGateway(),false);
        const merged=shared.parse({version:2,rows,grants:this.grants});
        build(workspace,merged.rows,this.grants[this.scope] ?? []);
        raw=JSON.stringify(merged);
        await this.vault.save("shared",raw);
        for(const scope of imported)await this.vault.save(scope,"");
      }
      const saved=shared.parse(JSON.parse(raw));
      this.snapshot=raw;
      this.grants=saved.grants;
      this.activate(saved.rows,build(workspace,saved.rows,this.grants[this.scope] ?? []),true);
    }catch{
      // Do not silently send data using a different route if settings cannot be read.
      this.activate([],modelGateway(),false);
      this.blocked=true;
    }
  }

  describe(){
    const gateway=this.gateway;
    const providers=provider.options.map(id=>{
      const company=registry.get(id)!;
      return {id,name:company.name,endpoint:company.endpoint,environment:!!credential(company),
        authorized:!this.custom || id==="ollama" || !!this.grants[this.scope]?.includes(id)};
    });
    const models=this.custom ? this.rows : gateway.config.models.filter(isFree);
    const items=models.map(({provider,id,enabled})=>{
      const model=gateway.config.models.find(m=>m.id===id)!;
      const saved=this.rows.find(m=>m.id===id);
      const quota=gateway.quotas.get(provider);
      const health=gateway.health.get(id);
      const retry=gateway.resetAt(model);
      const status=!enabled ? "Disabled" : !this.workspace || !gateway.eligible(model,this.workspace) ? "Unavailable" :
        retry>Date.now() ? "Cooling down" : health?.reason && health.cooldownUntil ? "Ready to retry" : health?.reason || (health?.successes ? "Working" : "Configured");
      return {id,provider,enabled,status,keyCount:saved?.key?1+saved.extra.length:0,selected:saved?.selected ?? 0,source:provider==="ollama"?"Local":saved?.key?"Saved key":"Environment",
        retry:retry>Date.now()?retry:0,tokens:quota?.tokensLeft,requests:quota?.requestsLeft};
    });
    return {providers,workspace:this.workspace,items:this.blocked?[]:items,revision:this.revision,custom:this.custom,blocked:this.blocked,
      autoProvider:gateway.config.autoProviderSwitch,autoModel:gateway.config.autoModelSwitch,
      recent:gateway.recent.slice(-12)};
  }

  get available(){return !this.blocked && (!this.custom || this.rows.length>0);}
  assertAvailable(){
    if(this.blocked)throw Error("Cannot read protected provider settings. Check your OS key store.");
    if(this.custom && !this.rows.some(row=>row.enabled))throw Error("No models enabled. Enable or add a model in Settings.");
  }

  async testModel(input:z.infer<typeof modelTestOperation>,signal:AbortSignal){
    if(!this.vault || this.blocked || !this.numberedModels)throw Error("Model checks require VS Code settings.");
    if(input.workspace!==this.workspace || input.revision!==this.revision ||
      (await this.vault.load("shared"))!==this.snapshot)throw Error("Settings changed. Reopen Models.");
    signal.throwIfAborted();
    const row=this.rows.find(r=>r.id===input.model && r.provider===input.provider);
    const model=this.gateway.config.models.find(m=>m.id===input.model && m.provider===input.provider);
    if(!row || !model || !this.gateway.eligible(model,this.workspace))throw Error("Enable and allow this model for the project first.");
    if(this.gateway.resetAt(model)>Date.now())throw Error("This model is cooling down. Wait for its retry time.");
    const secret=activeKey(row);
    if(row.provider!=="ollama" && !secret)throw Error("Save a key before testing this model.");
    const gateway=build(this.workspace,[{...row,key:secret,extra:[],selected:0}],[row.provider]);
    gateway.config.autoResume=false;
    const release=secret && bindModelKeys(gateway.config.models[0]!,[secret],0);
    try{
      const session=new RoutingSession(gateway);
      session.bindWorkspace(this.workspace);
      session.requestLimit=Math.min(session.requestLimit,4);
      const {checkCompatibility}=await import("./model-check.js");
      return await checkCompatibility(session,signal);
    }finally{if(release)release();}
  }

  async testKey(input:z.infer<typeof keyTestOperation>,signal:AbortSignal){
    if(!this.vault || this.blocked)throw Error("Protected storage is unavailable.");
    if(input.workspace!==this.workspace || input.revision!==this.revision ||
      (await this.vault.load("shared"))!==this.snapshot)throw Error("Settings changed. Reopen the project.");
    signal.throwIfAborted();
    const {provider:company,source}=input;
    const id=modelId(company,input.model);
    const saved=this.rows.find(row=>row.provider===company && row.id===source);
    if(source && (!saved || input.key))throw Error("Invalid credential selection.");
    if(this.rows.some(row=>row.provider===company) && !this.grants[this.scope]?.includes(company)){
      throw Error("Allow this provider for the project before testing.");
    }
    if(saved?.enabled===false || this.rows.some(r=>r.provider===company && r.id===id && !r.enabled))
      throw Error("Enable the model before testing.");
    const secret=input.key ?? (saved && activeKey(saved)) ?? credential(registry.get(company)!);
    if(!secret)throw Error("Enter an API key first.");
    // Apply local policy to the proposed model without activating or persisting it.
    const gateway=build(this.workspace,[{id,provider:company,enabled:true,key:secret,extra:[],selected:0}],[company]);
    const model=gateway.config.models[0]!;
    const release=bindModelKeys(model,[secret],0);
    try{
      if(this.gateway.localOnly || this.gateway.disabled.has(company) || !gateway.eligible(model,this.workspace))
        throw Error("Local routing policy blocks this provider.");
      return await checkProvider(company,id,secret,signal);
    }finally{release();}
  }

  async update(input:z.infer<typeof routeOperation>){
    if(!this.vault || this.blocked)throw Error("Protected storage is unavailable.");
    if(input.workspace!==this.workspace || input.revision!==this.revision)throw Error("Settings changed. Reopen Settings.");
    const change:Change=input.change;
    const rows=structuredClone(this.rows);
    const grants=structuredClone(this.grants);
    const allowed=grants[this.scope] ??= [];
    const grant=(name:Provider)=>{if(!allowed.includes(name))allowed.push(name);};
    function addKey(row:Entry,secret:string){
      if(row.provider==="ollama" || rows.some(r=>r.id.includes(secret)))throw Error("Invalid credential.");
      if(!row.key){row.key=secret;return;}
      if(row.key===secret || row.extra.includes(secret))throw Error("This key is already saved for that model.");
      if(row.extra.length>=9)throw Error("Up to ten keys per model.");
      row.extra.push(secret);
    }
    if(change.kind==="reset") rows.length=0;
    else if(change.kind==="allow")grant(change.provider);
    else if(change.kind==="revoke")grants[this.scope]=allowed.filter(name=>name!==change.provider);
    else if(change.kind==="add"){
      const {provider:company}=change;
      const id=modelId(company,change.model);
      const match=rows.find(r=>r.id===id);
      if(!match && rows.length>=100)throw Error("Up to 100 saved models.");
      if(change.reuse && change.key || company==="ollama" && (change.key || change.reuse))throw Error("Invalid key selection.");
      const source=rows.find(r=>r.provider===company && r.id===change.reuse);
      const secret=change.reuse ? source && activeKey(source) : change.key;
      if((change.reuse && !secret) || (!secret && company!=="ollama" && !credential(registry.get(company)!))) {
        throw Error("Provide an API key for this company.");
      }
      if(secret && (rows.some(r=>r.id.includes(secret)) || id.includes(secret))) throw Error("Keep API keys out of model IDs.");
      grant(company);
      if(match){
        if(match.provider!==company || !secret)throw Error("Choose a distinct model ID or add a new key for this model.");
        addKey(match,secret);
      }else{
        const last=this.numberedModels ? -1 : rows.findLastIndex(row=>row.provider===company);
        rows.splice(last<0?rows.length:last+1,0,entry.parse({id,provider:company,enabled:true,key:secret}));
      }
    }else{
      if(!("id" in change))throw Error("Unknown settings operation.");
      const index=rows.findIndex(row=>row.id===change.id);
      const row=rows[index];
      if(!row)throw Error("Model unavailable.");
      if(change.kind==="addKey" || change.kind==="replace" || change.kind==="edit"){
        if(change.kind==="edit"){
          const id=modelId(row.provider,change.model);
          if(rows.some(r=>r!==row && r.id===id))throw Error("That model ID is already saved.");
          row.id=id;
        }
        const secret=change.key;
        if(row.provider==="ollama" && secret)throw Error("Local models do not use API keys.");
        if(secret && (change.kind==="addKey" || !row.key))addKey(row,secret);
        else if(secret && row.key){
          const keys=[row.key,...row.extra];
          if(rows.some(r=>r.id.includes(secret)) || keys.some((k,i)=>i!==row.selected && k===secret))throw Error("Invalid or duplicate key.");
          keys[row.selected]=secret;
          row.key=keys[0]!;
          row.extra=keys.slice(1);
        }
        grant(row.provider);
      }else if(change.kind==="selectKey" || change.kind==="deleteKey"){
        if(!row.key || change.index>row.extra.length)throw Error("Unknown key.");
        if(change.kind==="selectKey")row.selected=change.index;
        else{
          if(!row.extra.length)throw Error("Remove the model to delete its last key.");
          const keys=[row.key,...row.extra];
          keys.splice(change.index,1);
          row.key=keys[0]!;
          row.extra=keys.slice(1);
          row.selected=row.selected===change.index?0:row.selected-Number(row.selected>change.index);
        }
      }
      else if(change.kind==="remove"){
        rows.splice(index,1);
        if(!rows.some(other=>other.provider===row.provider)){
          for(const scope of Object.keys(grants))grants[scope]=grants[scope]!.filter(p=>p!==row.provider);
        }
      }
      else if(change.kind==="toggle")row.enabled=!row.enabled;
      else if(change.kind==="position"){
        if(!this.numberedModels || change.position>rows.length)throw Error("Invalid model position.");
        // Keep the complete entry, including its key selection and grants, intact.
        rows.splice(index,1);
        rows.splice(change.position-1,0,row);
      }
      else if(change.kind==="providerUp" || change.kind==="providerDown"){
        const groups=[...new Set(rows.map(r=>r.provider))];
        const from=groups.indexOf(row.provider),to=from+(change.kind==="providerUp"?-1:1);
        if(!groups[to])throw Error("Provider already at this position.");
        groups.splice(from,1);groups.splice(to,0,row.provider);
        rows.sort((a,b)=>groups.indexOf(a.provider)-groups.indexOf(b.provider));
      }else{
        const to=index+(change.kind==="up"?-1:1);
        if(rows[to]?.provider!==row.provider)throw Error("Move a model within its provider.");
        rows.splice(index,1);rows.splice(to,0,row);
      }
    }
    const gateway=build(this.workspace,rows,grants[this.scope] ?? []);
    const custom=change.kind!=="reset";
    const data=JSON.stringify({version:2,grants,rows});
    if((await this.vault.load("shared"))!==this.snapshot)throw Error("Provider settings changed in another window. Reopen the project.");
    try {await this.vault.save("shared",custom?data:"");}
    catch {throw Error("Unable to save protected settings. Check the OS key store.");}
    this.snapshot=custom?data:null;
    this.grants=custom?grants:{};
    this.activate(rows,gateway,custom);
  }
}
