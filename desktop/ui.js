"use strict";
const $=id=>document.getElementById(id);
const icons={
  home:"M3 10 12 3l9 7v11h-7v-7h-4v7H3Z",
  folder:"M2 6a2 2 0 0 1 2-2h5l3 3h8a2 2 0 0 1 2 2v10H2ZM2 10h20",
  switch:"m8 9 4-4 4 4m-8 6 4 4 4-4",
  clock:"M3 12a9 9 0 1 0 9-9 10 10 0 0 0-8 4M3 3v5h5m4 0v5l4 2",
  layers:"m2 7 10-5 10 5-10 5ZM2 12l10 5 10-5M2 17l10 5 10-5",
  refresh:"M20 10a8 8 0 1 0-1 7m1-13v6h-6",
  settings:"M3 7h9m5 0h4M3 17h4m5 0h9M12 4h5v6h-5ZM7 14h5v6H7Z",
  spark:"M10 4q0 9 8 9-8 0-8 9 0-9-8-9 8 0 8-9Zm9-3v7m-3-3h6",
  close:"M5 5l14 14M19 5 5 19",plus:"M4 12h16M12 4v16",terminal:"M3 6l6 6-6 6m9 0h9",
  send:"M12 20V4M5 11l7-7 7 7",dot:"M12 6a6 6 0 1 0 .1 0",file:"M5 3h9l5 5v13H5Zm9 0v6h5M9 13h6m-6 4h4",
  diff:"M4 8h9m-5-4v8m4 5h9",back:"M20 12H4m7-7-7 7 7 7",
};
function el(tag,text,cls){
  const e=document.createElement(tag);
  if(text!==undefined)e.textContent=text;
  if(cls)e.className=cls;
  return e;
}
function draw(e,key){
  const ns="http://www.w3.org/2000/svg",svg=document.createElementNS(ns,"svg"),p=document.createElementNS(ns,"path");
  svg.setAttribute("viewBox","0 0 24 24");
  for (const [k,v] of Object.entries({d:icons[key],stroke:"currentColor","stroke-width":"1.7",fill:key==="dot"?"currentColor":"none","stroke-linejoin":"round","stroke-linecap":"round"}))p.setAttribute(k,v);
  svg.append(p);e.replaceChildren(svg);return e;
}
function icon(key){return draw(el("i"),key);}
function decorate(node){node.querySelectorAll("[data-icon]").forEach(e=>draw(e,e.dataset.icon));}
decorate(document);
let state={},busy=false,dirty=false,last="",errorTimer,mode="",timer,pendingEdit;
const call=(type,params={})=>window.kyro({type,...params});
function fail(error){
  $("error").textContent=error.message || "Operation failed";
  $("error").hidden=false;
  clearTimeout(errorTimer);errorTimer=setTimeout(()=>$("error").hidden=true,6500);
}
function click(fn){return async()=>{try{await fn();}catch(e){fail(e);}};}
function button(label,fn,cls){
  const b=el("button",label,cls);b.type="button";b.onclick=click(fn);return b;
}
let previewObserver;
function pane(title,key,selected=""){
  if(mode==="site"){
    previewObserver?.disconnect();
    previewObserver=undefined;
    void call("siteStop").catch(fail);
  }
  mode=selected;
  const accept=$("activity").querySelector(".primary");
  if(accept)accept.disabled=!!state.approval && mode!=="approval" || !!state.draft && mode!=="plan";
  for(const id of ["overview","history","memory","settings"])$(id).classList.toggle("active",id===selected);
  draw($("tabIcon"),key);$("tab").textContent=title;$("tools").replaceChildren();
  const main=$("content");main.replaceChildren();main.scrollTop=0;
  return main;
}
function sheet(title,key,selected){
  const box=el("div",undefined,"sheet");pane(title,key,selected).append(box);return box;
}
function leave(){
  if(dirty && !confirm("Discard unsaved editor changes?"))return false;
  dirty=false;return true;
}
let chat,writing=Promise.resolve();
function chatPicker(){
  $("chats").hidden=!chat || chat.blocked;
  if(!chat || chat.blocked)return;
  $("threads").replaceChildren(...chat.choices.map(c=>new Option(c.title,c.id)));
  $("threads").value=chat.id;
}
function remember(change){
  if(!chat || chat.blocked)return;
  const {workspace,id}=chat;
  const write=writing.then(()=>call("chat",{workspace,id,change})).then(next=>{
    if(chat?.workspace!==workspace || chat?.id!==id)return;
    chat=next;
    chatPicker();
  });
  writing=write.catch(error=>fail(error));
  return write;
}
async function switchChat(change){
  if(!chat || state.active || state.draft || state.planning || busy)return;
  busy=true;enabled();
  try{
    await writing;
    await remember(change);
    $("goal").value="";$("usage").textContent="";$("intent").value="auto";
    refreshModels(state);
    greeting();
    $("activity").replaceChildren();
  }finally{busy=false;enabled();chatPicker();}
  $("goal").focus();
}
function message(body,user=false,notice=false,save=true){
  const box=el("div",undefined,"entry"+(user?" user":""));
  if(notice)box.classList.add("notice");
  const heading=el("h3",user?"You":"KYRO");
  if(!user)heading.prepend(icon("spark"));
  box.append(heading,el("div",body));$("messages").append(box);
  if(save)remember({kind:"append",role:user?"user":notice?"notice":"assistant",text:body});
  const log=$("messages");
  log.scrollTop=log.scrollHeight;
  if(!user && box.offsetHeight>log.clientHeight-32)box.scrollIntoView({block:"start"});
}
function greeting(){
  $("messages").replaceChildren();
  if(chat?.lines.length){
    for(const m of chat.lines)message(m.text,m.role==="user",m.role==="notice",false);
    return;
  }
  if(chat?.blocked)message("Chat history could not be opened. Messages in this session will not be saved.",false,true,false);
  message(state.root ? "Ask about "+state.name+" or describe a feature to build. I can explain the project or draft a plan for your review." :
    "Open a project to get started. I'll help plan the work, propose edits and run your checks.",false,false,false);
}
function welcome(){
  if(!leave())return;
  const box=pane("Overview","home","overview");
  box.append($("welcome").content.cloneNode(true));decorate(box);
  const action=$("cta");
  if(state.root){
    box.querySelector("h1").textContent=state.name;
    box.querySelector("p").textContent="Browse the explorer or describe a feature in the Agent panel to start a plan.";
    action.replaceChildren(icon("spark"),"Request a feature");
    action.onclick=()=>{$("intent").value="plan";enabled();$("goal").focus();};
    $("tools").append(button("Run website",()=>reviewWebsite("Run website"),"outline"));
  }else action.onclick=pick;
}
async function reviewWebsite(goal){
  if(busy || state.active || state.planning || state.draft)throw Error("Finish the current task before starting a website.");
  if(!leave())return;
  message(goal,true);
  $("goal").value="";
  if(mode==="site")welcome();
  try{
    const review=await call("siteReview");
    const box=sheet("Run website","terminal","site");
    box.append(el("h2","Run "+state.name+"?"),el("p",state.root),el("p",review.detail));
    const cancel=button("Cancel",()=>{welcome();message("Website launch cancelled.");},"outline");
    const run=button("Approve and run",async()=>{
      if(mode!=="site" || !box.isConnected)return;
      run.disabled=cancel.disabled=true;
      busy=true;enabled();
      $("status").textContent="Starting website...";
      try{
        const {origin}=await call("siteStart",{nonce:review.nonce});
        if(!box.isConnected)return;
        $("tab").textContent="Live preview";
        $("tools").append(button("Reload",()=>call("siteReload"),"outline"),button("Stop",()=>{
          welcome();message("Website stopped.");
        },"outline"));
        previewObserver=new ResizeObserver(()=>{void call("siteSize").catch(fail);});
        previewObserver.observe($("content"));
        box.replaceChildren(el("p","Website preview"));
        message("Running at "+origin+". Use Reload to refresh. Leaving the preview stops the server.");
      }catch(err){
        if(box.isConnected){welcome();message(err.message,false,true);}
      }finally{busy=false;enabled();}
    },"primary");
    const row=el("div",undefined,"row");
    row.append(run,cancel);box.append(row);
    message("Review the local website launch in the center pane.");
  }catch(err){message(err.message,false,true);}
}
async function tree(dir=""){
  const entries=await call("tree",{dir}),list=$("tree");
  list.replaceChildren();
  if(dir){
    const up=button(dir,()=>tree(dir.split("/").slice(0,-1).join("/")),"folder");
    up.prepend(icon("back"));list.append(up);
  }
  for(const line of entries){
    const folder=line.endsWith("/"),name=line.replace(/\/$/,""),file=dir?dir+"/"+name:name;
    const b=button("",()=>folder?tree(file):edit(file),folder?"folder":"");
    b.append(icon(folder?"folder":"file"),el("span",name,"clip"));b.title=file;
    list.append(b);
  }
  if(!entries.length)list.append(el("p","No visible files"));
}
async function edit(file,buffer){
  if(!leave())return;
  const {body,hash}=await call("read",{file});
  const main=pane(file,"file");
  const area=el("textarea"),nums=el("pre"),editor=el("div",undefined,"editor");
  area.id="editor";nums.id="numbers";area.spellcheck=false;area.value=buffer ?? body;
  area.setAttribute("aria-label","Code editor");
  const update=()=>{
    dirty=area.value!==body.replace(/\r\n/g,"\n");
    area.readOnly=!!state.active || !!state.planning || !!state.draft;
    nums.textContent=Array.from({length:area.value.split("\n").length},(_,i)=>i+1).join("\n");
    save.disabled=!dirty || !!state.draft || area.readOnly;
  };
  const save=button("Review save",async()=>{
    const value=body.includes("\r\n")?area.value.replace(/\n/g,"\r\n"):area.value;
    await perform("save",{file,hash,body:value});
  },"outline");
  area.oninput=update;area.onscroll=()=>nums.scrollTop=area.scrollTop;
  area.onkeydown=e=>{if(e.ctrlKey && e.key==="s"){e.preventDefault();save.click();}};
  update();editor.append(nums,area);main.append(editor);
  if(/\.html?$/i.test(file)){
    let preview;
    const toggle=button("Preview",()=>{
      if(preview){preview.remove();preview=null;editor.hidden=false;toggle.textContent="Preview";return;}
      preview=el("iframe");preview.setAttribute("sandbox","");
      preview.title="Static HTML preview";
      preview.srcdoc='<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; img-src data:; style-src \'unsafe-inline\'; base-uri \'none\'; form-action \'none\'">'+area.value;
      editor.hidden=true;main.append(preview);toggle.textContent="Code";
    });
    $("tools").append(toggle);
  }
  $("tools").append(save);
}
function diffView(text){
  const view=el("pre",undefined,"diff");
  for(const line of text.split("\n")){
    const cls=line.startsWith("@@")?"mark":line.startsWith("+")?"add":line.startsWith("-")?"del":"";
    view.append(el("div",line,cls));
  }
  return view;
}
function diff(text,title){
  pane(title,"diff").append(diffView(text));
}
function steps(box,items){
  for(const step of items){
    const row=el("div",undefined,"item");
    const detail=el("span",step.description);
    const blocked=step.dependencies?.filter(id=>items.some(s=>s.id===id && s.status!=="completed")) || [];
    const note=step.status==="skipped" && blocked.length?"Waiting on "+blocked.join(", ")+". This step did not run.":
      step.error || step.result;
    if(note)detail.append(el("small",note.slice(0,400),step.status==="failed"?"step-note bad":"step-note"));
    row.append(el("b",step.id,step.status==="completed"?"good":step.status==="failed"?"bad":""),detail);
    if(step.status!=="pending")row.append(el("small",step.status));
    box.append(row);
  }
}
function plan(draft){
  const box=sheet("Proposed plan","layers","plan"),spec=draft.spec;
  box.append(el("div","REVISION "+spec.revision,"eyebrow"),el("h2",spec.product),el("p",spec.design),
    el("h3","Acceptance checks"));
  if(draft.interfaceGap){
    const label=draft.interfaceGap;
    const note=el("div",undefined,"check");
    note.append(icon("terminal"),el("span","Check the "+label+" plan. It may be missing a runnable entry point or a test of the user interface."));
    box.insertBefore(note,box.lastChild);
    const revise=button("Include a runnable "+label,()=>perform("revise",{id:draft.id,
      feedback:"Include a runnable "+label+" entry point, how to launch it and an end-to-end acceptance check. Keep existing features and compatible files."}),"outline");
    box.insertBefore(revise,box.lastChild);
  }
  for(const r of spec.requirements)box.append(el("p",r.id+" · "+r.description+"\n"+r.acceptance));
  box.append(el("h3","Implementation"));
  if(spec.reuse?.length)box.append(el("p","KYRO will verify and reuse these files if unchanged.\n"+
    spec.reuse.map(f=>f.path).join(", "),"good"));
  for(const t of spec.tasks)box.append(el("div",t.id+" · "+t.description,"item"),el("p",t.files.join(", ")+" · "+t.requirements.join(", ")+(t.dependencies.length?" · after "+t.dependencies.join(", "):"")));
  box.append(el("h3","Verification"));steps(box,draft.steps.filter(s=>["TESTS","CHECK"].includes(s.id)));
}
function metrics(box,report){
  const group=el("div",undefined,"metrics");
  for(const [value,label] of [[report.requests,"Requests"],[report.tokens,"Reported tokens"],["$"+(report.cost/1e6).toFixed(4),"Estimated cost"]]){
    const item=el("div");item.append(el("strong",value),el("small",label));group.append(item);
  }
  box.append(group);
}
async function result(id){
  if(!leave())return;
  const data=await call("result",{id});
  const box=sheet("Task report","clock");
  const failed=data.steps.find(s=>s.status==="failed");
  const verification=data.steps.find(s=>s.id==="CHECK");
  box.append(el("div",data.status,"eyebrow"),el("h2","Execution report"));
  if(failed || verification){
    const step=failed || verification;
    const last=data.failures.at(-1);
    const collision=step.error?.startsWith("create_file: already exists: ");
    const failure=collision?"The file already exists. KYRO left it untouched. Review a retry to compare changes.":
      last?last.model+" reported "+last.reason+(last.httpStatus?" (HTTP "+last.httpStatus+")":"")+".":step.error || "Step failed.";
    const report=el("div",failed?failed.id+" failed. "+failure:step.result || step.error || step.status,
      "check "+(step.status==="completed"?"good":"bad"));
    report.prepend(icon("terminal"));box.append(report);
  }
  if(data.failures.length){
    const last=data.failures.at(-1);
    if(last.reason==="invalid-output"){
      box.append(el("p",outputProblem(last)));
    }
    box.append(el("h3","Model failures"));
    for(const event of data.failures)box.append(el("p",routeLabel(event)+" \u00b7 "+failureDetail(event),"route-event"));
  }
  if(data.retryable){
    box.append(el("p",data.verified?.length?
      "Continue from verified work. KYRO will check these files again and request approval for new changes and commands.\n"+data.verified.join(", "):
      "No files changed and no commands ran. Review the saved plan to try again. Each new change requires your approval."));
    const retry=button("Review retry",async()=>{
      if(!box.isConnected || busy)return;
      seenEvents=0;
      await perform("retry",{id,model:$("model").value});
    },"primary");
    retry.disabled=!!(state.active || state.planning || state.draft);
    box.append(retry);
  }
  if(data.fixable){
    box.append(el("p","Request an implementation fix using the failed checks. KYRO will keep the approved tests unchanged."));
    const fix=button("Plan a fix",()=>perform("fix",{id,model:$("model").value}),"primary");
    fix.disabled=!!(state.active || state.planning || state.draft);
    box.append(fix);
  }
  metrics(box,data);
  if(data.files?.length){
    box.append(el("h3","Changed files"));
    for(const {file,status,blocked} of data.files){
      const b=button("",async()=>{
        diff(await call("diff",{id,file}),file);
        $("tools").append(button("Back to report",()=>result(id),"outline"));
      },"item");
      b.disabled=blocked;b.append(el("b",status),el("span",file),el("small",blocked?"Conflict":"View diff"));box.append(b);
    }
  }
  box.append(el("h3","Execution"));steps(box,data.steps);
  box.append(el("h3","Evidence"),el("pre",data.detail));
}
async function history(){
  if(!leave())return;
  const items=await call("history"),box=sheet("Task history","clock","history");
  box.append(el("h2","Recent tasks"),el("p","This workspace · Recent local activity"));
  if(!items.length)box.append(el("p","No tasks recorded here yet."));
  for(const t of items){
    const row=button("",()=>result(t.id),"item");
    row.append(el("b",t.status),el("span",t.goal.slice(0,140)),el("small",new Date(t.updated).toLocaleDateString()));box.append(row);
  }
}
async function memory(){
  if(!leave())return;
  const items=await call("memory"),box=sheet("Project memory","layers","memory");
  box.append(el("h2","Project memory"),el("p","Active local references for this workspace."));
  if(!items.length)box.append(el("p","No active notes. Add one from the KYRO CLI."));
  for(const item of items)box.append(el("h3",item.kind),el("p",item.text));
}
let seenEvents=0;
function requestType(goal){
  if($("intent").value!=="auto")return $("intent").value;
  const text=goal.replace(/^(?:(?:please|hey+|hi+|hello+|kyro)[ ,]+)+/i,"").replace(/^(?:can|could|would|will) you (?:please )?/i,"");
  if(/^(?:run|start|launch|preview|open|serve|show)(?: me)? (?:(?:the|this|my|our|current) )?(?:site|web ?app|web ?site|vite(?: dev server)?|dev server|project|app)(?: (?:here|locally|in kyro|on localhost))?[.!?]*$/i.test(text))return "site";
  if(/^(?:build|create|implement|add|fix|change|update|write|make|refactor|remove|delete|install|run|plan|design|improve|replace)\b/i.test(text))return "plan";
  return /^(?:what|why|how|where|who|which|when|is|are|do|does|did|can|could|should|would|explain|describe|summari[sz]e|tell|show|read|inspect|check|review|list|analy[sz]e|understand|help|hello+|hi+|hey+)\b/i.test(text) ||
    /^(?:project|repo|folder|file|directory) (?:structure|overview|tree|layout)\b/i.test(text) || /\?$/.test(text) ? "ask":"plan";
}
function issueText(reason){
  const pause=state.events?.at(-1);
  if(reason?.startsWith("Routing paused") && pause?.event==="paused"){
    const cause=pause.reason==="timeout"?(pause.model || "The model")+" timed out.":"Routing paused ("+pause.reason+").";
    const failure=state.events.at(-2);
    const evidence=failure?.event==="failure" && failure.model===pause.model ? failureDetail(failure,false) : "";
    const detail=evidence?" "+evidence+".":"";
    const pinned=$("model").value;
    const when=pause.retryAt?(pinned?" Retry after ":" Auto can retry from ")+new Date(pause.retryAt).toLocaleString()+".":" Check model access and quota in Settings.";
    if(!pinned)return cause+detail+when;
    const other=state.models.some(m=>m.id!==pinned);
    return cause+detail+when+" This chat is pinned to "+pinned+"."+(other?" Use Auto to allow fallback.":"");
  }
  const detail={
    configuration:"Check the model ID and provider settings (configuration). Plans require structured output and tools.",
    authentication:"The provider rejected the API key. Update it in Settings under Providers & models.",
    denied:"The provider denied access. Check the model permissions for this account.",
    budget:"The provider reported a billing limit. Check your free quota.",
    "invalid-output":"The model returned an unusable response. Try another eligible model.",
    unsupported:"This model could not handle the request. Choose another model in Settings.",
  };
  const prefix=pause?.event==="failure" && pause.model ? pause.model+" failed. " : "";
  return Object.hasOwn(detail,reason)?prefix+detail[reason]:reason || "The request failed. Try again.";
}
function outputProblem(event){
  return ({
    "missing-tool":"The model did not provide a required tool call.",
    "invalid-tool":"The proposed tool, arguments or file destination failed validation.",
    "repeated-tool":"The model reused a tool call ID.",
    "output-limit":"The model reached its output token limit. Try Auto or split the task.",
    "incomplete":"The response ended before KYRO received a complete result.",
    "response-format":"KYRO could not parse the provider response.",
    "invalid-json":"The model returned invalid JSON.",
    "schema-mismatch":"The response did not match the required fields or types.",
    "plan-constraints":"The plan failed checks for files, requirements or dependencies.",
    "tool-history":"Gemini rejected the previous tool call history. Review verified files before retrying.",
    "blocked":"The provider filtered the model response.",
  })[event.outputIssue] || "KYRO could not use the model response.";
}
function failureDetail(event,includeReason=true){
  const duration=event.elapsedMs===undefined?"":event.elapsedMs<1000?event.elapsedMs+" ms":(event.elapsedMs/1000).toFixed(1)+" s";
  const source=event.localTimeout?"KYRO time limit":event.httpStatus?"HTTP "+event.httpStatus:"";
  return [includeReason && event.reason,event.outputIssue,source,duration].filter(Boolean).join(" \u00b7 ");
}
function routeLabel(event){
  return event.model+(event.keySlot?" \u00b7 Key "+event.keySlot:"");
}
function showRouting(s){
  const events=s.events || [];
  for(let i=seenEvents;i<events.length;i++){
    const e=events[i];
    if(e.event==="retry" && e.reason==="compact-plan"){
      message("The response was cut short. Asking "+e.model+" for a shorter, complete plan.");
    }else if(e.event==="retry" && e.reason==="local-schema-validation"){
      message(e.model+" rejected the plan format. Retrying once with local JSON validation.");
    }else if(e.event==="retry"){
      message(outputProblem(events[i-1] || {})+" Asking "+e.model+" for a fresh tool call.");
    }else if(e.event==="switch" && e.model===e.from && e.keySlot){
      message("Trying Key "+e.keySlot+" on "+e.model+" after "+e.reason+".");
    }else if(e.event==="switch")message("Switched from "+e.from+" to "+e.model+" ("+e.provider+") after "+e.reason+".");
    if(e.event==="paused")$("status").textContent="Routing paused ("+e.reason+")";
    if(e.event==="selected" || e.event==="switch")$("usage").textContent=e.provider+" / "+routeLabel(e);
  }
  seenEvents=Math.max(events.length,seenEvents);
}
function refreshModels(s){
  $("model").replaceChildren(new Option("Auto \u00b7 Free models",""));
  for(const model of s.models)$("model").add(new Option(model.id,model.id));
  $("model").title="Auto uses your fallback order. Selecting one model pins the task to it.";
  if(chat?.model){
    if(!s.models.some(m=>m.id===chat.model)){
      const unavailable=new Option(chat.model+" (unavailable)",chat.model);
      unavailable.disabled=true;$("model").add(unavailable);
    }
    $("model").value=chat.model;
  }
  const access=s.routes?.providers.filter(p=>!p.authorized && s.routes.items.some(m=>m.provider===p.id)) ?? [];
  $("access").hidden=!access.length;
  $("access").textContent="Review saved providers for "+s.name;
  $("access").onclick=settings;
  const hint=()=>{
    $("unpin").hidden=!$("model").value || !s.models.some(m=>m.id!==$("model").value);
    document.querySelector(".hint span").textContent=$("model").value?
      "Pinned \u00b7 Only this model and its keys":"Review required before changes run";
  };
  hint();
  $("model").onchange=()=>{hint();remember({kind:"model",model:$("model").value});};
  $("unpin").onclick=()=>{
    $("model").value="";
    $("model").onchange();
    $("goal").focus();
  };
}
function routingSettings(box){
  const data=state.routes;
  const head=el("div",undefined,"provider-head");
  head.append(el("h2","Providers & models"),el("span","Free only","badge"));
  box.append(head);
  if(!state.root){
    box.append(el("p","Open a project to configure its models and API keys."),button("Open folder",async()=>{
      await pick();if(state.root)settings();
    },"primary"));
    return;
  }
  if(!data || data.blocked){
    box.append(el("p","Cannot read protected settings. Check your OS key store. Model requests are blocked."));
    return;
  }
  const locked=!!(state.active || state.planning || state.draft);
  const editable=!locked && data.custom;
  const providers=new Map(data.providers.map(p=>[p.id,p]));
  const groups=[...new Set(data.items.map(m=>m.provider))];
  const note=el("p","Models, keys and fallback order are shared across projects on this computer. Allow cloud providers separately for each project. On a timeout or overload, Auto tries other keys for this model, then other models here, then another provider. A shared quota skips the provider.","route-description");
  box.append(note);
  if(!data.autoProvider || !data.autoModel)box.append(el("p","Model or provider switching is restricted by KYRO_MODEL_POOL.","bad"));
  if(locked)box.append(el("p","Finish or discard this task to change providers."));
  const toolbar=el("div",undefined,"provider-head");
  const title=el("span",data.custom?"Fallback order":"Environment defaults","section-title");
  const add=button("+ Add model",()=>form(),"primary");
  add.disabled=locked || data.custom && data.items.length>=100;
  toolbar.append(title,add);
  const editor=el("div");
  box.append(toolbar,editor);
  let saving=false;
  async function change(action){
    if(saving || locked)return;
    saving=true;
    try{
      const s=await call("routes",{workspace:data.workspace,revision:data.revision,change:action});
      if(state.root!==s.root)return;
      if(action.kind==="edit" && chat?.model===action.id){
        const next=s.routes.items[data.items.findIndex(item=>item.id===action.id)];
        if(next && next.id!==action.id)await remember({kind:"model",model:next.id}).catch(()=>{});
      }
      state=s;seenEvents=0;refreshModels(s);
      if(mode==="settings")settings();
      $("status").textContent="Provider settings saved";
    }finally{saving=false;}
  }
  function control(label,symbol,action,disabled=false){
    const b=button(symbol,()=>change(action),"mini");
    b.title=label;b.setAttribute("aria-label",label);b.disabled=disabled;
    return b;
  }
  for(const [index,company] of groups.entries()){
    const models=data.items.filter(m=>m.provider===company);
    const card=el("section",undefined,"provider-card");
    const heading=el("div",undefined,"provider-name");
    heading.append(el("b",String(index+1).padStart(2,"0")),el("strong",providers.get(company)?.name || company));
    if(editable && company!=="ollama"){
      const authorized=providers.get(company).authorized;
      const access=button(authorized?"Revoke for project":"Allow for project",()=>change({kind:authorized?"revoke":"allow",provider:company}),"mini access");
      access.title=(authorized?"Stop sharing ":"Allow "+providers.get(company).name+" to receive prompts and project context for ")+state.name;
      heading.append(access);
    }
    if(editable)heading.append(
      control("Move "+company+" up","\u2191",{kind:"providerUp",id:models[0].id},!index),
      control("Move "+company+" down","\u2193",{kind:"providerDown",id:models[0].id},index===groups.length-1));
    card.append(heading);
    for(const [position,m] of models.entries()){
      const line=el("div",undefined,"model-entry");
      const copy=el("div");
      const id=el("div",m.id,"model-id");id.title=m.id;
      const status=el("small",m.status,["Configured","Working"].includes(m.status)?"good":"");
      copy.append(id,status,el("small"," \u00b7 "+m.source));
      if(m.retry){
        const retry=el("small"," \u00b7 Retry "+new Date(m.retry).toLocaleString());
        copy.append(retry);
        const remaining=m.retry-Date.now();
        if(remaining<2147483647)setTimeout(()=>{
          if(!copy.isConnected || Date.now()<m.retry)return;
          retry.remove();
          if(status.textContent==="Cooling down")status.textContent="Ready to retry";
        },Math.max(0,remaining)+50);
      }
      line.append(copy);
      if(editable){
        const actions=el("div",undefined,"route-controls");
        if(models.length>1)actions.append(
          control("Move "+m.id+" up","\u2191",{kind:"up",id:m.id},!position),
          control("Move "+m.id+" down","\u2193",{kind:"down",id:m.id},position===models.length-1));
        if(company!=="ollama"){
          if(m.keyCount>1){
            const choose=el("select",undefined,"key-picker");
            choose.setAttribute("aria-label","Preferred key for "+m.id);
            choose.title="Try this key first for new requests";
            for(let i=0;i<m.keyCount;i++)choose.add(new Option("Key "+(i+1),String(i)));
            choose.value=String(m.selected);
            choose.onchange=click(async()=>{
              try{await change({kind:"selectKey",id:m.id,index:Number(choose.value)});}
              catch(error){choose.value=String(m.selected);throw error;}
            });
            actions.append(choose,button("Delete key",()=>{
              if(confirm("Delete Key "+(m.selected+1)+" for "+m.id+" across all projects?"))return change({kind:"deleteKey",id:m.id,index:m.selected});
            },"mini"));
          }
          if(m.keyCount && m.keyCount<10)actions.append(button("+ Key",()=>form(m,true),"mini"));
        }
        actions.append(button("Edit",()=>form(m),"mini"));
        actions.append(control((m.enabled?"Disable ":"Enable ")+m.id,m.enabled?"Disable":"Enable",{kind:"toggle",id:m.id}));
        const remove=button("\u00d7",()=>{if(confirm("Remove "+m.id+" and all its keys from every project?"))return change({kind:"remove",id:m.id});},"mini");
        remove.title="Remove "+m.id;remove.setAttribute("aria-label",remove.title);actions.append(remove);
        line.append(actions);
      }
      card.append(line);
    }
    const {tokens,requests}=models[0];
    if(tokens!==undefined || requests!==undefined)card.append(el("small","Last reported remaining quota \u00b7 "+
      [tokens!==undefined?tokens+" tokens":"",requests!==undefined?requests+" requests":""].filter(Boolean).join(" / "),"quota"));
    box.append(card);
  }
  if(!groups.length)box.append(el("p","No models configured. Add a free model to start."));
  if(editable)box.append(button("Restore environment defaults",()=>{
    if(confirm("Delete saved providers and keys for ALL projects and return to environment defaults?"))return change({kind:"reset"});
  },"reset-routes"));
  if(data.recent.length){
    box.append(el("h3","Recent routing"));
    for(const e of data.recent){
      const detail=e.event==="failure"?failureDetail(e):e.reason;
      box.append(el("p",[e.event,routeLabel(e),detail].filter(Boolean).join(" \u00b7 "),"route-event"));
    }
  }
  function form(previous,additional=false){
    const editing=!!previous && !additional;
    const slot=editing && previous.keyCount ? "Key "+(previous.selected+1) : "environment key";
    const panel=el("form",undefined,"provider-form");
    const result=el("div",undefined,"key-result");
    result.setAttribute("role","status");result.hidden=true;
    const test=button("Test key",()=>checkKey(),"key-test");
    const select=el("select"),model=el("input"),key=el("input"),source=el("select");
    const terms=el("input"),label=el("label",undefined,"consent"),info=el("div",undefined,"endpoint");
    const links=el("div",undefined,"provider-links"),hint=el("small");
    const submit=el("button",additional?"Add key":editing?"Save changes":"Save model","primary");
    const error=el("div",undefined,"provider-error");
    error.setAttribute("role","alert");error.hidden=true;
    const geminiId="gemini-3.1-flash-lite";
    function problem(text,control){
      error.textContent=text;error.hidden=false;
      if(control){
        control.setAttribute("aria-invalid","true");
        control.focus({preventScroll:true});
      }
      error.scrollIntoView({block:"nearest"});
    }
    function clearError(){
      error.hidden=true;error.textContent="";result.hidden=true;result.textContent="";
      model.removeAttribute("aria-invalid");key.removeAttribute("aria-invalid");terms.removeAttribute("aria-invalid");
    }
    model.oninput=key.oninput=terms.onchange=clearError;
    function field(text,control){
      const e=el("label",text,"route-field");control.setAttribute("aria-label",text);
      e.append(control);return e;
    }
    for(const p of data.providers)select.add(new Option(p.name,p.id));
    select.value=previous?.provider || "openrouter";
    model.autocomplete="off";model.spellcheck=false;model.required=true;model.maxLength=500;
    key.type="password";key.autocomplete="new-password";key.spellcheck=false;key.maxLength=2048;
    key.placeholder=editing?"Leave blank to keep "+slot:"Paste your API key";key.minLength=8;
    terms.type="checkbox";terms.required=true;
    const consent=el("span");
    label.append(terms,consent);
    const modelField=field("Model ID or model page link",model),sourceField=field("Credential",source),keyField=field("API key",key);
    function credential(){
      clearError();key.value="";
      keyField.hidden=source.value!=="new" || select.value==="ollama";
      key.required=!keyField.hidden && !editing;
    }
    function update(){
      const company=select.value,local=company==="ollama",provider=providers.get(company);
      terms.checked=editing && provider.authorized;
      test.hidden=local;
      info.textContent=provider.endpoint;
      const hosted=company==="ollama-cloud";
      consent.textContent="I authorize this provider for "+state.name+" and confirm unbilled access with tool calls"+(hosted?".":" and structured output.");
      const suggested=hosted?"gemma4:31b":company==="gemini"?geminiId:company==="openrouter"?"openrouter/free":"";
      const alreadySaved=data.custom && data.items.some(item=>item.id===(hosted?"ollama-cloud/":"")+suggested);
      model.value=(hosted?previous?.id.replace(/^ollama-cloud\//,""):previous?.id) || (alreadySaved?"":suggested);
      model.placeholder=local?"Installed Ollama model tag":"Paste an exact model ID or official page link";
      hint.textContent=company==="openrouter"?"Use openrouter/free or a model ending in :free.":local?
        "Use an installed local model with tool support.":"Use a free, unbilled account. Billing cannot be verified automatically.";
      if(company==="openai" || company==="xai")hint.textContent="Choose a Chat Completions model with tools. API charges may apply. Confirm unbilled access before use.";
      if(hosted)hint.textContent="Enter a cloud model ID such as gemma4:31b. KYRO validates plan JSON locally. No local Ollama server needed.";
      if(company==="gemini"){
        hint.textContent="Use the model ID from Google AI Studio. The API key name stays in AI Studio. Confirm free access for your account.";
        if(!previous && !alreadySaved)hint.append(button("Use "+geminiId,()=>{
          model.value=geminiId;clearError();model.focus();
        },"suggest-model"));
      }
      const resource=(name,type)=>button(name+" \u2197",()=>call("resource",{name:company+"."+type}),"mini");
      links.replaceChildren(resource("Browse models","models"));
      if(!local)links.append(resource("Get API key","keys"));
      source.replaceChildren(new Option("Enter a new key","new"));
      if(!previous){
        if(provider.environment)source.add(new Option("Use the environment key","env"));
        for(const row of data.items.filter(r=>r.provider===company && r.source==="Saved key")){
          source.add(new Option("Reuse key from "+row.id,"reuse:"+row.id));
        }
      }
      sourceField.hidden=local || source.length===1;
      credential();
    }
    select.onchange=update;source.onchange=credential;update();
    select.disabled=!!previous;model.disabled=additional;
    const controls=el("div",undefined,"route-controls");
    controls.append(test,button("Cancel",()=>{key.value="";editor.replaceChildren();}),submit);
    if(editing){
      panel.append(el("strong","Edit "+providers.get(previous.provider).name+(previous.provider==="ollama"?"":" \u00b7 "+slot)));
      panel.append(el("small","Changing the model ID applies to all its keys across projects."));
    }
    if(!editing)panel.append(field("Provider",select));
    panel.append(info,links,modelField,hint,sourceField,keyField,label);
    const note=el("small","Test key checks access and the model list without sending a prompt or saving changes.");
    const regularNote=note.textContent;
    function showTestNote(){
      note.hidden=select.value==="ollama";
      note.textContent=select.value==="ollama-cloud"?"Test key checks the balance endpoint’s status and public model list. KYRO discards balance details and sends no prompt.":regularNote;
    }
    select.addEventListener("change",showTestNote);showTestNote();
    panel.append(note);
    if(!data.custom)panel.append(el("small","The first save replaces desktop environment routing. You can restore it later."));
    if(!editing)panel.append(el("small",additional?"KYRO tries the selected key first. Other saved keys are backups. Shared limits still apply.":
      "Keys are encrypted with your OS account and shared across your projects."));
    panel.append(error,result,controls);
    function values(){
      clearError();
      const id=model.value.trim(),secret=key.value.trim();
      if(!id || /\s/.test(id))return problem(select.value==="gemini"?
        "Enter a Gemini model ID such as "+geminiId+". An API key name cannot be used here.":
        "Enter the model ID or official model page link without spaces.",model);
      if((key.required || key.value) && !/^[\x21-\x7e]{8,2048}$/.test(secret))return problem("Paste the complete API key without spaces.",key);
      if(!terms.checked)return problem("Confirm provider access for this project first.",terms);
      return {id,secret,reuse:source.value.startsWith("reuse:")?source.value.slice(6):undefined};
    }
    async function checkKey(){
      if(saving || locked || panel.inert)return;
      const fields=values();
      if(!fields)return;
      const {id,secret,reuse}=fields;
      const target=secret?"Entered key":reuse?"Reused key":editing?slot:"Environment key";
      panel.inert=true;
      result.hidden=false;result.className="key-result";
      result.textContent="Checking "+target+" with "+providers.get(select.value).name+"...";
      controls.scrollIntoView({block:"nearest"});
      try{
        const response=await call("testKey",{workspace:data.workspace,revision:data.revision,provider:select.value,
          model:id,confirmed:true,...(secret?{key:secret}:editing?{source:previous.id}:reuse?{source:reuse}:{})});
        if(!panel.isConnected)return;
        result.classList.add(response.ok?"valid":"warning");
        const summary=[target,response.status && "HTTP "+response.status,response.elapsedMs+" ms"]
          .filter(Boolean).join(" \u00b7 ");
        result.replaceChildren(el("strong",summary),el("div",response.message));
        controls.scrollIntoView({block:"nearest"});
      }catch(err){
        result.hidden=true;
        problem(err.message || "Could not check the key.");
      }finally{panel.inert=false;}
    }
    panel.onsubmit=async e=>{
      e.preventDefault();
      if(saving || locked || panel.inert)return;
      const fields=values();
      if(!fields)return;
      const {id,secret,reuse}=fields;
      const action=additional?{kind:"addKey",id:previous.id,key:secret}:
        editing?{kind:"edit",id:previous.id,model:id,confirmed:true,...(secret && {key:secret})}:
        {kind:"add",provider:select.value,model:id,confirmed:true,...(secret && {key:secret}),...(reuse && {reuse})};
      panel.inert=true;
      try{
        await change(action);
        key.value="";
      }catch(err){
        panel.inert=false;
        problem(err.message || "Could not save this model. Try again.");
      }finally{panel.inert=false;}
    };
    editor.replaceChildren(panel);panel.scrollIntoView({block:"nearest"});
  }
}
function settings(){
  if(!leave())return;
  const box=sheet("Settings","settings","settings");
  routingSettings(box);
  box.append(el("h3","Editor settings"));
  const sizes=el("select");sizes.setAttribute("aria-label","Editor font size");
  for(const n of [12,13,14,15,16,18,20])sizes.add(new Option(n+" px",n));
  sizes.value=localStorage.size || "14";
  sizes.onchange=()=>{localStorage.size=sizes.value;document.documentElement.style.setProperty("--size",sizes.value+"px");};
  const row=el("div",undefined,"row");row.append(el("span","Editor font size"),sizes);box.append(row);
  box.append(el("h3","Approvals"),el("p","Every edit and command needs your review. Approved commands run with your local account's permissions."));
}
function terminal(show){
  $("terminal").hidden=!show;
  if(show)$("command").focus();
}
function enabled(){
  const locked=!!(state.active || state.planning || state.draft || busy);
  for(const id of ["refresh","history","memory","toggleTerminal"])$(id).disabled=!state.root;
  for(const id of ["open","model","unpin","intent","reset","threads","deleteChat"])$(id).disabled=locked;
  $("reset").disabled=locked || !chat || chat.blocked;
  $("send").disabled=$("goal").disabled=!state.root || !!state.active || !!state.planning || busy;
  $("command").disabled=!state.root || locked;
  $("goal").placeholder=state.draft?"Suggest a revision...":$("intent").value==="ask"?"Ask about the project...":
    $("intent").value==="plan"?"Describe a feature to build...":"Ask about this project or describe a feature...";
  $("status").textContent=state.planning?"Planning":state.approval?"Awaiting approval":state.active?"Running":state.draft?"Review plan":state.outcome?.status || "Ready";
  if($("editor"))$("editor").readOnly=locked;
}
async function init(s){
  chat=s.root?await call("chatState"):undefined;
  chatPicker();
  $("intent").value="auto";seenEvents=0;state=s;last="";$("log").textContent="";$("usage").textContent="";$("goal").value="";terminal(false);
  $("open").querySelector("span").textContent=s.name || "Open workspace";
  $("location").textContent=s.root || "No workspace";
  refreshModels(s);
  $("activity").replaceChildren();welcome();greeting();enabled();
  if(s.root)await tree();
  // A reloaded renderer can attach to a worker that is already awaiting review.
  if(s.active || s.draft){
    await render(s);
    schedule();
  }
}
const pick=click(async()=>{
  if(dirty || busy || state.active || state.draft || state.planning)throw Error("Finish reviewing the current changes first.");
  await writing;
  const s=await call("pick");if(s)await init(s);
});
let reviewNonce,reviewTimer;
function clearReview(){
  clearInterval(reviewTimer);
  reviewNonce=undefined;
  const dialog=$("actionReview");
  if(dialog.open)dialog.close();
  $("reviewPreview").replaceChildren();
  $("activity").classList.remove("review-pending");
  document.title="KYRO";
}
function requestReview(s,box){
  const review=s.approval,dialog=$("actionReview");
  const open=()=>{
    if(state.approval?.nonce!==review.nonce || dialog.open)return;
    dialog.showModal();
    $("reviewPreview").focus();
  };
  const heading=el("h3","Approval required");
  box.classList.add("review-pending");
  box.append(heading,button("Review actions",open,"outline"));
  const tick=()=>{
    const left=Math.max(0,Math.ceil((review.expiresAt-Date.now())/1000));
    const time=Math.floor(left/60)+":"+String(left%60).padStart(2,"0");
    $("reviewTime").textContent=left?time+" remaining":"Review expired";
    heading.textContent="Approval required \u00b7 "+time;
    if(!left)$("reviewAccept").disabled=$("reviewReject").disabled=true;
  };
  clearInterval(reviewTimer);
  if(reviewNonce!==review.nonce){
    reviewNonce=review.nonce;
    document.title="Approval required | KYRO";
    $("reviewScope").textContent="Review the proposed actions in "+s.root+" before they run.";
    $("reviewPreview").replaceChildren(diffView(review.preview));
    $("reviewPreview").scrollTop=0;
    const accept=$("reviewAccept"),reject=$("reviewReject");
    const decide=async approved=>{
      if(busy || state.approval?.nonce!==review.nonce || !dialog.open)return;
      accept.disabled=reject.disabled=true;
      try{await perform("decide",{id:review.id,nonce:review.nonce,accept:approved});}
      catch(error){
        if(reviewNonce===review.nonce){
          $("reviewScope").textContent=error.message || "Decision failed. Review again.";
          accept.disabled=reject.disabled=false;
        }else throw error;
      }
    };
    accept.disabled=reject.disabled=false;
    accept.onclick=click(()=>decide(true));
    reject.onclick=click(()=>decide(false));
    $("reviewLater").onclick=()=>dialog.close();
    open();
  }
  tick();
  reviewTimer=setInterval(tick,1000);
}
async function render(s){
  state=s;enabled();showRouting(s);
  const key=JSON.stringify([s.draft?.id,s.approval?.nonce,s.active,s.progress,s.outcome?.id,s.planning]);
  if(last===key)return;
  last=key;
  if(reviewNonce && reviewNonce!==s.approval?.nonce)clearReview();
  const box=$("activity");box.replaceChildren();
  const cancel=id=>button("Cancel",()=>perform("cancel",{id}));
  if(s.planning)box.append(el("h3",s.asking?"Reading the project...":"Drafting a plan..."),cancel("planning"));
  else if(s.draft){
    const id=s.draft.id;
    plan(s.draft);message("The plan is ready. Review its acceptance checks or send a revision.");
    box.append(el("h3","Plan ready"),button("View plan",()=>plan(s.draft)),button("Approve plan",()=>perform("run",{id}),"primary"),cancel(id));
  } else if(s.active){
    const id=s.active;
    if(s.approval){
      requestReview(s,box);
    }else{
      const step=s.progress?.steps.find(t=>t.status==="in_progress");
      box.append(el("h3","Running"),el("p",step?.description || "Preparing task..."),cancel(id));
      if(s.progress){
        $("usage").textContent=s.progress.requests+(s.progress.requests===1?" request":" requests")+" · "+s.progress.tokens+" tokens";
        const view=sheet("Live execution","layers");view.append(el("h2","Execution progress"));steps(view,s.progress.steps);
      }
    }
  }else if(s.outcome){
    const r=s.outcome;
    message(r.error || r.summary || (r.status==="completed"?"Task complete. Review the recorded checks and changes.":"Task "+r.status+". Review the report for details."));
    if(r.output!==undefined && !$("terminal").hidden){
      $("log").textContent+=r.output+"\n"+r.status+"\n";$("log").scrollTop=$("log").scrollHeight;
    }
    await tree();
    $("usage").textContent="";
    const restore=pendingEdit;
    pendingEdit=undefined;
    if(restore && r.status!=="completed"){
      await edit(restore.file,restore.body);
      message("Edits kept in the editor. Review the current file before trying again.");
    }
    else if(!r.error || r.output!==undefined)await result(r.id);
    else welcome();
  }else if(!s.answer && mode!=="settings")welcome();
}
async function perform(type,params){
  if(busy && type!=="cancel")return;
  const planning=type==="plan" || type==="fix" || type==="revise" || type==="ask";
  if(planning){
    if(dirty)throw Error("Save or discard your editor changes first.");
    if(type!=="revise"){seenEvents=0;$("usage").textContent="";}
    message(type==="fix"?"Plan a fix for the failed checks. Keep the approved tests.":params.goal || params.feedback,true);$("goal").value="";
    await render({...state,draft:undefined,events:[],planning:true,asking:type==="ask"});
  }
  busy=true;enabled();clearTimeout(timer);pollVersion++;
  const updates=planning?setInterval(async()=>{
    try{const s=await call("state");if(s.planning && state.planning)showRouting(s);}catch{}
  },750):null;
  try{
    if(planning)await writing;
    const next=await call(type,params);
    if(type==="save"){pendingEdit=params;dirty=false;}
    await render(next);
    if(next.answer || next.notice){
      if(next.notice)message(issueText(next.notice)+(next.answer?"\n\n"+next.answer:""),false,true);
      else message(next.answer);
      if(mode==="settings" && !document.querySelector(".provider-form"))settings();
    }
  }catch(err){
    if(planning){
      try{await render(await call("state"));}finally{message(issueText(err.message),false,true);}
      if(mode==="settings" && !document.querySelector(".provider-form"))settings();
      return;
    }
    if(type!=="save")await render(await call("state"));throw err;
  }finally{
    clearInterval(updates);busy=false;enabled();schedule();
  }
}
let pollVersion=0;
function schedule(immediate=false){
  clearTimeout(timer);
  const version=++pollVersion;
  if(!immediate && !state.active && !state.draft)return;
  timer=setTimeout(async()=>{
    try{
      const s=await call("state");
      if(!busy && version===pollVersion)await render(s);
    }catch(e){fail(e);}
    if(!busy && version===pollVersion)schedule();
  },immediate?0:state.draft?2000:350);
}
$("open").onclick=pick;
$("refresh").onclick=click(()=>tree());
$("overview").onclick=welcome;
$("reset").onclick=click(()=>switchChat({kind:"new"}));
$("threads").onchange=click(()=>switchChat({kind:"select",target:$("threads").value}));
$("deleteChat").onclick=click(()=>{
  if(confirm("Delete this conversation from this project?"))return switchChat({kind:"delete"});
});
$("history").onclick=click(history);$("memory").onclick=click(memory);$("settings").onclick=settings;
$("toggleTerminal").onclick=()=>terminal($("terminal").hidden);$("hideTerminal").onclick=()=>terminal(false);
$("shell").onsubmit=e=>{
  e.preventDefault();const command=$("command").value.trim();
  if(dirty)return fail(Error("Save or discard the editor changes before running a command."));
  if(!command || $("command").disabled)return;
  $("log").textContent+="> "+command+"\n";$("command").value="";
  click(()=>perform("command",{command}))();
};
$("intent").onchange=enabled;
$("composer").onsubmit=e=>{
  e.preventDefault();const goal=$("goal").value.trim();
  if(!goal || $("send").disabled)return;
  const type=state.draft?"revise":requestType(goal);
  if(type==="site")return click(()=>reviewWebsite(goal))();
  click(()=>state.draft?perform("revise",{id:state.draft.id,feedback:goal}):perform(type,{goal,model:$("model").value}))();
};
document.onkeydown=e=>{
  if(e.ctrlKey && e.key==="o"){e.preventDefault();$("open").click();}
  if(e.ctrlKey && e.key==="Enter" && document.activeElement===$("goal"))$("composer").requestSubmit();
};
document.documentElement.style.setProperty("--size",(localStorage.size || "14")+"px");
window.ready=call("state").then(init).catch(e=>{fail(e);throw e;});
window.onKyroApproval?.(()=>{if(!busy)schedule(true);});
window.addEventListener("focus",()=>{if(!busy && state.active)schedule(true);});
