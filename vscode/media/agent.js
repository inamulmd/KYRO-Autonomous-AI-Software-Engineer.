"use strict";
const vscode=acquireVsCodeApi(),pending=new Map();
const $=id=>document.getElementById(id),head=$("head"),feed=$("feed"),actions=$("actions"),composer=$("composer");
let sequence=0,state,chat,busy=false,mode="ask",screen="chat",timer,polling=false,knownOutcome="",generation=0;
let draftText="",input,folders=0;
function api(type,params={}){
  const id=++sequence;
  return new Promise((resolve,reject)=>{
    pending.set(id,{resolve,reject});
    vscode.postMessage({id,request:{type,...params}});
  });
}
function el(tag,text,cls){
  const node=document.createElement(tag);
  if(text!==undefined)node.textContent=text;
  if(cls)node.className=cls;
  return node;
}
function error(e){$("notice").textContent=e?.message || String(e);}
async function safe(fn){try{$("notice").textContent="";await fn();}catch(e){error(e);}}
function button(label,click,cls="",title=label){
  const b=el("button",label,cls);b.title=title;
  b.onclick=()=>safe(click);return b;
}
const paths={
  folder:"M2 6a1 1 0 0 1 1-1h6l2 2h10a1 1 0 0 1 1 1v10a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1Z M2 10h20",
  history:"M3 4v5h5 M3.6 9a9 9 0 1 1-.5 5 M12 7v5l3 2",
  models:"M3 7h4m4 0h10M3 17h10m4 0h4 M11 7a2 2 0 1 1-4 0 2 2 0 1 1 4 0 M17 17a2 2 0 1 1-4 0 2 2 0 1 1 4 0",
  compose:"M12 4H5a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2h13a2 2 0 0 0 2-2v-7 M10 14l1-4 8-8 3 3-8 8-4 1Z",
  trash:"M4 6h16M9 6V3h6v3M6 6l1 15h10l1-15M10 10v7m4-7v7",
  explore:"M3 3h6v5H3Z M13 11h8v4h-8Z M13 18h8v4h-8Z M6 8v12h7 M6 13h7",
  plan:"M3 6l2 2 4-5M12 6h9M3 13l2 2 4-5M12 13h9M4 20h4M12 20h9",
  run:"M6 4v16l14-8Z",
  send:"M12 20V4M5 11l7-7 7 7",
};
function icon(name){
  const ns="http://www.w3.org/2000/svg";
  const svg=document.createElementNS(ns,"svg"),path=document.createElementNS(ns,"path");
  svg.setAttribute("viewBox","0 0 24 24");svg.setAttribute("aria-hidden","true");
  path.setAttribute("d",paths[name]);svg.append(path);
  return svg;
}
function tool(name,label,click){
  const b=button("",click,"tool",label);
  b.setAttribute("aria-label",label);b.append(icon(name));return b;
}
function row(...kids){
  const box=el("div",undefined,"row");box.append(...kids);return box;
}
function select(label,items,value,change){
  const box=el("select");box.setAttribute("aria-label",label);box.title=label;
  for(const [id,text] of items)box.add(new Option(text,id));
  box.value=value;
  box.onchange=()=>safe(()=>change(box.value));return box;
}
const locked=()=>!!(busy || state?.active || state?.planning || state?.draft);
function editChat(change){
  return api("chat",{workspace:chat.workspace,id:chat.id,change}).then(next=>{chat=next;});
}
async function append(role,text){
  if(!chat.blocked)await editChat({kind:"append",role,text});
  else chat.lines.push({role,text});
}
function model(){
  if(chat.model && !state.models.some(m=>m.id===chat.model))throw Error("This chat's model is unavailable. Choose another model or Auto.");
  return chat.model;
}
async function switchThread(change){
  if(locked())throw Error("Finish or cancel your current task first.");
  await editChat(change);state.events=[];state.outcome=undefined;screen="chat";mode="ask";draftText="";draw(true);
}
async function providers(){
  await api("providers");
  await refresh(true);
}
function header(){
  head.replaceChildren();
  const project=button("",()=>api("folder"),"plain project flex",state.root+(folders>1?" · Choose folder":""));
  project.append(icon("folder"),el("span",state.name,"flex"));
  const history=tool("history","History",showHistory);
  const settings=tool("models","Models",providers);
  const add=tool("compose","New chat",()=>switchThread({kind:"new"}));
  const local=button("Local",()=>pickRemoval(false,false,{}),"plain","Local files, folders and commands");
  local.disabled=locked();
  const line=row(project,local,history,settings,add);line.classList.add("nowrap");head.append(line);
  for(const b of [project,history,settings,add])b.disabled=locked();
  if(chat.choices.length>1 || chat.lines.length){
    const threads=select("Project chats",chat.choices.map(c=>[c.id,c.title]),chat.id,target=>switchThread({kind:"select",target}));
    threads.className="flex";
    const remove=tool("trash","Delete chat",()=>switchThread({kind:"delete"}));
    threads.disabled=remove.disabled=locked() || chat.blocked;
    const picker=row(threads,remove);picker.classList.add("nowrap","threads");head.append(picker);
  }
}
function welcome(){
  const box=el("div",undefined,"welcome");
  box.append(el("div","K","brand"),el("h2","What are we building?"),
    el("p","Ask about "+state.name+" or describe a change to plan.","dim"));
  if(!state.models.length)box.append(button("Connect a model",providers,"link"));
  feed.append(box);
}
const {requestText,cleanupRequest}=kyroIntent;
function removalRequest(text){return cleanupRequest(text)?.kind;}
function cleanupOptions(container){
  container.append(el("p","Local deletion · No model needed. Choose files or folders, then review the exact list. Nothing is preselected."),
    button("Choose files to review",()=>pickRemoval(false),"list primary"),
    button("Choose folders and contents",()=>pickRemoval(false,true),"list"));
}
function changeRequest(text){
  const goal=requestText(text);
  if(/^(?:how|what|why|when|where|who|which|explain|describe|tell|show|check|review|discuss|should|do not|don't|never)\b/i.test(goal))return false;
  return /(?:^|\b(?:and|then)\s+)(?:build|create|implement|add|fix|change|update|write|make|refactor|remove|delete|install|generate|replace)\b/i.test(goal);
}
function choosePlan(){
  mode="plan";editor();input?.focus();
}
// Show only known failure categories and routing metadata, never provider payloads.
function providerNotice(message,events=[]){
  const last=events.findLast(e=>e.event==="failure");
  const paused=message?.startsWith("Routing paused (") && events.at(-1)?.event==="paused";
  const reason=paused?events.at(-1).reason:message;
  const event=last?.reason===reason?last:undefined;
  const status=event?.providerCode || event?.httpStatus;
  const source=event?routeSource(event):"";
  const issues={
    budget:"The provider rejected this request for billing or credit limits"+(status?"":" (HTTP 402)")+". Check the account or choose another authorized model with free access.",
    configuration:(status>=400?"The provider rejected the request.":status?"KYRO could not use the provider response.":
      "KYRO could not complete the request. No HTTP status was recorded.")+
      " Check the model ID and use Models → Test selected key. For planning, try another model with structured output and tools.",
    authentication:"The provider rejected the API key. In Models, test or replace the selected key.",
    denied:"The provider denied access. Check the account’s model access and data policy, or select another authorized model.",
    unsupported:"This model could not handle the requested format or tools. Try another compatible model.",
    unavailable:"No matching model endpoint was available. Check the model ID or choose another model.",
    context:"The request exceeded the model’s context limit. Try a new chat or a larger-context model.",
    "invalid-output":"KYRO could not validate the model response. Try again or choose another model.",
    timeout:"The request timed out.",
    network:"The connection failed. Check your network or local server.",
    overload:"The provider is overloaded. Try again later.",
    "provider-down":"The provider is unavailable.",
    "rate-limit":"The model reached a rate limit.",
    "daily-quota":"The provider reached its daily quota.",
    "account-quota":"The provider reached a shared quota.",
    cooldown:"Models are cooling down.",
    "no compatible free model":"No compatible free model is enabled for this folder.",
  };
  if(!Object.hasOwn(issues,reason))return;
  const detail=event?.planIssue || outputDetails[event?.outputIssue] || requestDetails[event?.requestIssue];
  let advice=issues[reason];
  if(detail && reason==="invalid-output")advice=detail+". Simplify the request or choose another compatible model.";
  if(reason==="invalid-output" && event?.outputIssue==="output-limit"){
    advice=detail+". Try a model with a larger output limit or split the request into smaller steps.";
  }
  if(detail && reason==="configuration")advice=detail+". Check model compatibility. Models → Test selected key checks access only.";
  if(reason==="timeout" && event?.localTimeout && event.httpStatus===200){
    advice="The provider started a response but did not finish in time.";
    const invalid=events.findLast(e=>e.event==="failure" && e.planIssue);
    if(invalid)advice+=" Earlier plan rejected. "+invalid.planIssue+".";
  }
  if(event && chat?.model===event.model && state.models?.some(m=>m.id!==chat.model)){
    advice+=" This chat is pinned. Use Auto to allow other models.";
  }
  const note=(source?source+"\n":"")+advice;
  return paused && events.at(-1).retryAt?note+" Retry after "+new Date(events.at(-1).retryAt).toLocaleString()+".":note;
}
// Keep project actions outside the scrolling transcript, even in a restored chat.
function shortcuts(){
  const group=el("div",undefined,"shortcuts");
  group.setAttribute("role","group");group.setAttribute("aria-label","Project actions");
  const compact=!!chat.lines.length || locked();
  if(compact)group.classList.add("compact");
  function add(name,label,short,click){
    const b=button("",()=>{if(!locked())return click();},"shortcut",label);
    b.setAttribute("aria-label",label);
    b.append(icon(name),el("span",compact?short:label));
    b.disabled=locked();
    group.append(b);
  }
  add("explore","Explore project structure","Explore",()=>send("explore"));
  add("plan","Plan a feature","Plan",choosePlan);
  add("run","Run a project script","Run",()=>api("launch"));
  return group;
}
function editor(){
  composer.replaceChildren();input=undefined;
  if(!state.active && !state.draft)composer.append(shortcuts());
  if(state.active || state.planning || busy)return;
  const wrap=el("div",undefined,"composer");
  const revision=!!state.draft;
  const goal=input=el("textarea");
  goal.value=draftText;
  goal.maxLength=revision?600:4000;
  const hint=()=>revision?"Suggest a revision…":mode==="ask"?"Ask about this project…":"Describe a change to build…";
  goal.placeholder=hint();goal.setAttribute("aria-label","Message KYRO");
  const suggestion=el("div",undefined,"mode-suggestion");
  const submit=()=>{
    const text=goal.value.trim();
    const request=requestText(text);
    const folder=/^(?:\/?mkdir|(?:create|make|add) (?:a |an |the )?(?:new |empty )?(?:sub[ -]?)?(?:folder|directory)(?: named| called)?)\s+["'`]?([\w./\\-]+)["'`]?$/i.exec(request);
    const shell=/^(?:\/shell\s+|(?:run|execute) (?:this |the |a )?(?:shell |terminal )?command\s*:?\s+)(.+)$/i.exec(request);
    const direct=/^(?:run|execute) ((?:npm|pnpm|yarn|node|python3?|git|npx|pip|cargo|go|dotnet|bun|ls|pwd|dir)(?:\s+.*)?)$/i.exec(request);
    if(!revision && (folder || shell || direct || /^\/?shell$|^run (?:a )?shell command$/i.test(request))){
      const value=folder?.[1] || shell?.[1] || direct?.[1] || "";
      suggestion.replaceChildren(el("p",folder?"Create this folder locally after review.":"Review the command before launching it in a VS Code terminal."),
        button(folder?"Review new folder":"Review shell command",()=>pickRemoval(false,false,{kind:folder?"folder":"shell",value}),"primary"));
      return;
    }
    const intent=cleanupRequest(text);
    if(intent){
      if(revision){
        suggestion.replaceChildren(el("p","Discard the draft first, then choose Local to review deletion. No files have been removed."));
        return;
      }
      const cleanup=intent.kind;
      if(intent.build){
        suggestion.replaceChildren(el("p","Delete and build are separate actions. Switch to Plan to review only this request."),
          el("p",intent.build),button("Switch to Plan",()=>{draftText=intent.build;choosePlan();},"primary"));
        cleanupOptions(suggestion);
        return;
      }
      if(cleanup==="all"){suggestion.replaceChildren();cleanupOptions(suggestion);return;}
      const folders=cleanup==="folders";
      const tree=cleanup==="tree";
      const note=tree?"Select folders locally and review every file and nested folder before removal. Nothing is preselected.":folders?"Review empty subfolders locally. Folders containing files or other folders stay in place.":
        "Review files locally without using a model. Folders stay in place. You’ll see a diff before confirming.";
      suggestion.replaceChildren(el("p",note),
        button(tree?"Choose folders and contents":folders?"Choose empty folders":"Choose files to review",()=>pickRemoval(folders,tree),"primary"));
      if(folders)suggestion.append(button("Choose folders and contents",()=>pickRemoval(false,true),"list"));
      return;
    }
    if(!revision && mode==="ask" && changeRequest(text)){
      const note=/\b(?:delete|remove|clear|wipe)\b|\bproject structure\b/i.test(text)?
        " Plans can add or edit files. For a fresh start, use an empty folder or ask for a new subfolder.":"";
      suggestion.replaceChildren(el("p","Ask is read-only. Use Plan to propose changes for review."+note),
        row(button("Switch to Plan",choosePlan,"primary"),button("Ask anyway",()=>send("ask",text))));
      return;
    }
    return send(revision?"revise":mode,text);
  };
  goal.onkeydown=e=>{
    if(e.key==="Enter" && !e.shiftKey && !e.isComposing){e.preventDefault();void safe(submit);}
  };
  const sendButton=tool("send",revision?"Revise":"Send",submit);
  sendButton.classList.add("primary","send");
  sendButton.disabled=!goal.value.trim();
  goal.oninput=()=>{draftText=goal.value;sendButton.disabled=!goal.value.trim();suggestion.replaceChildren();};
  const bar=row();bar.classList.add("nowrap");
  if(!revision){
    const routeOptions=[["","Auto"],...state.models.map(m=>{
      const position=state.routes.items.findIndex(item=>item.id===m.id)+1;
      return [m.id,position?"#"+position+"  "+m.id:m.id];
    })];
    if(chat.model && !state.models.some(m=>m.id===chat.model))routeOptions.push([chat.model,chat.model+" (unavailable)"]);
    const routes=select("Model",routeOptions,chat.model,async value=>{
      await editChat({kind:"model",model:value});editor();
    });
    routes.className="flex";
    bar.append(select("Mode",[["ask","Ask"],["plan","Plan"]],mode,value=>{mode=value;suggestion.replaceChildren();goal.placeholder=hint();goal.focus();}),routes);
  }
  bar.append(sendButton);
  wrap.append(goal,bar);
  const hintLine=el("small",undefined,"hint");
  if(!revision && !state.models.length && chat.lines.length){
    hintLine.append("Explore offline or ",button("connect a model",providers,"link"));
  }else{
    hintLine.textContent=revision?"The draft expires after five minutes.":!state.models.length?"Explore works offline.":chat.model?
      "Pinned model · backups on this model only":"Auto · numbered order · review before changes";
  }
  if(!revision){
    const guide=el("small",undefined,"mode-guide");
    guide.id="mode-guide";
    guide.append(el("strong","Ask")," about project structure. Use ",el("strong","Plan"),
      " to build or edit a project. Use ",el("strong","Local")," to delete files or folders.");
    goal.setAttribute("aria-describedby",guide.id);
    composer.append(guide);
  }
  composer.append(suggestion,wrap,hintLine);
}
function discussion(){
  if(!chat.lines.length && !locked())welcome();
  for(const [index,line] of chat.lines.entries()){
    const previous=chat.lines[index-1];
    // Older versions saved the offline summary as if it answered a rejected request.
    if(line.role==="assistant" && line.text.startsWith("Local workspace summary\n") &&
      previous?.role==="notice" && providerNotice(previous.text))continue;
    const item=el("div",undefined,"chat "+line.role);
    if(line.role!=="user")item.append(el("div","KYRO","name"));
    else item.setAttribute("aria-label","You");
    const legacy=line.role==="notice" && providerNotice(line.text);
    item.append(document.createTextNode(legacy || line.text));
    const previousRequest=index===chat.lines.length-1 && line.role!=="user" && chat.lines.findLast(l=>l.role==="user");
    const cleanup=previousRequest && removalRequest(previousRequest.text);
    if(index===chat.lines.length-1 && !locked() && (cleanup==="all" || line.text===state.notice && state.cleanup)){
      cleanupOptions(item);
    }else if((line.role==="notice" || line.role==="assistant" && cleanup==="tree") && index===chat.lines.length-1 && cleanup && !locked()){
      const folders=cleanup==="folders";
      item.append(el("p","This cleanup can run locally without a model."),button(cleanup==="tree"?"Review folders and contents":folders?"Review empty folders offline":"Review files offline",()=>{
        if(draftText && draftText!==previousRequest.text)throw Error("Clear the current draft first.");
        return pickRemoval(folders,cleanup==="tree");
      },"link"));
    }else if(legacy && previous?.role==="user" && changeRequest(previous.text) && !locked()){
      item.append(row(button("Use request in Plan",()=>{
        if(draftText && draftText!==previous.text)throw Error("Clear the current draft first.");
        draftText=previous.text;choosePlan();
      },"link")));
    }
    feed.append(item);
  }
  if(locked())return;
  const outcome=state.outcome;
  const finished=outcome && !outcome.error && !state.active;
  if(finished)feed.append(button("View task report",()=>report(outcome.id),"link"));
  if(!state.events?.some(e=>e.event==="failure"))return;
  // A tool can fail locally after a model has already recovered. Keep the
  // task result visible instead of scrolling past it to a stale retry.
  const earlier=finished && !["failure","paused"].includes(state.events.at(-1)?.event);
  routing(state.events,earlier);
  if(earlier)return;
  if(chat.lines.at(-1)?.role==="notice"){
    const options=row(button("Manage models",providers,"link"));
    if(chat.model && state.models.some(m=>m.id!==chat.model)){
      options.append(button("Use Auto",async()=>{
        await editChat({kind:"model",model:""});
        draw(true);input?.focus();
      },"link","Unpin this model and allow eligible alternatives on your next request"));
    }
    const last=state.events.at(-1);
    if(!chat.model && last?.event==="failure" && ["configuration","budget"].includes(last.reason)){
      const tried=new Set(state.events.filter(e=>e.event==="failure").map(e=>e.model));
      const backups=state.routes.items.filter(m=>!tried.has(m.id));
      const hints=backups.map(m=>{
        const org=state.routes.providers.find(p=>p.id===m.provider);
        const why=!org?.authorized?"Allow provider for this project":!m.enabled?"Disabled":
          m.retry>Date.now()?"Cooling down until "+new Date(m.retry).toLocaleTimeString():
          m.status==="Unavailable"?"Unavailable":last.provider===m.provider && last.billingScope==="shared"?"Shared billing restriction":
          last.provider===m.provider && last.billingScope==="key"?"Check for a shared key or attempt limit":"Check model capabilities and request limits";
        return m.id+" · "+why;
      });
      feed.append(el("p",!state.routes.autoProvider?"Provider switching is disabled.":
        !backups.length && tried.size>1?"All configured models failed. Review the errors above.":
        !backups.length?"No other model is configured for Auto. Add one in Models.":
        "No further model could run this request.\n"+hints.join("\n"),"dim"));
    }
    feed.append(options);
  }
}
const requestDetails={
  "invalid-model":"Provider rejected the model ID",
  "invalid-parameter":"Invalid or unsupported request parameter",
  "upstream-rejection":"The upstream model provider rejected the request",
  "schema-rejected":"The provider rejected the requested JSON format",
  "generation-failed":"The provider could not generate valid JSON",
  "connection-refused":"Connection refused",
  "dns-failure":"Could not resolve the server address",
  "connection-reset":"Connection reset by the server",
  "certificate-error":"TLS certificate verification failed",
};
const outputDetails={
  "response-format":"KYRO could not parse the response",
  "invalid-json":"The model returned invalid JSON",
  "schema-mismatch":"The response did not match the required fields or types",
  "plan-constraints":"The plan failed local checks for files, requirements or dependencies",
  "output-limit":"The model reached its output token limit",
  incomplete:"The response ended before KYRO received a complete result",
  blocked:"The provider filtered the response",
};
function routeSource(e){
  const org=state.routes?.providers.find(p=>p.id===e.provider)?.name || e.provider;
  return [e.position && "#"+e.position,org,e.model,e.keySlot && "Key "+e.keySlot,e.httpStatus && "HTTP "+e.httpStatus,
    e.providerCode && "Provider error "+e.providerCode].filter(Boolean).join(" · ");
}
function routing(events=state.events,earlier=false){
  if(!events?.length)return;
  const failures=events.filter(e=>e.event==="failure").length;
  const details=el("details",undefined,"routing");
  details.open=failures>0 && !earlier;
  details.append(el("summary","Model routing"+(failures?" · "+failures+(earlier?" earlier":"")+" failed attempt"+(failures===1?"":"s"):"")));
  const lastFailure=events.findLast(e=>e.event==="failure");
  if(failures>1 && ["failure","paused"].includes(events.at(-1)?.event)){
    details.append(el("p","Last failure · "+routeSource(lastFailure)+" · "+(outputDetails[lastFailure.outputIssue] || lastFailure.reason),"bad"));
  }
  for(const e of events){
    const failed=e.event==="failure";
    const label={selected:"Selected",switch:"Switched to",retry:earlier?"Retried":"Retrying",paused:"Paused",resumed:"Resumed",failure:"Failed"}[e.event];
    const item=el("div",undefined,"route");
    item.append(el("strong",label+" · "+routeSource(e),failed?"bad":""));
    const reason=e.reason==="compact-plan"?"Requesting a shorter, complete JSON plan within the same token budget":
      e.reason==="local-schema-validation"?"Requesting a fresh JSON plan and checking it locally":failed && e.reason==="configuration"?(e.providerCode>=400 || e.httpStatus>=400?"Request rejected (configuration)":
      e.httpStatus?"Unusable response (configuration)":"Configuration error"):e.reason;
    const billing=e.billingScope==="shared"?"Shared billing restriction. Skipping this provider.":e.billingScope==="key"?
      "Billing restriction. Skipping this model and key.":"";
    const timeout=e.httpStatus===200?"Response started but did not finish in time":"KYRO time limit";
    const info=[billing || reason,requestDetails[e.requestIssue],e.planIssue || outputDetails[e.outputIssue] || e.outputIssue,e.localTimeout?timeout:failed && !e.httpStatus?"No HTTP status":"",
      Number.isFinite(e.elapsedMs) && e.elapsedMs+" ms",e.retryAt && "Retry after "+new Date(e.retryAt).toLocaleTimeString()];
    item.append(el("div",info.filter(Boolean).join(" · "),"dim"));
    details.append(item);
  }
  feed.append(details);
}
function steps(items){
  for(const s of items){
    const box=el("div",undefined,"step");
    box.append(row(el("strong",s.id),el("small",s.status,s.status==="failed"?"bad":s.status==="completed"?"ok":"dim")),el("div",s.description));
    if(s.error || s.result)box.append(el("small",s.error || s.result));
    if(s.error && s.result && s.id==="CHECK")box.append(el("p",s.result,"dim"));
    feed.append(box);
  }
}
function plan(){
  const {id,spec,interfaceGap}=state.draft;
  feed.append(el("div","Review plan  /  "+spec.revision,"kicker"),el("h2",spec.product),el("p",spec.design));
  const last=state.events.at(-1);
  if(last && ["selected","switch","retry"].includes(last.event)){
    feed.append(el("p","Plan from "+routeSource(last),"dim"));
  }
  const failed=state.events.some(e=>e.event==="failure");
  if(failed){
    const recovered=last?.reason==="compact-plan";
    if(recovered)feed.append(el("p","The shorter plan passed validation. Review it below.","ok"));
    routing(state.events,recovered);
  }
  if(interfaceGap){
    const fix="Include a runnable "+interfaceGap;
    feed.append(el("p","The plan may be missing an entry point or a user-facing test.","dim"),
      button(fix,()=>send("revise",fix+" with launch instructions and an end-to-end acceptance check."),"list"));
  }
  if(spec.feedback?.startsWith("Independent test run."))feed.append(el("p",spec.feedback,"ok"));
  if(spec.reuse?.length)feed.append(el("p","Verify and reuse  ·  "+spec.reuse.map(f=>f.path).join(", "),"ok"));
  feed.append(el("h3","Acceptance checks"));
  for(const r of spec.requirements)feed.append(el("strong",r.id+" · "+r.description),el("p",r.acceptance,"dim"));
  feed.append(el("h3","Implementation"));
  for(const t of spec.tasks)feed.append(el("div",t.id+" · "+t.description),el("p",t.files.join(", "),"dim"));
  feed.append(el("h3","Verification"));steps(state.draft.steps.filter(s=>["TESTS","CHECK"].includes(s.id)));
  if(!failed)routing();
  if(!spec.reuse?.length)feed.append(el("p","If a requirement fails, KYRO can repair the implementation once and rerun the same tests. Your selected permissions still apply.","dim"));
  const access=select("Task permissions",[["review","Review each action"],["task","Allow planned edits and tests"]],"review",()=>{});
  actions.append(access,row(button("Approve plan",()=>act("run",{id,taskAccess:access.value==="task"}),"primary"),button("Discard",()=>act("cancel",{id}))));
}
function diff(text){
  const block=el("pre");
  for(const line of text.split("\n"))block.append(el("span",line || " ",line.startsWith("+")?"plus":line.startsWith("-")?"minus":""));
  feed.append(block);
}
function review(){
  const {id,nonce,preview,expiresAt,removals=[],emptyFolders,withContents}=state.approval;
  const title=withContents?"Review folders and contents":emptyFolders?"Review empty folder removal":removals.length?"Review file removal":"Review this action";
  feed.append(el("div","Approval required","kicker"),el("h2",title),
    el("p",state.root,"dim"),button("Open full review in editor",()=>api("preview",{nonce}),"link"));
  const check=state.progress?.steps.find(s=>s.id==="CHECK" && s.status==="in_progress");
  if(check?.result)feed.append(el("p",check.result,"dim"));
  if(withContents)feed.append(el("p","All listed files and folders will be removed directly, bypassing the Trash."),el("pre",removals.join("\n")));
  else if(emptyFolders)feed.append(el("p","Only the listed empty folders will be removed. This bypasses the Trash."));
  else if(removals.length)feed.append(el("p","These files will bypass the Trash. Folders will stay in place."),el("pre",removals.join("\n")));
  diff(preview);
  const decide=accept=>act("decide",{id,nonce,accept});
  actions.append(el("small","Review by "+new Date(expiresAt).toLocaleTimeString()),
    row(button("Approve…",()=>decide(true),"primary"),button("Reject",()=>decide(false))));
}
function draw(scroll=false){
  if(!state || !chat)return;
  header();composer.replaceChildren();actions.replaceChildren();
  if(screen!=="chat" && !locked())return;
  screen="chat";
  const position=feed.scrollTop;
  feed.replaceChildren();
  if(state.approval)review();
  else if(state.active){
    feed.append(el("div","Running","kicker"),el("h2","Execution progress"));
    const route=state.events.at(-1);
    if(route && ["selected","switch","retry"].includes(route.event)){
      feed.append(el("p","Current model · "+routeSource(route),"dim"));
    }
    if(state.progress)steps(state.progress.steps);
    routing();actions.append(button("Cancel task",()=>act("cancel",{id:state.active})));
  }else if(busy || state.planning){
    discussion();routing();
    const route=state.events.at(-1);
    const activity=route?.position && ["selected","switch","retry"].includes(route.event)?
      "Waiting for #"+route.position+" · "+route.model:"Working…";
    actions.append(row(el("span",activity,"flex"),
      button("Cancel",()=>api("cancel",{id:"planning"}))));
  }else if(state.draft)plan();
  else discussion();
  editor();
  feed.scrollTop=scroll?(locked() && !busy?0:feed.scrollHeight):position;
}
function other(title,back=()=>{screen="chat";draw(true);}){
  screen=title;header();composer.replaceChildren();actions.replaceChildren();
  feed.replaceChildren(button("← Back",back,"link"),el("h2",title));feed.scrollTop=0;
}
async function showHistory(){
  const items=await api("history");
  other("Task history");
  if(!items.length)feed.append(el("p","No tasks in this project yet.","dim"));
  for(const t of items){
    const entry=button("",()=>report(t.id,showHistory),"list");
    const body=el("div",t.goal);body.append(el("div",t.status+" · "+new Date(t.updated).toLocaleString(),"dim"));
    entry.append(body);feed.append(entry);
  }
}
async function report(id,back){
  const data=await api("result",{id});
  other("Task report",back);
  feed.append(el("div",data.status,"kicker"),el("p",data.requests+" requests · "+data.tokens+" tokens","dim"));
  const failure=data.steps.find(step=>step.status==="failed");
  if(data.cleanup){
    feed.append(el("p","This plan attempted file removal using edits. Check the diffs before continuing. Empty files still exist.","bad"));
    cleanupOptions(feed);
  }else if(data.setupIssue){
    feed.append(el("h3","Current test setup"),el("p",data.setupIssue,"bad"),
      el("p",data.reviewNewTests?"Review a separate test file for the same requirements. The application, original tests and failed report stay intact.":"Review the test setup before starting a new plan. Existing tests stay locked.","dim"));
    if(data.reviewNewTests)feed.append(button("Review new tests",()=>send("retest","",id),"list primary"));
  }else if(failure?.error){
    feed.append(el("p",failure.id+" stopped. "+failure.error,"bad"));
  }
  if(!data.cleanup && data.retryable){
    feed.append(button("Review retry",()=>send("retry","",id),"list primary"),
      el("p","Reuse this plan without another planning request. Review and approve changes again.","dim"));
  }
  if(!data.cleanup && data.fixable)feed.append(button("Plan a fix",()=>send("fix","",id),"list primary"));
  if(data.status==="completed" && data.files?.some(f=>f.status==="D")){
    feed.append(button("Review empty folders",()=>pickRemoval(true),"list"),
      el("p","Select empty subfolders for a separate local review.","dim"));
  }
  for(const f of data.files || []){
    const b=button(f.status+"   "+f.file,async()=>{
      const text=await api("diff",{id,file:f.file});other(f.file,()=>report(id,back));diff(text);
    },"list");
    b.disabled=f.blocked;feed.append(b);
  }
  steps(data.steps);
  routing(data.routing ?? data.failures);
  const details=el("details");details.append(el("summary","Execution evidence"),el("pre",data.detail));feed.append(details);
}
async function send(type,goal,id){
  const explore=type==="explore";
  if(explore){type="ask";goal="Show the project structure";}
  if(busy || (!goal && !id) || state.active || state.planning || (state.draft && type!=="revise"))return;
  const route=explore || type==="revise"?"":model();
  if(type!=="ask" && !state.models.length)throw Error("Connect a model and allow it for this folder first.");
  const retest=type==="retest";
  if(retest)type="retry";
  const params=retest?{id,model:route,freshTests:true}:type==="revise"?{id:state.draft.id,feedback:goal}:id?{id,model:route}:{goal,model:route};
  busy=true;screen="chat";
  try{
    const request=goal || (retest?"Review independent tests for the existing implementation":type==="fix"?"Plan a fix":"Review retry");
    const previous=chat.lines.findLast(line=>line.role!=="notice");
    if(previous?.role!=="user" || previous.text!==request)await append("user",request);
    if(type!=="revise")state.events=[];
    draw(true);
    const result=await api(type,params);
    state=result;
    const problem=providerNotice(result.notice,result.events);
    if(problem){
      await append("notice",problem);
      return;
    }
    if(!explore)draftText="";
    if(result.notice)await append("notice",result.notice);
    if(result.answer)await append("assistant",result.answer);
    if(result.draft)await append("assistant","Plan ready · "+result.draft.spec.product);
  }catch(e){
    state=await api("state");
    const problem=providerNotice(e.message,state.events);
    if(!problem)throw e;
    if(state.draft)throw Error(problem);
    await append("notice",problem);
  }finally{busy=false;draw(true);schedule();}
}
async function pickRemoval(emptyFolders,includeContents=false,local){
  if(locked())return;
  busy=true;
  const current=generation;
  try{
    const next=local?await api("localAction",local):await api("pickRemoval",{emptyFolders,includeContents});
    if(!next || current!==generation)return;
    if(next.launched){
      await append("assistant","Command launched. Check the VS Code terminal for output and exit status.");
      draftText="";
      return;
    }
    state=next;
    if(screen==="chat")draftText="";
  }finally{
    if(current===generation){
      busy=false;
      if(state.active || local){draw(true);schedule();}
    }
  }
}
async function act(type,params){
  if(busy)return;
  busy=true;
  try{state=await api(type,params);}
  finally{busy=false;draw(true);schedule();}
}
function schedule(){
  clearTimeout(timer);
  if(state?.active || state?.planning || state?.draft)
    timer=setTimeout(()=>void safe(()=>refresh(false)),state.active?450:2000);
}
async function refresh(force){
  if(!state || polling || (busy || screen!=="chat") && !force){schedule();return;}
  polling=true;
  try{
    const current=state;
    const next=await api("state");
    if(current!==state)return;
    if(busy){
      if(next.planning){state.events=next.events;draw(true);}
      return;
    }
    const changed=JSON.stringify(next)!==JSON.stringify(state);
    state=next;
    if(next.outcome && knownOutcome!==next.outcome.id && !next.active){
      const r=next.outcome;
      knownOutcome=r.id;
      await append(r.status==="completed"?"assistant":"notice",r.summary || r.error || "Task "+r.status+". See Task history for details.");
      if(current.active && !r.error){await report(r.id);return;}
    }
    if(changed || force)draw(current.approval?.nonce!==next.approval?.nonce || !next.active && !!current.active);
  }finally{polling=false;schedule();}
}
async function init(){
  generation++;
  const gen=generation;
  clearTimeout(timer);state=chat=undefined;busy=false;screen="chat";mode="ask";draftText="";
  head.replaceChildren();composer.replaceChildren();actions.replaceChildren();
  feed.replaceChildren(el("p","Opening KYRO…","dim"));
  const snapshot=await api("init");
  if(gen!==generation)return;
  if(snapshot.empty){feed.replaceChildren(el("h2","Open a project"),button("Open folder…",()=>api("openFolder"),"primary"));return;}
  if(snapshot.restricted){
    feed.replaceChildren(el("div","KYRO  /  AGENT","kicker"),el("h2","Restricted Mode"),
      el("p","VS Code has restricted this workspace. KYRO won’t read files, use models or run commands here until you trust it.","dim"),
      el("p","Only trust code from sources you know."),
      button("Manage Workspace Trust",()=>api("manageTrust"),"list primary"),
      button("Open another folder…",()=>api("openFolder"),"list"));
    return;
  }
  ({state,chat,folders}=snapshot);
  knownOutcome=state.outcome?.id || "";
  draw(true);schedule();
}
window.addEventListener("message",({data:packet})=>{
  if(packet.event==="reset"){
    for(const item of pending.values())item.reject(Error("Workspace changed."));
    pending.clear();void safe(init);
  }else if(packet.event==="failure")error(packet.message);
  else if(packet.event==="refresh")void safe(()=>refresh(true));
  else if(packet.event==="newChat" && chat)void safe(()=>switchThread({kind:"new"}));
  else{
    const item=pending.get(packet.id);
    if(!item)return;
    pending.delete(packet.id);
    if(packet.error)item.reject(Error(packet.error));else item.resolve(packet.value);
  }
});
void safe(init);
