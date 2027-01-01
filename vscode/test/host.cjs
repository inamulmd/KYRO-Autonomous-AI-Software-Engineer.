const fs=require("node:fs");
const path=require("node:path");
const vscode=require("vscode");
const assert=require("node:assert/strict");
exports.run=async()=>{
  const marker=process.env.KYRO_TEST_MARKER;
  const log=line=>fs.appendFileSync(marker,line+"\n");
  try{
    const extension=vscode.extensions.getExtension("inamulmd.kyro");
    assert.ok(extension);
    // Let VS Code activate the installed extension as it would in a new window.
    for(let i=0;i<100 && !extension.isActive;i++)await new Promise(resolve=>setTimeout(resolve,200));
    assert.ok(extension.isActive,"KYRO did not activate on startup");
    log("Extension activated on startup");
    const commands=await vscode.commands.getCommands(true);
    for(const cmd of ["open","providers","newChat","run","stop","folder"])assert.ok(commands.includes("kyro."+cmd));
    const {viewsContainers,views}=extension.packageJSON.contributes;
    assert.ok(viewsContainers.secondarySidebar?.some(({id})=>views[id]?.some(view=>view.id==="kyro.agent")));
    await vscode.commands.executeCommand("workbench.view.explorer");
    await vscode.commands.executeCommand("kyro.open");
    log("Agent focused");
    const database=path.join(process.env.KYRO_TEST_STORAGE,"User/globalStorage/inamulmd.kyro/tasks.sqlite");
    if(process.env.KYRO_TEST_CASE==="restricted"){
      assert.equal(vscode.workspace.isTrusted,false,"Test workspace should be restricted");
      assert.ok(commands.includes("workbench.trust.manage"));
      await new Promise(resolve=>setTimeout(resolve,2000));
      assert.ok(!fs.existsSync(database),"Restricted workspace must not start the engine");
      log("KYRO opened in Restricted Mode without starting the engine");
      log("KYRO smoke passed");
      return;
    }
    assert.ok(vscode.workspace.isTrusted);
    for(let i=0;i<150 && !fs.existsSync(database);i++)await new Promise(resolve=>setTimeout(resolve,200));
    assert.ok(fs.existsSync(database),"Agent worker failed to start");
    log("Sidebar connected to bundled engine and opened task database");
    const {scripts,projectTask,commandTask}=require("../src/scripts.ts");
    const folder=vscode.workspace.workspaceFolders[0];
    const root=folder.uri.fsPath;
    assert.equal(path.relative(path.join(path.dirname(marker),"sample"),root),"");
    const evidence=path.join(root,"command-result.txt");
    fs.writeFileSync(path.join(root,"check.cjs"),'require("node:fs").writeFileSync("command-result.txt","ok")');
    await vscode.tasks.executeTask(commandTask(folder,"node check.cjs"));
    // File creation can be observed before the writer flushes its contents.
    const ready=file=>fs.statSync(file,{throwIfNoEntry:false})?.size>0;
    for(let i=0;i<100 && !ready(evidence);i++)await new Promise(resolve=>setTimeout(resolve,150));
    assert.equal(fs.readFileSync(evidence,"utf8"),"ok");
    log("Reviewed shell task ran in the selected folder");
    const manifest=path.join(root,"package.json");
    fs.writeFileSync(manifest,JSON.stringify({scripts:{backend:"node server.cjs","bad & name":"invalid"}}));
    fs.writeFileSync(path.join(root,"server.cjs"),[
      'const fs=require("node:fs"),http=require("node:http");',
      'const server=http.createServer((req,res)=>res.end("KYRO backend ready"));',
      'server.listen(0,"127.0.0.1",()=>fs.writeFileSync("port",String(server.address().port)));',
      'setTimeout(()=>server.close(),20000).unref();'
    ].join("\n"));
    const choices=scripts(root,manifest);
    assert.equal(choices.length,1);
    const running=await vscode.tasks.executeTask(projectTask(folder,choices[0]));
    try{
      const address=path.join(root,"port");
      for(let i=0;i<120 && !ready(address);i++)await new Promise(resolve=>setTimeout(resolve,200));
      assert.ok(fs.existsSync(address),"Backend did not start");
      const port=Number(fs.readFileSync(address,"utf8"));
      const response=await fetch("http://127.0.0.1:"+port,{signal:AbortSignal.timeout(5000)});
      assert.equal(await response.text(),"KYRO backend ready");
      log("Local backend launched in VS Code and answered a real HTTP request");
    }finally{running.terminate();}
    log("KYRO smoke passed");
  }catch(error){log(String(error));throw error;}
};
