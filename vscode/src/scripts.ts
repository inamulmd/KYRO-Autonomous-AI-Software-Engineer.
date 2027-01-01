import * as vscode from "vscode";
import path from "node:path";
import fs from "node:fs";
import {createHash,randomBytes} from "node:crypto";

export type Launch={label:string;description:string;detail:string;cwd:string;source:string;stamp:string;script?:string;executable?:string};

function read(root:string,file:string){
  const relative=path.relative(root,file);
  if(!relative || relative.startsWith("..") || path.isAbsolute(relative))throw Error("Outside project.");
  let current=root;
  for(const part of relative.split(path.sep)){
    current=path.join(current,part);
    if(fs.lstatSync(current).isSymbolicLink())throw Error("Choose a file without links.");
  }
  const stat=fs.statSync(file);
  if(!stat.isFile() || stat.size>2000000)throw Error("Not a small project file.");
  const bytes=fs.readFileSync(file);
  return {text:bytes.toString(),stamp:createHash("sha256").update(bytes).digest("hex")};
}

export function scripts(root:string,file:string):Launch[]{
  const {text,stamp}=read(root,file);
  const pkg=JSON.parse(text);
  const cwd=path.dirname(file);
  return Object.entries(pkg?.scripts ?? {}).flatMap(([script,body])=>{
    if(!/^[a-zA-Z0-9][a-zA-Z0-9:_-]{0,90}$/.test(script) || typeof body!=="string")return [];
    const detail=["pre"+script,script,"post"+script].filter(name=>typeof pkg.scripts[name]==="string")
      .map(name=>name+" → "+pkg.scripts[name]).join("  ·  ");
    return [{label:"npm run "+script,description:path.relative(root,cwd) || "Project root",detail,
      script,cwd,source:file,stamp}];
  });
}

export async function launch(folder:vscode.WorkspaceFolder){
  const root=folder.uri.fsPath;
  const choices:Launch[]=[];
  const files=await vscode.workspace.findFiles(new vscode.RelativePattern(folder,"**/package.json"),
    "**/{node_modules,dist,build,.git,.kyro,.venv,vendor}/**",60);
  for(const file of files){
    try{choices.push(...scripts(root,file.fsPath));}catch{ /* Skip unreadable and invalid manifests. */ }
  }
  const doc=vscode.window.activeTextEditor?.document;
  if(doc && doc.uri.scheme==="file" && vscode.workspace.getWorkspaceFolder(doc.uri)===folder && /\.(?:[cm]?js|py)$/i.test(doc.fileName)){
    const source=doc.fileName;
    const executable=/\.py$/i.test(source) ? (process.platform==="win32"?"python":"python3"):"node";
    choices.unshift({label:"Run active file",description:path.relative(root,source),cwd:root,executable,
      detail:executable+" "+JSON.stringify(source),source,stamp:read(root,source).stamp});
  }
  if(!choices.length)throw Error("No npm scripts found. Open a saved JavaScript or Python file to run it directly.");
  const choice=await vscode.window.showQuickPick(choices,{title:"KYRO  /  Run in a VS Code terminal",matchOnDescription:true,matchOnDetail:true});
  if(!choice)return;
  const {source,cwd,stamp,detail}=choice;
  if(await vscode.window.showWarningMessage("Run "+choice.label+"?",{modal:true,
    detail:cwd+"\n\n"+detail+"\n\nRuns local code with your account permissions. Only run trusted projects."},"Run")!=="Run")return;
  if(!vscode.workspace.isTrusted || vscode.workspace.getWorkspaceFolder(vscode.Uri.file(source))!==folder ||
    vscode.workspace.textDocuments.some(d=>d.isDirty && d.uri.fsPath===source) || read(root,source).stamp!==stamp)
    throw Error("Project changed. Save your changes and review the launch again.");
  await vscode.tasks.executeTask(projectTask(folder,choice));
}

export function projectTask(folder:vscode.WorkspaceFolder,choice:Launch){
  const root=folder.uri.fsPath;
  const {source,cwd,script,executable}=choice;
  const execution=script ? new vscode.ShellExecution(process.platform==="win32"?"npm.cmd":"npm",["run",script],{cwd}) :
    new vscode.ProcessExecution(executable!,[source],{cwd});
  const task=new vscode.Task({type:"kyro",file:path.relative(root,source),script:script ?? executable},
    folder,choice.description+" · "+choice.label,"KYRO",execution,[]);
  task.presentationOptions={reveal:vscode.TaskRevealKind.Always,panel:vscode.TaskPanelKind.Dedicated,focus:true};
  return task;
}
export async function stop(){
  const choices=vscode.tasks.taskExecutions.filter(t=>t.task.definition.type==="kyro" && t.task.source==="KYRO")
    .map(execution=>({label:execution.task.name,execution}));
  if(!choices.length){void vscode.window.showInformationMessage("No KYRO project scripts are running.");return;}
  const selected=await vscode.window.showQuickPick(choices,{title:"KYRO  /  Stop a running task"});
  selected?.execution.terminate();
}

export function commandTask(folder:vscode.WorkspaceFolder,value:string){
  const task=new vscode.Task({type:"kyro",file:".",script:"command-"+randomBytes(6).toString("hex")},folder,
    "Project command","KYRO",new vscode.ShellExecution(value,{cwd:folder.uri.fsPath}),[]);
  task.presentationOptions={reveal:vscode.TaskRevealKind.Always,panel:vscode.TaskPanelKind.Dedicated,focus:true};
  return task;
}
