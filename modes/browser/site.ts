import fs from "node:fs";
import path from "node:path";
import http from "node:http";
import {randomUUID} from "node:crypto";
import {z} from "zod";
import {redact} from "../../ai/providers.js";
import {existingProject,plainFile} from "../project/destination.js";
import {sensitivePath} from "../git/review.js";

const manifest="kyro.browser.json";
const mime:Record<string,string>={
  ".html":"text/html; charset=utf-8",".css":"text/css; charset=utf-8",
  ".js":"text/javascript; charset=utf-8",".mjs":"text/javascript; charset=utf-8",
  ".png":"image/png",".jpg":"image/jpeg",".jpeg":"image/jpeg",".webp":"image/webp",
  ".svg":"image/svg+xml",".woff2":"font/woff2",".ico":"image/x-icon",
};
const asset=z.string().max(160).regex(/^(?:[\w-]+\/)*[\w-][\w.-]*\.[a-z0-9]+$/)
  .refine(name=>Object.hasOwn(mime,path.posix.extname(name)) && !sensitivePath(name) &&
    !/(?:^|\/)(?:node_modules|con|prn|aux|nul|com\d|lpt\d)(?:[./]|$)/i.test(name));
const selector=z.string().trim().min(1).max(200).refine(s=>!/[\\\x00-\x1f]|>>/.test(s));
const value=z.string().min(1).max(300).regex(/^[^\x00-\x1f]+$/);
const flowSchema=z.strictObject({
  files:z.array(asset).min(1).max(80),
  steps:z.array(z.discriminatedUnion("action",[
    z.strictObject({action:z.literal("goto"),path:z.string().max(170).regex(/^\/(?:[\w-]+\/)*[\w.-]*$/)}),
    z.strictObject({action:z.literal("inspect"),selector}),
    z.strictObject({action:z.literal("click"),selector}),
    z.strictObject({action:z.literal("fill"),selector,value}),
    z.strictObject({action:z.literal("expect"),selector,text:value}),
  ])).min(2).max(24),
}).refine(flow=>flow.steps[0]?.action==="goto" && flow.steps.at(-1)?.action==="expect" &&
  new Set(flow.files.map(s=>s.toLowerCase())).size===flow.files.length &&
  flow.steps.every(step=>step.action!=="goto" || flow.files.includes(step.path==="/" ? "index.html" : step.path.slice(1))));
export type Flow=z.infer<typeof flowSchema>;

export function buildSite(workspace:string) {
  const project=existingProject(workspace);
  const read=(name:string,limit:number)=>{
    const file=plainFile(project.dir,name);
    if (fs.statSync(file).size>limit) throw new Error("Browser input exceeds the size limit.");
    return fs.readFileSync(file);
  };
  const config=read(manifest,32768);
  let flow:Flow;
  try {
    const raw=new TextDecoder("utf-8",{fatal:true}).decode(config);
    flow=flowSchema.parse(JSON.parse(raw));
    if (redact(raw)!==raw || redact(JSON.stringify(flow))!==JSON.stringify(flow)) throw new Error();
  } catch { throw new Error("Invalid kyro.browser.json. Check allowed files, steps and test data without credentials."); }
  const files=new Map<string,Buffer>();
  let total=0;
  for (const name of flow.files) {
    const body=read(name,2*1024*1024);
    if ((total+=body.length)>12*1024*1024) throw new Error("Browser site exceeds 12 MiB.");
    if (/\.(?:html|css|m?js|svg)$/.test(name)) {
      const text=new TextDecoder("utf-8",{fatal:true}).decode(body);
      if (redact(text)!==text || text.includes("\0") || /-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(text)) {
        throw new Error("Sensitive or invalid site asset blocked.");
      }
    }
    files.set(name,body);
  }
  const check=()=>{
    project.check();
    if (!config.equals(read(manifest,32768))) throw new Error("Browser flow changed since approval.");
    for (const [name,body] of files) {
      if (!body.equals(read(name,2*1024*1024))) throw new Error("Site changed since approval. Review "+name);
    }
  };
  return {root:project.dir,files,flow,check};
}
export type Site=ReturnType<typeof buildSite>;

// Serve only the approved, immutable bytes. No path from an HTTP request reaches the filesystem.
export async function preview(site:Site) {
  const token=randomUUID();
  const server=http.createServer((req,res)=>{
    if (req.method!=="GET" || req.headers["x-kyro-preview"]!==token) {
      res.writeHead(403).end(); return;
    }
    const pathname=req.url?.split("?")[0];
    const file=pathname==="/" ? "index.html" : pathname?.slice(1) ?? "";
    const asset=site.files.get(file);
    if (!asset) {res.writeHead(404).end();return;}
    res.writeHead(200,{
      "Content-Type":mime[path.posix.extname(file)]!,"Cache-Control":"no-store",
      "X-Content-Type-Options":"nosniff","Referrer-Policy":"no-referrer",
      "Content-Security-Policy":"default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; "+
        "img-src 'self' data:; connect-src 'self'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'self'",
    });
    res.end(asset);
  });
  await new Promise<void>((resolve,reject)=>{
    server.once("error",reject);
    server.listen(0,"127.0.0.1",resolve);
  });
  const address=server.address();
  if (!address || typeof address==="string") {server.close();throw new Error("Preview unavailable.");}
  return {origin:"http://127.0.0.1:"+address.port,token,close:()=>new Promise<void>(resolve=>{
    server.close(()=>resolve());
    server.closeAllConnections();
  })};
}
