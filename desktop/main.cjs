const {app,BrowserWindow,dialog,ipcMain,session,shell}=require("electron");
const path=require("node:path");
const {pathToFileURL}=require("node:url");
const resources=new Map([
  ["openrouter.keys","https://openrouter.ai/settings/keys"],
  ["openrouter.models","https://openrouter.ai/models?max_price=0"],
  ["gemini.keys","https://aistudio.google.com/apikey"],
  ["gemini.models","https://ai.google.dev/gemini-api/docs/models"],
  ["openai.keys","https://platform.openai.com/api-keys"],
  ["openai.models","https://platform.openai.com/docs/models"],
  ["xai.keys","https://console.x.ai/"],
  ["xai.models","https://docs.x.ai/developers/models"],
  ["groq.keys","https://console.groq.com/keys"],
  ["groq.models","https://console.groq.com/docs/models"],
  ["ollama.models","https://ollama.com/library"],
  ["ollama-cloud.keys","https://ollama.com/settings/keys"],
  ["ollama-cloud.models","https://ollama.com/search?c=cloud"],
]);
const page=pathToFileURL(path.join(__dirname,"index.html")).href;
const smoke=process.env.KYRO_DESKTOP_SMOKE==="1";
process.on("uncaughtException",error=>{console.error(error.message);app.exit(1);});
const temporary=process.env.KYRO_SMOKE_DIR;
if (temporary) app.setPath("userData",temporary);
app.setName("KYRO");
const {spawn}=require("node:child_process");
const worker=spawn(process.env.KYRO_DESKTOP_NODE,["--import","tsx",path.join(__dirname,"worker.ts")],{
  cwd:path.dirname(__dirname),windowsHide:true,stdio:["ignore","inherit","inherit","ipc"],
});
let quitting=false;
worker.on("exit",()=>{if(!quitting){console.error("Desktop worker stopped");app.exit(1);}});
app.on("before-quit",()=>{quitting=true;if(worker.connected)worker.disconnect();});
const vault=require("./vault.cjs");
const requests=new Map();
let next=0;
worker.on("message",result=>{
  if(typeof result.approvalPending==="boolean"){
    for(const win of BrowserWindow.getAllWindows()){
      if(win.isDestroyed() || win.webContents.getURL()!==page)continue;
      win.flashFrame(result.approvalPending && !win.isFocused());
      win.webContents.send("kyro:approval-changed");
    }
    return;
  }
  if(result.vault){
    const reply=(ok,value)=>{if(worker.connected)worker.send({vault:result.vault,ok,value});};
    void vault(result.scope,result.value).then(value=>reply(true,value),()=>reply(false,null));
    return;
  }
  const finish=requests.get(result.id);
  requests.delete(result.id);
  finish?.(result);
});

app.whenReady().then(async()=>{
  session.defaultSession.setPermissionRequestHandler((_contents,_permission,reply)=>reply(false));
  session.defaultSession.setPermissionCheckHandler(()=>false);
  session.defaultSession.on("will-download",event=>event.preventDefault());
  const allowed=new Set(["index.html","ui.js","style.css"].map(name=>pathToFileURL(path.join(__dirname,name)).href));
  session.defaultSession.webRequest.onBeforeRequest((details,reply)=>{
    reply({cancel:!allowed.has(details.url) && !details.url.startsWith("about:")});
  });
  const win=new BrowserWindow({
    title:"KYRO",width:1460,height:940,minWidth:1060,minHeight:700,autoHideMenuBar:true,
    backgroundColor:"#111317",show:false,
    webPreferences:{preload:path.join(__dirname,"preload.cjs"),sandbox:true,contextIsolation:true,
      webSecurity:true,nodeIntegration:false,webviewTag:false,devTools:false},
  });
  win.removeMenu();
  win.on("focus",()=>win.flashFrame(false));
  const web=win.webContents;
  web.setWindowOpenHandler(()=>({action:"deny"}));
  web.on("will-navigate",event=>event.preventDefault());
  web.on("will-attach-webview",event=>event.preventDefault());
  web.on("will-frame-navigate",event=>{
    if (event.url!=="about:srcdoc" && event.url!=="about:blank") event.preventDefault();
  });
  const site=require("./site-view.cjs")(win);
  function dispatch(request,folder){
    const id=++next;
    return new Promise(resolve=>{
      requests.set(id,resolve);
      worker.send({id,request,folder});
    });
  }
  ipcMain.handle("kyro",async(event,request)=>{
    if (event.sender!==web || event.senderFrame!==web.mainFrame || event.senderFrame.url!==page) throw Error("Invalid sender");
    if(request?.type==="resource"){
      const target=resources.get(request.name);
      if(!target)return {error:"Unknown provider resource."};
      await shell.openExternal(target);
      return {value:true};
    }
    if(request?.type==="siteSize"){site.fit();return {value:true};}
    if(request?.type==="siteReload"){site.reload();return {value:true};}
    if(request?.type==="siteStop")site.close();
    let folder;
    if (request?.type==="pick") {
      const picked=await dialog.showOpenDialog(win,{title:"Open a trusted workspace",properties:["openDirectory"]});
      if (picked.canceled || !picked.filePaths.length) return {value:null};
      folder=picked.filePaths[0];
      site.close();
    }
    const result=await dispatch(request,folder);
    if(request?.type==="siteStart" && result.value){
      try{await site.show(result.value.origin);}
      catch{
        site.close();
        await dispatch({type:"siteStop"});
        return {error:"Could not load the website. Check the project and try again."};
      }
    }
    return result;
  });
  if (smoke) web.on("console-message",event=>console.log(event.message));
  await win.loadURL(page);
  if (!smoke) {
    win.show();
    win.focus();
    console.log("KYRO Desktop is running. Keep this terminal open until you close the window.");
  }
  else {
    const ready=await web.executeJavaScript(`window.ready.then(async()=>{
      const file=await window.kyro({type:"read",file:"sample.txt"});
      return file.body==="Hello KYRO" && !!document.querySelector("#tree button") &&
        typeof require==="undefined" && typeof process==="undefined";
    })`);
    if (ready) {
      const verified=await web.executeJavaScript(`(async()=>{
        const current=await window.kyro({type:"state"});
        const change=change=>window.kyro({type:"routes",workspace:current.routes.workspace,revision:current.routes.revision,change});
        const secret="synthetic-window-test-key";
        const saved=await change({kind:"add",provider:"openrouter",model:"openrouter/free",key:secret,confirmed:true});
        const updated=await window.kyro({type:"routes",workspace:saved.routes.workspace,revision:saved.routes.revision,
          change:{kind:"add",provider:"gemini",model:"gemini-3.1-flash-lite",key:secret+"-second",confirmed:true}});
        return updated.routes.custom && updated.routes.items.length===2 &&
          updated.routes.items.every(item=>item.source==="Saved key") && !JSON.stringify(updated).includes(secret);
      })()`);
      if(!verified) throw Error("Protected provider settings failed");
      const fs=require("node:fs");
      const scope=fs.readdirSync(path.join(temporary,"providers"))[0].split(".")[0];
      if(!scope || JSON.parse(await vault(scope)).rows[1]?.key!=="synthetic-window-test-key-second")throw Error("Protected provider settings unreadable");
      await vault(scope,"");
      console.log("OS-protected provider settings ready.");
      await web.executeJavaScript(`(async()=>{
        const wait=async test=>{
          for(let i=0;i<150;i++){
            if(test())return;
            await new Promise(resolve=>setTimeout(resolve,50));
          }
          throw Error("Website control missing");
        };
        document.querySelector("#goal").value="run this website here";
        document.querySelector("#send").click();
        const run=()=>[...document.querySelectorAll("#content button")].find(b=>b.textContent==="Approve and run");
        await wait(run);
        run().click();
        await wait(()=>document.querySelector("#tab").textContent==="Live preview");
      })()`);
      const isolated=await site.contents()?.executeJavaScript(`
        document.querySelector("main").textContent==="Live sample" &&
        typeof window.kyro==="undefined" && typeof require==="undefined" && typeof process==="undefined"
      `);
      if(!isolated)throw Error("Website preview unavailable or not isolated");
      await web.executeJavaScript(`[...document.querySelectorAll("#tools button")].find(b=>b.textContent==="Stop").click()`);
      await web.executeJavaScript('window.kyro({type:"state"})');
      if(site.contents())throw Error("Website view still running");
      console.log("Local website preview, script isolation and stop control ready.");
      await web.executeJavaScript("writing.then(()=>true)");
      const chatDir=path.join(temporary,"chats");
      const chatFile=fs.readdirSync(chatDir).find(file=>file.endsWith(".bin"));
      if(!chatFile || fs.readFileSync(path.join(chatDir,chatFile)).includes("run this website here"))
        throw Error("Expected a protected desktop chat");
      const restored=JSON.parse(await vault(chatFile.slice(0,-4)));
      if(restored.threads[0].lines[0]?.text!=="run this website here")throw Error("Missing saved chat");
      console.log("Protected chat storage ready.");
      // Start outside the renderer's request loop to prove the worker notification
      // can bring up the review on its own. Reject the synthetic edit.
      const sample=await dispatch({type:"read",file:"sample.txt"});
      await dispatch({type:"save",file:"sample.txt",hash:sample.value.hash,body:"Review only"});
      await web.executeJavaScript(`(async()=>{
        for(let i=0;i<100;i++){
          const dialog=document.querySelector("#actionReview");
          if(dialog.open && dialog.textContent.includes("Review only")){
            document.querySelector("#reviewReject").click();
            return;
          }
          await new Promise(resolve=>setTimeout(resolve,50));
        }
        throw Error("Missing desktop approval notification");
      })()`);
      for(let i=0;i<100 && (await dispatch({type:"state"})).value.active;i++)
        await new Promise(resolve=>setTimeout(resolve,50));
      const status=(await dispatch({type:"state"})).value;
      if(status.outcome?.status!=="failed" || (await dispatch({type:"read",file:"sample.txt"})).value.body!=="Hello KYRO")
        throw Error("Rejected approval changed the sample");
      console.log("Desktop approval notification and rejection ready.");
      const frame=await web.capturePage();
      if(frame.isEmpty()) throw new Error("Empty desktop frame");
      const metrics=app.getAppMetrics();
      console.log("Desktop window, explorer and Node bridge ready.");
      console.log("Electron processes",metrics.length,"combined working sets (MiB)",
        Math.round(metrics.reduce((total,item)=>total+item.memory.workingSetSize,0)/1024));
      app.quit();
    }
    else app.exit(1);
  }
}).catch(error=>{console.error(error.message);app.exit(1);});
app.on("window-all-closed",()=>app.quit());
