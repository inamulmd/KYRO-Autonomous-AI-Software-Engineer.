const {app,BrowserWindow,dialog,ipcMain,session}=require("electron");
const path=require("node:path");
const {pathToFileURL}=require("node:url");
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
const requests=new Map();
let next=0;
worker.on("message",result=>{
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
  const web=win.webContents;
  web.setWindowOpenHandler(()=>({action:"deny"}));
  web.on("will-navigate",event=>event.preventDefault());
  web.on("will-attach-webview",event=>event.preventDefault());
  web.on("will-frame-navigate",event=>{
    if (event.url!=="about:srcdoc" && event.url!=="about:blank") event.preventDefault();
  });
  ipcMain.handle("kyro",async(event,request)=>{
    if (event.sender!==web || event.senderFrame!==web.mainFrame || event.senderFrame.url!==page) throw Error("Invalid sender");
    let folder;
    if (request?.type==="pick") {
      const picked=await dialog.showOpenDialog(win,{title:"Open a trusted workspace",properties:["openDirectory"]});
      if (picked.canceled || !picked.filePaths.length) return {value:null};
      folder=picked.filePaths[0];
    }
    const id=++next;
    return new Promise(resolve=>{
      requests.set(id,resolve);
      worker.send({id,request,folder});
    });
  });
  if (smoke) web.on("console-message",event=>console.log(event.message));
  await win.loadURL(page);
  if (!smoke) win.show();
  else {
    const ready=await web.executeJavaScript(`window.ready.then(async()=>{
      const file=await window.kyro({type:"read",file:"sample.txt"});
      return file.body==="Hello KYRO" && !!document.querySelector("#tree button") &&
        typeof require==="undefined" && typeof process==="undefined";
    })`);
    if (ready) {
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
