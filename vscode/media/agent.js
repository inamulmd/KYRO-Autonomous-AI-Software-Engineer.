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
  await editChat(change);screen="chat";draftText="";draw(true);
}
async function providers(){
  await api("providers");
  await refresh(true);
}
function header(){
  head.replaceChildren();
  const project=button(state.name,()=>api("folder"),"plain flex",state.root+(folders>1?" · Choose folder":""));
  const history=button("History",showHistory,"plain");
  const add=button("+ New",()=>switchThread({kind:"new"}),"plain","New chat");
  const settings=button("Models",providers,"plain","Manage models, API keys and fallback");
  const line=row(project,history,settings,add);line.classList.add("nowrap");head.append(line);
  for(const b of [project,history,settings,add])b.disabled=locked();
  const threads=select("Project chats",chat.choices.map(c=>[c.id,c.title]),chat.id,target=>switchThread({kind:"select",target}));
  threads.disabled=locked() || chat.blocked;
  if(chat.choices.length>1 || chat.lines.length)head.append(threads);
}
function welcome(){
  const box=el("div",undefined,"welcome");
  box.append(el("div","K","brand"),el("div","KYRO  /  AGENT","kicker"),el("h2","What are we building?"),
    el("p","Ask about the code in "+state.name+" or plan a change and review it before it runs.","dim"));
  feed.append(box);
  if(!state.models.length)feed.append(button("Connect a model  ↗",providers,"list primary"));
  feed.append(button("Explore project structure",()=>send("ask","Show the project structure"),"list"),
    button("Plan a feature",()=>{mode="plan";editor();input?.focus();},"list"),
    button("Run a project script",()=>api("launch"),"list"));
}
function editor(){
  composer.replaceChildren();input=undefined;
  if(state.active || state.planning || busy)return;
  const wrap=el("div",undefined,"composer");
  const revision=!!state.draft;
  const goal=input=el("textarea");
  goal.value=draftText;
  goal.maxLength=revision?600:4000;
  const hint=()=>revision?"Suggest a revision…":mode==="ask"?"Ask about this project…":"Describe a change to build…";
  goal.placeholder=hint();goal.setAttribute("aria-label","Message KYRO");
  goal.oninput=()=>{draftText=goal.value;};
  const submit=()=>send(revision?"revise":mode,goal.value.trim());
  goal.onkeydown=e=>{
    if(e.key==="Enter" && !e.shiftKey && !e.isComposing){e.preventDefault();void safe(submit);}
  };
  const sendButton=button(revision?"Revise":"Send",submit,"primary");
  const bar=row();bar.classList.add("nowrap");
  if(!revision){
    const routeOptions=[["","Auto"],...state.models.map(m=>[m.id,m.id])];
    if(chat.model && !state.models.some(m=>m.id===chat.model))routeOptions.push([chat.model,chat.model+" (unavailable)"]);
    const routes=select("Model",routeOptions,chat.model,async value=>{
      await editChat({kind:"model",model:value});editor();
    });
    routes.className="flex";
    bar.append(select("Mode",[["ask","Ask"],["plan","Plan"]],mode,value=>{mode=value;goal.placeholder=hint();goal.focus();}),routes);
  }
  bar.append(sendButton);
  wrap.append(goal,bar);
  composer.append(wrap,el("small",revision?"The draft expires after five minutes.":chat.model?
    "Pinned model · backups on this model only":state.models.length?"Auto · free models · approval before changes":"Use Models to connect a provider.","hint"));
}
function discussion(){
  if(!chat.lines.length && !busy)welcome();
  for(const line of chat.lines){
    const item=el("div",undefined,"chat "+line.role);
    item.append(el("div",line.role==="user"?"You":"KYRO","name"),document.createTextNode(line.text));
    feed.append(item);
  }
  if(!busy && chat.lines.length && !locked()){
    if(!state.models.length)feed.append(button("Manage models",providers,"list"));
    feed.append(button("Delete chat",()=>{return switchThread({kind:"delete"});},"link"));
  }
}
function routing(){
  if(!state.events?.length)return;
  const details=el("details");
  details.append(el("summary","Model routing"));
  for(const e of state.events.slice(-10)){
    const detail=[e.event,e.model,e.keySlot && "Key "+e.keySlot,e.reason,e.outputIssue,
      e.httpStatus && "HTTP "+e.httpStatus,e.retryAt && "Retry after "+new Date(e.retryAt).toLocaleTimeString()].filter(Boolean);
    details.append(el("p",detail.join(" · "),"dim"));
  }
  feed.append(details);
}
function steps(items){
  for(const s of items){
    const box=el("div",undefined,"step");
    box.append(row(el("strong",s.id),el("small",s.status,s.status==="failed"?"bad":s.status==="completed"?"ok":"dim")),el("div",s.description));
    if(s.error || s.result)box.append(el("small",s.error || s.result));
    feed.append(box);
  }
}
function plan(){
  const {id,spec,interfaceGap}=state.draft;
  feed.append(el("div","Review plan  /  "+spec.revision,"kicker"),el("h2",spec.product),el("p",spec.design));
  if(interfaceGap){
    const fix="Include a runnable "+interfaceGap;
    feed.append(el("p","The plan may be missing an entry point or a user-facing test.","dim"),
      button(fix,()=>send("revise",fix+" with launch instructions and an end-to-end acceptance check."),"list"));
  }
  if(spec.reuse?.length)feed.append(el("p","Verify and reuse  ·  "+spec.reuse.map(f=>f.path).join(", "),"ok"));
  feed.append(el("h3","Acceptance checks"));
  for(const r of spec.requirements)feed.append(el("strong",r.id+" · "+r.description),el("p",r.acceptance,"dim"));
  feed.append(el("h3","Implementation"));
  for(const t of spec.tasks)feed.append(el("div",t.id+" · "+t.description),el("p",t.files.join(", "),"dim"));
  feed.append(el("h3","Verification"));steps(state.draft.steps.filter(s=>["TESTS","CHECK"].includes(s.id)));
  routing();
  actions.append(row(button("Approve plan",()=>act("run",{id}),"primary"),button("Discard",()=>act("cancel",{id}))));
}
function diff(text){
  const block=el("pre");
  for(const line of text.split("\n"))block.append(el("span",line || " ",line.startsWith("+")?"plus":line.startsWith("-")?"minus":""));
  feed.append(block);
}
function review(){
  const {id,nonce,preview,expiresAt}=state.approval;
  feed.append(el("div","Approval required","kicker"),el("h2","Review this action"),
    el("p",state.root,"dim"),button("Open full review in editor",()=>api("preview",{nonce}),"link"));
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
    if(state.progress)steps(state.progress.steps);
    routing();actions.append(button("Cancel task",()=>act("cancel",{id:state.active})));
  }else if(busy || state.planning){
    discussion();routing();actions.append(row(el("span","Working…","flex"),
      button("Cancel",()=>api("cancel",{id:"planning"}))));
  }else if(state.draft)plan();
  else discussion();
  editor();
  feed.scrollTop=scroll?(locked()?0:feed.scrollHeight):position;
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
  if(data.retryable)feed.append(button("Review retry",()=>send("retry","",id),"list primary"));
  if(data.fixable)feed.append(button("Plan a fix",()=>send("fix","",id),"list primary"));
  for(const f of data.files || []){
    const b=button(f.status+"   "+f.file,async()=>{
      const text=await api("diff",{id,file:f.file});other(f.file,()=>report(id,back));diff(text);
    },"list");
    b.disabled=f.blocked;feed.append(b);
  }
  steps(data.steps);
  for(const e of data.failures)feed.append(el("p",[e.model,e.reason,e.outputIssue,e.httpStatus].filter(Boolean).join(" · "),"bad"));
  const details=el("details");details.append(el("summary","Execution evidence"),el("pre",data.detail));feed.append(details);
}
async function send(type,goal,id){
  if(busy || ((!goal && !id) || state.active || state.planning))return;
  const route=type==="revise"?"":model();
  if(type!=="ask" && !state.models.length)throw Error("Connect a model and allow it for this folder first.");
  const params=type==="revise"?{id:state.draft.id,feedback:goal}:id?{id,model:route}:{goal,model:route};
  busy=true;screen="chat";
  try{
    await append("user",goal || (type==="fix"?"Plan a fix":"Review retry"));
    draw(true);
    const result=await api(type,params);
    state=result;draftText="";
    if(result.notice)await append("notice",result.notice);
    if(result.answer)await append("assistant",result.answer);
    if(result.draft)await append("assistant","Plan ready · "+result.draft.spec.product);
  }catch(e){
    state=await api("state");
    throw e;
  }finally{busy=false;draw(true);schedule();}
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
  if(!state || polling || busy || screen!=="chat" && !force){schedule();return;}
  polling=true;
  try{
    const current=state;
    const next=await api("state");
    if(current!==state || busy)return;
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
  clearTimeout(timer);state=chat=undefined;busy=false;screen="chat";draftText="";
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
