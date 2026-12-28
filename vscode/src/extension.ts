import * as vscode from "vscode";
import {randomBytes} from "node:crypto";
import {Engine,type State} from "./bridge.js";
import {configure} from "./providers.js";
import {launch,stop} from "./scripts.js";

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
    if(!allowed.has(type) && type!=="init" && type!=="preview")throw Error("Unsupported request.");
    const engine=await this.connect();
    if(type==="init"){
      return {state:await engine.call({type:"state"}),chat:await engine.call({type:"chatState"}),folders:folders().length};
    }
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
      const dirty=workspace.textDocuments.find(d=>d.isDirty && d.uri.scheme==="file" && workspace.getWorkspaceFolder(d.uri)===this.folder);
      if(dirty)throw Error("Save or discard unsaved project edits before approving.");
      if(type==="decide"){
        const {approval}=await engine.call({type:"state"});
        if(!approval || approval.id!==req.id || approval.nonce!==req.nonce)throw Error("This review expired.");
        const confirm=await window.showWarningMessage("Apply the reviewed KYRO action?",{modal:true,
          detail:this.folder!.uri.fsPath+"\n\n"+approval.preview.slice(0,1600)+(approval.preview.length>1600?"\n… Review the full diff in KYRO.":"")},"Approve");
        if(confirm!=="Approve")return engine.call({type:"state"});
        if(workspace.textDocuments.some(d=>d.isDirty && d.uri.scheme==="file" && workspace.getWorkspaceFolder(d.uri)===this.folder))
          throw Error("Save your project edits before approving.");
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
