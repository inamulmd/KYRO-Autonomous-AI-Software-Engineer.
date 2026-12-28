const {WebContentsView,session}=require("electron");
const {randomUUID}=require("node:crypto");

// Only the worker can supply the loopback origin. The preview has no KYRO preload.
function websiteView(win){
  let current;
  async function resize(){
    const view=current;
    if(!view || win.isDestroyed())return;
    const bounds=await win.webContents.executeJavaScript('document.getElementById("content").getBoundingClientRect().toJSON()');
    if(view!==current || win.isDestroyed())return;
    const scale=win.webContents.getZoomFactor();
    const rect=Object.fromEntries(["x","y","width","height"].map(k=>[k,Math.round(bounds[k]*scale)]));
    view.setBounds(rect);
  }
  const fit=()=>{void resize().catch(()=>{});};
  win.on("resize",fit);
  win.webContents.on("zoom-changed",fit);
  function close(){
    const view=current;
    current=undefined;
    if(!view)return;
    if(!win.isDestroyed())win.contentView.removeChildView(view);
    if(!view.webContents.isDestroyed())view.webContents.close();
  }
  win.once("closed",close);
  async function show(origin){
    if(!/^http:\/\/127\.0\.0\.1:\d{1,5}$/.test(origin))throw Error();
    close();
    const isolated=session.fromPartition("site-"+randomUUID(),{cache:false});
    isolated.setPermissionRequestHandler((_web,_name,reply)=>reply(false));
    isolated.setPermissionCheckHandler(()=>false);
    isolated.on("will-download",event=>event.preventDefault());
    isolated.webRequest.onBeforeRequest(({url},reply)=>{
      const allowed=url.startsWith(origin+"/") || url.startsWith(origin.replace("http:","ws:")+"/") ||
        url.startsWith("blob:"+origin+"/") || url.startsWith("data:") || url==="about:blank";
      reply({cancel:!allowed});
    });
    const view=current=new WebContentsView({webPreferences:{
      session:isolated,sandbox:true,contextIsolation:true,nodeIntegration:false,webSecurity:true,webviewTag:false,devTools:false,
    }});
    const page=view.webContents;
    page.setWindowOpenHandler(()=>({action:"deny"}));
    page.on("will-attach-webview",event=>event.preventDefault());
    page.on("will-navigate",event=>{if(!event.url.startsWith(origin+"/"))event.preventDefault();});
    await resize();
    if(view!==current)throw Error();
    win.contentView.addChildView(view);
    await page.loadURL(origin+"/");
    if(view!==current)throw Error();
  }
  return {show,close,fit,reload:()=>current?.webContents.reloadIgnoringCache(),contents:()=>current?.webContents};
}
module.exports=websiteView;
