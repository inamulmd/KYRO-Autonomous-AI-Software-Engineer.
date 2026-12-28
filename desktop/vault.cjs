const {app,safeStorage}=require("electron");
const fs=require("node:fs/promises");
const path=require("node:path");
const {randomUUID}=require("node:crypto");

// Only the Node worker can access this channel. No plaintext fallback or renderer read.
async function vault(scope,value){
  await app.whenReady();
  if(!/^(?:shared|legacy|(?:chat-)?[a-f0-9]{64})$/.test(scope))throw Error("Invalid scope");
  const dir=path.join(app.getPath("userData"),scope.startsWith("chat-")?"chats":"providers");
  if(scope==="legacy"){
    try{return JSON.stringify((await fs.readdir(dir)).filter(f=>/^[a-f0-9]{64}\.bin$/.test(f)).map(f=>f.slice(0,64)));}
    catch(error){if(error.code==="ENOENT")return "[]";throw error;}
  }
  const file=path.join(dir,scope+".bin");
  let bytes;
  if(value===undefined){
    try {bytes=await fs.readFile(file);}
    catch(error){if(error.code==="ENOENT")return null;throw error;}
  }
  if(!await safeStorage.isAsyncEncryptionAvailable() ||
     process.platform==="linux" && ["basic_text","unknown"].includes(safeStorage.getSelectedStorageBackend())){
    throw Error("OS secure storage unavailable");
  }
  if(bytes) return (await safeStorage.decryptStringAsync(bytes)).result;
  if(value===""){
    await fs.rm(file,{force:true});
    return null;
  }
  if(typeof value!=="string" || Buffer.byteLength(value)>4*1024*1024)throw Error("Invalid settings");
  const encrypted=await safeStorage.encryptStringAsync(value);
  await fs.mkdir(dir,{recursive:true,mode:0o700});
  const temp=path.join(dir,randomUUID()+".tmp");
  try {
    await fs.writeFile(temp,encrypted,{flag:"wx",mode:0o600});
    await fs.rename(temp,file);
  } finally {await fs.rm(temp,{force:true});}
  return null;
}
module.exports=vault;
