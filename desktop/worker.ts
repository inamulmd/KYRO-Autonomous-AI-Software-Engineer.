import "dotenv/config";
import {Desktop} from "./controller.js";
import {TaskStore} from "../modes/task-store.js";
import {cleanDisplay} from "../modes/git/review.js";

const store=new TaskStore(process.env.KYRO_SMOKE_DIR);
const app=new Desktop(store);
if (process.env.KYRO_DESKTOP_FOLDER) app.open(process.env.KYRO_DESKTOP_FOLDER);
process.on("message",async (packet:{id:number;request:unknown;folder?:string})=>{
  let response;
  try {
    response={id:packet.id,value:packet.folder ? app.open(packet.folder) : await app.dispatch(packet.request)};
  } catch (error) {
    response={id:packet.id,error:cleanDisplay(error instanceof Error ? error.message : "Desktop operation failed").slice(0,800)};
  }
  if (process.connected) process.send?.(response,()=>{});
});
process.once("disconnect",async()=>{
  await app.close();
  store.close();
});
