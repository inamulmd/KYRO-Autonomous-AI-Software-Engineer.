import {build} from "esbuild";
import fs from "node:fs";
import path from "node:path";
import {fileURLToPath} from "node:url";

process.chdir(fileURLToPath(new URL(".",import.meta.url)));
const options={absWorkingDir:process.cwd(),platform:"node",bundle:true,target:"node22",minify:true,legalComments:"inline",metafile:true};
await build({entryPoints:["../desktop/workspace-intent.ts"],platform:"browser",target:"es2022",
  bundle:true,format:"iife",globalName:"kyroIntent",outfile:"media/workspace-intent.js"});
const engine=await build({...options,entryPoints:["src/engine.ts"],format:"esm",outfile:"dist/engine.mjs",
  banner:{js:"import {createRequire as kyroRequire} from 'node:module';const require=kyroRequire(import.meta.url);"},
  plugins:[{name:"no-dotenv",setup(b){
    b.onResolve({filter:/^dotenv\/config$/},()=>({path:"empty",namespace:"no-env"}));
    b.onLoad({filter:/.*/,namespace:"no-env"},()=>({contents:""}));
  }}]});
const extension=await build({...options,entryPoints:["src/extension.ts"],format:"cjs",
  external:["vscode"],outfile:"dist/extension.cjs"});
const packages=new Map();
for(const build of [engine,extension])for(const file of Object.keys(build.metafile.inputs)){
  const match=file.match(/^(.*node_modules\/(?:@[^/]+\/)?[^/]+)\//);
  if(!match)continue;
  const dir=match[1],pkg=JSON.parse(fs.readFileSync(path.join(dir,"package.json")));
  const license=fs.readdirSync(dir).find(f=>/^licen[sc]e(?:\.|$)/i.test(f));
  packages.set(pkg.name+" "+pkg.version,license?fs.readFileSync(path.join(dir,license),"utf8"):pkg.license);
}
fs.writeFileSync("THIRD_PARTY_NOTICES.txt",[...packages].sort().map(([p,l])=>p+"\n"+l).join("\n\n"));
console.log("Built the VS Code host and isolated KYRO engine.");
