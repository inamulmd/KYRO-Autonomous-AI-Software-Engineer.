// A separate Node process keeps project plugins out of KYRO's worker and credential store.
const fs=require("node:fs");
const http=require("node:http");
const path=require("node:path");
const {pathToFileURL}=require("node:url");
const host="127.0.0.1";
const root=process.cwd();
process.once("disconnect",()=>process.exit(0));

const mime={".html":"text/html; charset=utf-8",".css":"text/css",".js":"text/javascript",".mjs":"text/javascript",
  ".svg":"image/svg+xml",".ico":"image/x-icon",".jpg":"image/jpeg",".jpeg":"image/jpeg",".webp":"image/webp",".png":"image/png",
  ".gif":"image/gif",".woff":"font/woff",".woff2":"font/woff2",".mp3":"audio/mpeg",".mp4":"video/mp4",".glb":"model/gltf-binary"};
function staticFile(req,res){
  try{
    if(req.method!=="GET" || req.headers.host!==host+":"+req.socket.localPort)throw Error();
    const url=decodeURIComponent(req.url.split("?")[0]);
    const file=url==="/"?"index.html":url.slice(1);
    const type=mime[path.extname(file).toLowerCase()];
    if(!type || !url.startsWith("/"))throw Error();
    let target=root;
    for(const segment of file.split("/")){
      if(!/^[\w-][\w. -]*$/.test(segment) || /[. ]$/.test(segment) ||
        /^(?:node_modules|credentials?|secrets?|private)(?:[.-]|$)/i.test(segment))throw Error();
      target=path.join(target,segment);
      if(fs.lstatSync(target).isSymbolicLink())throw Error();
    }
    const info=fs.lstatSync(target);
    if(!info.isFile() || info.nlink!==1)throw Error();
    res.writeHead(200,{"Content-Type":type,"Cache-Control":"no-store","X-Content-Type-Options":"nosniff"});
    fs.createReadStream(target).on("error",()=>res.destroy()).pipe(res);
  }catch{res.writeHead(404).end();}
}
async function serve(){
  let server;
  if(process.argv[2]==="vite"){
    const {createServer}=await import(pathToFileURL(path.join(root,"node_modules/vite/dist/node/index.js")).href);
    const app=await createServer({root,base:"/",logLevel:"silent",server:{host,port:0,open:false,strictPort:true,https:false,cors:false}});
    await app.listen();
    server=app.httpServer;
  }else{
    server=http.createServer(staticFile);
    await new Promise((resolve,reject)=>server.once("error",reject).listen(0,host,resolve));
  }
  const address=server.address();
  if(!address || address.address!==host)throw Error();
  process.send(address.port);
}
serve().catch(()=>process.exit(1));
