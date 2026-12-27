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
function pane(title,key,selected=""){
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
function message(body,user=false){
  const box=el("div",undefined,"entry"+(user?" user":""));
  const heading=el("h3",user?"You":"KYRO");
  if(!user)heading.prepend(icon("spark"));
  box.append(heading,el("div",body));$("messages").append(box);
  $("messages").scrollTop=$("messages").scrollHeight;
}
function greeting(){
  $("messages").replaceChildren();
  message(state.root ? "What should we build in "+state.name+"? Describe the outcome and how to test it. I'll draft a plan for your review." :
    "Open a project to get started. I'll help plan the work, propose edits and run your checks.");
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
    action.onclick=()=>$("goal").focus();
  }else action.onclick=pick;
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
function diff(text,title){
  const view=el("pre",undefined,"diff");
  for(const line of text.split("\n")){
    const cls=line.startsWith("@@")?"mark":line.startsWith("+")?"add":line.startsWith("-")?"del":"";
    view.append(el("div",line,cls));
  }
  pane(title,"diff",state.approval?"approval":"").append(view);
}
function steps(box,items){
  for(const step of items){
    const row=el("div",undefined,"item");
    row.append(el("b",step.id,step.status==="completed"?"good":step.status==="failed"?"bad":""),el("span",step.description));
    if(step.status!=="pending")row.append(el("small",step.status));
    box.append(row);
  }
}
function plan(draft){
  const box=sheet("Proposed plan","layers","plan"),spec=draft.spec;
  box.append(el("div","REVISION "+spec.revision,"eyebrow"),el("h2",spec.product),el("p",spec.design),
    el("h3","Acceptance checks"));
  for(const r of spec.requirements)box.append(el("p",r.id+" · "+r.description+"\n"+r.acceptance));
  box.append(el("h3","Implementation"));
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
  const verification=data.steps.find(s=>s.id==="CHECK");
  box.append(el("div",data.status,"eyebrow"),el("h2","Execution report"));
  if(verification){
    const report=el("div",verification.result || verification.error || verification.status,"check "+(verification.status==="completed"?"good":"bad"));
    report.prepend(icon("terminal"));box.append(report);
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
function settings(){
  if(!leave())return;
  const box=sheet("Settings","settings","settings");
  box.append(el("h2","Editor settings"),el("p","Saved on this computer."));
  const sizes=el("select");sizes.setAttribute("aria-label","Editor font size");
  for(const n of [12,13,14,15,16,18,20])sizes.add(new Option(n+" px",n));
  sizes.value=localStorage.size || "14";
  sizes.onchange=()=>{localStorage.size=sizes.value;document.documentElement.style.setProperty("--size",sizes.value+"px");};
  const row=el("div",undefined,"row");row.append(el("span","Editor font size"),sizes);box.append(row);
  box.append(el("h3","Model access"),el("p","Automatic routing uses eligible free models. Select one in the Agent panel to limit a request to that model. Configure credentials locally in KYRO's .env file."),
    el("h3","Approvals"),el("p","Every edit and command needs your review. Approved commands run with your local account's permissions."));
}
function terminal(show){
  $("terminal").hidden=!show;
  if(show)$("command").focus();
}
function enabled(){
  const locked=!!(state.active || state.planning || state.draft || busy);
  for(const id of ["refresh","history","memory","toggleTerminal"])$(id).disabled=!state.root;
  for(const id of ["open","model","reset"])$(id).disabled=locked;
  $("send").disabled=$("goal").disabled=!state.root || !!state.active || !!state.planning || busy;
  $("command").disabled=!state.root || locked;
  $("goal").placeholder=state.draft?"Suggest a revision...":"Describe a feature to build...";
  $("status").textContent=state.planning?"Planning":state.approval?"Awaiting approval":state.active?"Running":state.draft?"Review plan":state.outcome?.status || "Ready";
  if($("editor"))$("editor").readOnly=locked;
}
function init(s){
  state=s;last="";$("log").textContent="";$("usage").textContent="";$("goal").value="";terminal(false);
  $("open").querySelector("span").textContent=s.name || "Open workspace";
  $("location").textContent=s.root || "No workspace";
  $("model").replaceChildren(new Option("Auto · Free models",""));
  for(const model of s.models)$("model").add(new Option(model.id,model.id));
  $("activity").replaceChildren();welcome();greeting();enabled();
  if(s.root)return tree();
}
const pick=click(async()=>{
  if(dirty || busy || state.active || state.draft || state.planning)throw Error("Finish reviewing the current changes first.");
  const s=await call("pick");if(s)await init(s);
});
async function render(s){
  state=s;enabled();
  const key=JSON.stringify([s.draft?.id,s.approval?.nonce,s.active,s.progress,s.outcome?.id,s.planning]);
  if(last===key)return;
  last=key;
  const box=$("activity");box.replaceChildren();
  const cancel=id=>button("Cancel",()=>perform("cancel",{id}));
  if(s.planning)box.append(el("h3","Drafting a plan..."),cancel("planning"));
  else if(s.draft){
    const id=s.draft.id;
    plan(s.draft);message("The plan is ready. Review its acceptance checks or send a revision.");
    box.append(el("h3","Plan ready"),button("View plan",()=>plan(s.draft)),button("Approve plan",()=>perform("run",{id}),"primary"),cancel(id));
  } else if(s.active){
    const id=s.active,review=s.approval;
    if(review){
      const inspect=()=>diff(review.preview,"Approval review");
      inspect();
      const decide=accept=>perform("decide",{id,nonce:review.nonce,accept});
      box.append(el("h3","Approval required"),el("p","Check the entire diff or command before proceeding."),
        button("Review",inspect),button("Approve actions",()=>decide(true),"primary"),button("Reject",()=>decide(false)));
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
    message(r.error || (r.status==="completed"?"Task complete. Review the recorded checks and changes.":"Task "+r.status+". Review the report for details."));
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
  }else welcome();
}
async function perform(type,params){
  if(busy && type!=="cancel")return;
  const planning=type==="plan" || type==="revise";
  if(planning){
    if(dirty)throw Error("Save or discard your editor changes first.");
    message(params.goal || params.feedback,true);$("goal").value="";
    await render({root:state.root,planning:true});
  }
  busy=true;enabled();clearTimeout(timer);
  try{
    const next=await call(type,params);
    if(type==="save"){pendingEdit=params;dirty=false;}
    await render(next);
  }catch(err){
    if(type!=="save")await render(await call("state"));throw err;
  }finally{
    busy=false;enabled();schedule();
  }
}
function schedule(){
  clearTimeout(timer);
  if(!state.active && !state.draft)return;
  timer=setTimeout(async()=>{
    try{const s=await call("state");if(!busy)await render(s);}
    catch(e){fail(e);}
    if(!busy)schedule();
  },state.draft?2000:350);
}
$("open").onclick=pick;
$("refresh").onclick=click(()=>tree());
$("overview").onclick=welcome;
$("reset").onclick=()=>{if(!dirty){greeting();welcome();$("goal").value="";}};
$("history").onclick=click(history);$("memory").onclick=click(memory);$("settings").onclick=settings;
$("toggleTerminal").onclick=()=>terminal($("terminal").hidden);$("hideTerminal").onclick=()=>terminal(false);
$("shell").onsubmit=e=>{
  e.preventDefault();const command=$("command").value.trim();
  if(dirty)return fail(Error("Save or discard the editor changes before running a command."));
  if(!command || $("command").disabled)return;
  $("log").textContent+="> "+command+"\n";$("command").value="";
  click(()=>perform("command",{command}))();
};
$("composer").onsubmit=e=>{
  e.preventDefault();const goal=$("goal").value.trim();
  if(!goal || $("send").disabled)return;
  click(()=>state.draft?perform("revise",{id:state.draft.id,feedback:goal}):perform("plan",{goal,model:$("model").value}))();
};
document.onkeydown=e=>{
  if(e.ctrlKey && e.key==="o"){e.preventDefault();$("open").click();}
  if(e.ctrlKey && e.key==="Enter" && document.activeElement===$("goal"))$("composer").requestSubmit();
};
document.documentElement.style.setProperty("--size",(localStorage.size || "14")+"px");
window.ready=call("state").then(init).catch(e=>{fail(e);throw e;});
