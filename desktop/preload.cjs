const {contextBridge,ipcRenderer}=require("electron");
contextBridge.exposeInMainWorld("kyro",async request=>{
  const result=await ipcRenderer.invoke("kyro",request);
  if (result.error) throw new Error(result.error);
  return result.value;
});

contextBridge.exposeInMainWorld("onKyroApproval",listener=>{
  ipcRenderer.on("kyro:approval-changed",()=>listener());
});
