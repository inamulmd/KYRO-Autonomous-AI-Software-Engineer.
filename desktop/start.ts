import {mkdtempSync,rmSync,mkdirSync,writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {spawn} from "node:child_process";
import {createRequire} from "node:module";
import path from "node:path";
import {fileURLToPath} from "node:url";

const electron:string=createRequire(import.meta.url)("electron");
const dir=path.dirname(fileURLToPath(import.meta.url));
const smoke=process.argv[2]==="--smoke";
const temp=smoke?mkdtempSync(path.join(tmpdir(),"kyro-window-")):undefined;
const folder=temp ? path.join(temp,"sample") : process.argv[2] ? path.resolve(process.argv[2]) : "";
if(temp){
  mkdirSync(folder);
  writeFileSync(path.join(folder,"sample.txt"),"Hello KYRO");
  writeFileSync(path.join(folder,"index.html"),'<main>Sample</main><script src="/app.js"></script>');
  writeFileSync(path.join(folder,"app.js"),'document.querySelector("main").textContent="Live sample";');
}
const env={...process.env};
delete env.ELECTRON_RUN_AS_NODE;
delete env.NODE_OPTIONS;
if(!smoke) console.log("Opening KYRO Desktop...");
const child=spawn(electron,[dir],{
  env:{...env,KYRO_DESKTOP_NODE:process.execPath,KYRO_DESKTOP_FOLDER:folder,
    KYRO_DESKTOP_SMOKE:smoke?"1":"",KYRO_SMOKE_DIR:temp},
  // Windows can apply the launcher's hide flag to Electron's first window.
  stdio:"inherit",windowsHide:smoke,
});
const timer=smoke ? setTimeout(()=>{console.error("Desktop smoke test timed out");child.kill();},30000) : undefined;
child.once("error",()=>console.error("Could not launch Electron. Run npm run desktop:install."));
child.once("close",code=>{
  clearTimeout(timer);
  if(temp)rmSync(temp,{recursive:true,force:true,maxRetries:6,retryDelay:250});
  process.exitCode=code ?? 1;
});
