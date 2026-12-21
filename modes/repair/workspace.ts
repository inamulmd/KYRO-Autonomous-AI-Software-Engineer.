import fs from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { contentDigest } from "../agent/action-tracker.js";
import { existingProject, plainFile } from "../project/destination.js";
import { scaffold } from "../project/template.js";

const tests = /(?:^|\/)(?:__tests__|tests?|specs?)\/|(?:^|[./_-])(?:test|spec)(?:[._-]|$)/i;
const unit = /\.(?:test|spec)\.[cm]?js$/i;
export type Files = Map<string,string>;

function read(root:string) {
  const files: Files = new Map();
  let bytes = 0;
  function add(name:string) {
    const file = plainFile(root,name);
    const size = fs.statSync(file).size;
    if (files.size>=150 || size>512_000 || (bytes+=size)>2_000_000) throw new Error("Repair input size limit reached");
    const input = fs.readFileSync(file);
    const text = input.toString("utf8");
    if (!Buffer.from(text).equals(input) || text.includes("\0")) throw new Error("Expected UTF-8 text: "+name);
    files.set(name,text);
  }
  function walk(folder:string,depth=0) {
    if (depth>12) throw new Error("Project nesting limit reached");
    const directory = path.join(root,folder);
    if (!fs.lstatSync(directory).isDirectory()) throw new Error("Expected a plain project directory");
    for (const item of fs.readdirSync(directory,{withFileTypes:true})) {
      const name = folder+"/"+item.name;
      if (item.isSymbolicLink()) throw new Error("Linked project paths are not supported");
      if (item.isDirectory()) walk(name,depth+1);
      else if (/\.(?:[cm]?[jt]s|json)$/i.test(name)) add(name);
    }
  }
  add("package.json");
  add("tsconfig.json");
  walk("src");
  for (const item of fs.readdirSync(root)) {
    if (["test","tests","__tests__"].includes(item)) walk(item);
    if (unit.test(item) || item==="package-lock.json") add(item);
  }
  return files;
}

export function editable(name:string,body:string) {
  return /^src\/(?:[\w.-]+\/)*[\w.-]+\.ts$/.test(name) && !tests.test(name) &&
    !name.endsWith(".d.ts") && !/node:test|\b(?:describe|it|test)\s*\(/.test(body);
}

export function repairWorkspace(input:string) {
  const target = existingProject(input);
  const root = target.dir;
  const files = read(root);
  const pkg = JSON.parse(files.get("package.json")!);
  const testFiles = [...files.keys()].filter(file=>unit.test(file) ||
    (/^(tests?|__tests__)\//.test(file) && /\.[cm]?js$/i.test(file)));
  if ([...files.keys()].some(file=>tests.test(file) && /\.[cm]?ts$/i.test(file))) {
    throw new Error("TypeScript test files require a separate runner. Use compiled Node.js tests.");
  }
  const http = pkg.scripts?.start==="node dist/server.js" && files.has("src/server.ts");
  if (!http && !testFiles.length) throw new Error("Expected Node.js unit tests or a KYRO HTTP application");
  if (pkg.scripts?.test && !/^node --test$/.test(pkg.scripts.test)) {
    throw new Error("Custom test scripts cannot be verified with the Node.js test runner");
  }
  const check = () => {
    target.check();
    if (!isDeepStrictEqual(read(root),files)) throw new Error("Repair inputs changed. Original tests and source must stay intact.");
  };
  const needsInstall = () => {
    const modules = fs.lstatSync(path.join(root,"node_modules"),{throwIfNoEntry:false});
    if (modules && !modules.isDirectory()) throw new Error("Linked dependency directory refused");
    if (modules || !http || !pkg.devDependencies?.typescript) return false;
    const template = scaffold({stack:"node-ts",name:pkg.name,destination:root});
    if (files.get("package-lock.json")!==template["package-lock.json"] ||
        files.get("package.json")!==template["package.json"] ||
        fs.lstatSync(path.join(root,".npmrc"),{throwIfNoEntry:false})) {
      throw new Error("Missing dependencies. Automatic install requires the original KYRO lockfile and manifest.");
    }
    return true;
  };
  return {root,files,check,testFiles,http,name:String(pkg.name),needsInstall};
}
export type Workspace = ReturnType<typeof repairWorkspace>;

// Compile and run a fresh copy at each attempt. Never reuse stale dist output.
export async function inCopy<T>(workspace:Workspace, run:(dir:string)=>Promise<T>):Promise<T> {
  workspace.check();
  const dir = fs.mkdtempSync(path.join(workspace.root,".kyro-check-"));
  const identity = fs.lstatSync(dir,{bigint:true});
  try {
    for (const [file,body] of workspace.files) {
      const target = path.join(dir,file);
      fs.mkdirSync(path.dirname(target),{recursive:true});
      fs.writeFileSync(target,body,{flag:"wx"});
    }
    const result = await run(dir);
    for (const [file,body] of workspace.files) {
      if (contentDigest(fs.readFileSync(plainFile(dir,file)))!==contentDigest(body)) {
        throw new Error("Verification input was modified during execution");
      }
    }
    workspace.check();
    return result;
  } finally {
    const after = fs.lstatSync(dir,{bigint:true,throwIfNoEntry:false});
    if (after?.isDirectory() && after.ino===identity.ino && after.dev===identity.dev) {
      fs.rmSync(dir,{recursive:true,force:true});
    }
  }
}
