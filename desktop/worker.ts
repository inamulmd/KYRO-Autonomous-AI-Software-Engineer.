import "dotenv/config";
import {Desktop} from "./controller.js";
import {TaskStore} from "../modes/task-store.js";
import {cleanDisplay} from "../modes/git/review.js";

const store=new TaskStore(process.env.KYRO_SMOKE_DIR);
let number=0;
const pending=new Map<number,(value:string|null,ok:boolean)=>void>();
function storage(scope:string,value?:string){
  const request=++number;
  return new Promise<string|null>((resolve,reject)=>{
    const timeout=setTimeout(()=>{pending.delete(request);reject(Error("Storage unavailable"));},15000);
    pending.set(request,(result,ok)=>{
      clearTimeout(timeout);
      pending.delete(request);
      if(ok) resolve(result);
      else reject(Error("Protected storage unavailable"));
    });
    process.send!({vault:request,scope,value});
  });
}
const app=new Desktop(store,undefined,{load:scope=>storage(scope),list:async()=>JSON.parse(await storage("legacy") ?? "[]"),save:async(scope,value)=>{await storage(scope,value);}});
app.onApprovalChange=approvalPending=>{
  if(process.connected)process.send!({approvalPending},()=>{});
};
const startup=process.env.KYRO_DESKTOP_FOLDER ? app.open(process.env.KYRO_DESKTOP_FOLDER) : Promise.resolve();
process.on("message",async (packet:{id:number;request:unknown;folder?:string;vault?:number;value:string|null;ok:boolean})=>{
  if(packet.vault){pending.get(packet.vault)?.(packet.value,packet.ok);return;}
  let response;
  try {
    await startup;
    response={id:packet.id,value:packet.folder ? await app.open(packet.folder) : await app.dispatch(packet.request)};
  } catch (error) {
    response={id:packet.id,error:cleanDisplay(error instanceof Error ? error.message : "Desktop operation failed").slice(0,800)};
  }
  if (process.connected) process.send?.(response,()=>{});
});
process.once("disconnect",async()=>{
  await app.close();
  store.close();
});
