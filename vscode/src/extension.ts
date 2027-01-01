import * as vscode from "vscode";
import path from "node:path";
import {randomBytes} from "node:crypto";
import {Engine,type State} from "./bridge.js";
import {configure} from "./providers.js";
import {commandTask,launch,stop} from "./scripts.js";

const {commands,window,workspace}=vscode;
const allowed=new Set(["state","chatState","chat","ask","plan","revise","run","cancel","decide","history","result","diff","retry","fix"]);
const errorText=(e:unknown)=>e instanceof Error?e.message:"KYRO operation failed.";
const active=(s:State)=>!!(s.planning || s.active || s.draft);
const folders=()=>workspace.workspaceFolders?.filter(f=>f.uri.scheme==="file") ?? [];
const trusted=()=>{
  if(!workspace.isTrusted || vscode.env.remoteName)throw Error("Open a trusted local folder in VS Code to use KYRO.");
};
let current:Agent|undefined;

class Agent implements vscode.WebviewViewProvider {
  private engine?:Engine;
  private starting?:Promise<void>;
  private view?:vscode.WebviewView;
  private folder?:vscode.WorkspaceFolder;
  private epoch=0;
  private configuring=false;
  constructor(private ctx:vscode.ExtensionContext){}
  private post(packet:object){void this.view?.webview.postMessage(packet);}
  event(event:string){this.post({event});}

  async reset(folder?:vscode.WorkspaceFolder){
    const previous=this.engine;
    this.epoch++;
    delete this.engine;
    delete this.starting;
    if(folder)this.folder=folder;
    else delete this.folder;
    await previous?.close();
    this.event("reset");
  }
  private async connect(){
    trusted();
    if(!this.folder)this.folder=folders()[0]!;
    const folder=this.folder;
    if(!folder || !folders().includes(folder))throw Error("Open a local project folder first.");
    if(!this.engine){
      const engine=new Engine(this.ctx,()=>this.event("refresh"),message=>{
        if(this.engine===engine){
          delete this.engine;
          delete this.starting;
          this.post({event:"failure",message});
        }
      });
      this.engine=engine;
      this.starting=engine.call({type:"open",folder:folder.uri.fsPath}).then(()=>{}).catch(async e=>{
        if(this.engine===engine)delete this.engine;
        await engine.close();
        throw e;
      });
    }
    const engine=this.engine;
    await this.starting;
    if(engine!==this.engine)throw Error("Project changed.");
    return engine;
  }
  async action(name:string){
    if(name==="openFolder")return commands.executeCommand("vscode.openFolder");
    trusted();
    if(name==="stop")return stop();
    if(name==="folder"){
      if(this.configuring || this.engine && active(await this.engine.call({type:"state"})))
        throw Error("Finish or cancel the current task first.");
      const list=folders();
      if(!list.length)return commands.executeCommand("vscode.openFolder");
      const picked=await window.showQuickPick(list.map(folder=>({label:folder.name,description:folder.uri.fsPath,folder})),
        {title:"KYRO  /  Choose a project"});
      if(picked && picked.folder!==this.folder)await this.reset(picked.folder);
      return;
    }
    const engine=await this.connect();
    if(name==="launch")return launch(this.folder!);
    if(name==="providers"){
      if(this.configuring)return;
      this.configuring=true;
      try{await configure(engine);}finally{this.configuring=false;this.event("refresh");}
    }
  }
  // Only native picker results can supply paths. The webview can request a picker, never a deletion.
  private async pickRemoval(engine:Engine,emptyFolders:boolean,includeContents:boolean){
    if(this.configuring)throw Error("Finish the current selection first.");
    const folder=this.folder!;
    this.configuring=true;
    try{
      if(active(await engine.call({type:"state"})))throw Error("Finish or cancel the current task first.");
      const checkSelection=()=>{
        trusted();
        if(engine!==this.engine || folder!==this.folder || !folders().includes(folder))throw Error("Project changed. Select items again.");
        this.requireClean();
      };
      if(emptyFolders || includeContents){
        const {choices,limited}=await engine.call<{choices:{name:string;stamp:string}[];limited:boolean}>({type:"emptyFolders",includeContents});
        const options=choices.filter(item=>workspace.getWorkspaceFolder(vscode.Uri.joinPath(folder.uri,item.name))===folder)
          .map(item=>({label:item.name,entry:item})).sort((a,b)=>a.label.localeCompare(b.label));
        const limit=limited?" Checked the first 2,000 folders.":"";
        if(!options.length && includeContents)throw Error("No eligible subfolders found."+limit);
        if(!options.length)throw Error("No eligible empty subfolders found. Even hidden files count. Review files first."+limit);
        const picked=await window.showQuickPick(options,{canPickMany:true,
          title:(includeContents?"KYRO  /  Folders and contents in ":"KYRO  /  Empty subfolders in ")+folder.name,
          placeHolder:(includeContents?"Choose folders to review, including all files inside. Up to 20 items total.":"Choose up to 20 empty folders to review.")+limit});
        if(!picked?.length)return false;
        if(picked.length>20)throw Error("Choose up to 20 folders at a time.");
        checkSelection();
        return await engine.call({type:"removeEmptyFolders",includeContents,folders:picked.map(item=>item.entry)});
      }
      const files=await workspace.findFiles(new vscode.RelativePattern(folder,"**/*"),
        "**/{node_modules,dist,build,.git,.kyro,.venv,.next,vendor,coverage}/**",2001);
      const choices=files.slice(0,2000).flatMap(uri=>{
        if(uri.scheme!=="file" || workspace.getWorkspaceFolder(uri)!==folder)return [];
        const name=path.relative(folder.uri.fsPath,uri.fsPath).split(path.sep).join("/");
        if(!name || path.isAbsolute(name) || name.length>500 || /(?:^|\/)\.|[\x00-\x1f\x7f\\]|\$\(|\.(?:log|pem|key|pfx)$/i.test(name))return [];
        return [{label:name}];
      }).sort((a,b)=>a.label.localeCompare(b.label));
      if(!choices.length)throw Error("No visible project files to review.");
      const picked=await window.showQuickPick(choices,{canPickMany:true,
        title:"KYRO  /  Review files for removal in "+folder.name,
        placeHolder:"Select up to 20 files for a diff. Nothing is deleted yet."+(files.length>2000?" Showing the first 2,000 results.":"")});
      if(!picked?.length)return false;
      if(picked.length>20)throw Error("Choose up to 20 files at a time.");
      checkSelection();
      return await engine.call({type:"removeFiles",files:picked.map(item=>item.label)});
    }finally{this.configuring=false;}
  }
  private async localAction(engine:Engine,req:Record<string,unknown>){
    if(this.configuring || active(await engine.call({type:"state"})))throw Error("Finish the current task first.");
    const folder=this.folder!;
    const choice=req.kind==="shell" || req.kind==="folder"?req.kind:(await window.showQuickPick([
      {label:"Create folder",action:"folder"},{label:"Run shell command",action:"shell"},
      {label:"Remove files",action:"files"},{label:"Remove empty folders",action:"empty"},
      {label:"Remove folders and their contents",action:"tree"},
    ],{title:"KYRO  /  Local actions in "+folder.name}))?.action;
    if(!choice)return false;
    if(engine!==this.engine)throw Error("Project changed.");
    if(choice!=="shell" && choice!=="folder")return this.pickRemoval(engine,choice==="empty",choice==="tree");
    const shell=choice==="shell";
    const value=(await window.showInputBox({title:shell?"KYRO  /  Run in project terminal":"KYRO  /  Create a folder",
      prompt:shell?"Review a single command for "+folder.uri.fsPath:"Relative path, for example src/components",
      value:typeof req.value==="string"?req.value:"",
      validateInput:v=>!v.trim() || v.length>2000 || /[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069\u2028\u2029]/.test(v)?"Enter a single visible line.":undefined
    }))?.trim();
    if(!value)return false;
    const check=async()=>{
      trusted();
      if(engine!==this.engine || folder!==this.folder || active(await engine.call({type:"state"})))throw Error("Project or task changed.");
      this.requireClean();
    };
    await check();
    if(!shell)return engine.call({type:"createFolder",file:value.replaceAll("\\","/")});
    const confirm=await window.showWarningMessage("Run this shell command?",{modal:true,
      detail:folder.uri.fsPath+"\n\n"+value+"\n\nRuns with your account permissions and can change files outside this project."},"Run command");
    if(confirm!=="Run command")return false;
    await check();
    await vscode.tasks.executeTask(commandTask(folder,value));
    return {launched:true};
  }
  private requireClean(){
    if(workspace.textDocuments.some(d=>d.isDirty && d.uri.scheme==="file" && workspace.getWorkspaceFolder(d.uri)===this.folder))
      throw Error("Save or discard unsaved project edits before approving.");
  }
  private async handle(req:Record<string,unknown>){
    const type=req?.type;
    if(typeof type!=="string")throw Error("Invalid request.");
    if(["openFolder","folder","providers","launch","stop"].includes(type)){
      await this.action(type);
      return true;
    }
    if(type==="manageTrust"){
      if(!workspace.isTrusted)await commands.executeCommand("workbench.trust.manage");
      return true;
    }
    if(type==="init"){
      if(!folders().length)return {empty:true};
      if(!workspace.isTrusted)return {restricted:true};
    }
    if(!allowed.has(type) && type!=="init" && type!=="preview" && type!=="pickRemoval" && type!=="localAction")throw Error("Unsupported request.");
    const engine=await this.connect();
    if(type==="init"){
      return {state:await engine.call({type:"state"}),chat:await engine.call({type:"chatState"}),folders:folders().length};
    }
    if(type==="localAction")return this.localAction(engine,req);
    if(type==="pickRemoval")return this.pickRemoval(engine,req.emptyFolders===true,req.includeContents===true);
    if(type==="chat" && (req.change as {kind?:string})?.kind==="delete"){
      const answer=await window.showWarningMessage("Delete this KYRO conversation?",{modal:true},"Delete");
      if(answer!=="Delete")return engine.call({type:"chatState"});
    }
    if(type==="preview"){
      const {approval}=await engine.call({type:"state"});
      if(!approval || approval.nonce!==req.nonce)throw Error("This review is no longer pending.");
      const document=await workspace.openTextDocument({language:"diff",content:approval.preview});
      await window.showTextDocument(document,{preview:true,preserveFocus:true});
      return true;
    }
    if(type==="run" || type==="decide" && req.accept===true){
      this.requireClean();
      if(type==="run" && req.taskAccess===true){
        const {draft}=await engine.call({type:"state"});
        if(!draft?.spec || draft.id!==req.id)throw Error("Plan expired.");
        const targets=[...draft.spec.tasks.flatMap(t=>t.files),draft.spec.testFile];
        const command=draft.steps.find(step=>step.id==="CHECK")?.description;
        if(!command)throw Error("Missing verification command.");
        const detail=[this.folder!.uri.fsPath,...targets,command,
          "KYRO can create or overwrite these files and run generated tests without further review for this task, including one implementation repair and a rerun of the same tests. Tests run with your account permissions and can modify other files or access the network. Only allow code you trust."].join("\n");
        if(await window.showWarningMessage("Allow changes and tests for this task?",{modal:true,detail},"Allow this task")!=="Allow this task")
          return engine.call({type:"state"});
        trusted();
        if(engine!==this.engine)throw Error("Project changed.");
        this.requireClean();
      }
      if(type==="decide"){
        const {approval}=await engine.call({type:"state"});
        if(!approval || approval.id!==req.id || approval.nonce!==req.nonce)throw Error("This review expired.");
        const remove=approval.removals.length>0;
        const items=approval.withContents?"folders and files":approval.emptyFolders?"empty folders":"files";
        const label=remove?"Delete reviewed "+items:"Approve";
        const notice=approval.emptyFolders?"Only empty directories will be removed. This bypasses the Trash."
          :"Removal bypasses the Trash. KYRO saves prior file contents in local rollback history.";
        const detail=remove ? approval.removals.join("\n")+"\n\n"+notice
          : approval.preview.slice(0,1600)+(approval.preview.length>1600?"\n… Review the full diff in KYRO.":"");
        const confirm=await window.showWarningMessage(remove?"Delete the selected "+items+"?":"Apply the reviewed KYRO action?",
          {modal:true,detail:this.folder!.uri.fsPath+"\n\n"+detail},label);
        if(confirm!==label)return engine.call({type:"state"});
        trusted();
        if(engine!==this.engine)throw Error("Project changed. Review again.");
        this.requireClean();
      }
    }
    return engine.call(req);
  }
  resolveWebviewView(view:vscode.WebviewView){
    this.view=view;
    const media=vscode.Uri.joinPath(this.ctx.extensionUri,"media");
    const web=view.webview;
    web.options={enableScripts:true,localResourceRoots:[media]};
    const nonce=randomBytes(24).toString("hex");
    const uri=(file:string)=>web.asWebviewUri(vscode.Uri.joinPath(media,file)).toString();
    const subscription=web.onDidReceiveMessage(async packet=>{
      if(view!==this.view || !Number.isSafeInteger(packet?.id))return;
      const {id,request}=packet,epoch=this.epoch;
      try{
        const value=await this.handle(request);
        if(view===this.view && epoch===this.epoch)await web.postMessage({id,value});
      }catch(e){
        if(view===this.view && epoch===this.epoch)await web.postMessage({id,error:errorText(e)});
      }
    });
    view.onDidDispose(()=>{subscription.dispose();if(view===this.view)delete this.view;});
    view.onDidChangeVisibility(()=>{if(view.visible)this.event("refresh");});
    web.html='<!doctype html><html lang="en"><head><meta charset="utf-8">'+
      '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src '+web.cspSource+
      '; script-src \'nonce-'+nonce+'\';"><meta name="viewport" content="width=device-width, initial-scale=1">'+
      '<link rel="stylesheet" href="'+uri("agent.css")+'"></head><body>'+
      '<header id="head"></header><div id="notice" role="alert"></div><main id="feed" aria-live="polite"></main>'+
      '<section id="actions"></section><footer id="composer"></footer>'+
      '<script nonce="'+nonce+'" src="'+uri("workspace-intent.js")+'"></script>'+
      '<script nonce="'+nonce+'" src="'+uri("agent.js")+'"></script></body></html>';
  }
}

export function activate(ctx:vscode.ExtensionContext){
  const agent=current=new Agent(ctx);
  // The Activity Bar can be hidden or overflow in any window. Keep a lightweight
  // entry point available without opening the project or starting the worker.
  const entry=window.createStatusBarItem("kyro.open",vscode.StatusBarAlignment.Left,100);
  entry.name="KYRO Agent";
  entry.text="$(sparkle) KYRO";
  entry.tooltip="Open KYRO Agent";
  entry.command="kyro.open";
  ctx.subscriptions.push(entry,
    window.registerWebviewViewProvider("kyro.agent",agent,{webviewOptions:{retainContextWhenHidden:true}}),
    workspace.onDidChangeWorkspaceFolders(()=>void agent.reset()),
    workspace.onDidGrantWorkspaceTrust(()=>void agent.reset()));
  for(const name of ["open","providers","newChat","run","stop","folder"]){
    ctx.subscriptions.push(commands.registerCommand("kyro."+name,async()=>{
      try{
        if(name==="open" || name==="newChat"){
          await commands.executeCommand("kyro.agent.focus");
          if(name==="newChat")agent.event("newChat");
        }else await agent.action(name==="run"?"launch":name);
      }catch(e){void window.showErrorMessage(errorText(e));}
    }));
  }
  entry.show();
}

export async function deactivate(){
  await current?.reset();
  current=undefined;
}
