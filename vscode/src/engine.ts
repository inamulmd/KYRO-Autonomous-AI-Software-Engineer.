import {parentPort,workerData} from "node:worker_threads";
import {Desktop} from "../../desktop/controller.js";
import {TaskStore} from "../../modes/task-store.js";
import {cleanDisplay} from "../../modes/git/review.js";

const port=parentPort!;
const store=new TaskStore(workerData.directory);
let seq=0;
const pending=new Map<number,(message:{error?:string;value?:string})=>void>();

// Only the extension host has access to SecretStorage. The webview has
// neither this channel nor a general-purpose command or filesystem bridge.
function secret(scope:string,value?:string){
  const ticket=++seq;
  return new Promise<string|null>((resolve,reject)=>{
    const timeout=setTimeout(()=>{
      pending.delete(ticket);
      reject(Error("Secret storage timed out."));
    },15000);
    pending.set(ticket,result=>{
      clearTimeout(timeout);
      pending.delete(ticket);
      if(result.error)reject(Error("Secret storage unavailable."));
      else resolve(result.value ?? null);
    });
    port.postMessage({ticket,scope,value});
  });
}
const app=new Desktop(store,undefined,{
  load:secret,list:async()=>[],
  save:async(scope,value)=>{await secret(scope,value);},
},"vscode");
app.onApprovalChange=app.onRoutingChange=()=>port.postMessage({refresh:true});
port.on("message",async packet=>{
  if(packet.ticket){pending.get(packet.ticket)?.(packet);return;}
  const {id,request}=packet;
  try{
    if(request.type==="close"){
      await app.close();
      store.close();
      port.postMessage({id,value:true});
      port.close();
      return;
    }
    const value=request.type==="open" ? await app.open(request.folder) : await app.dispatch(request);
    port.postMessage({id,value});
  }catch(e){
    port.postMessage({id,error:cleanDisplay(e instanceof Error?e.message:"KYRO operation failed").slice(0,800)});
  }
});
