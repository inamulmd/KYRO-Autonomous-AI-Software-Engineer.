import fs from "node:fs";
import path from "node:path";
import { redact, workspaceIdentity } from "../../ai/providers.js";
import { repository } from "./template.js";

function directoryId(dir:string) {
  const info = fs.lstatSync(dir,{bigint:true});
  if (info.isSymbolicLink() || !info.isDirectory()) throw new Error("Expected a plain directory without links or junctions");
  return info.dev+":"+info.ino+":"+info.birthtimeNs;
}

export function directoryChain(dir:string) {
  const root = path.parse(dir).root;
  let current = root;
  return path.relative(root,dir).split(path.sep).filter(Boolean).map(part=>{
    current = path.join(current,part);
    return directoryId(current);
  }).join("/");
}

function empty(dir:string) {
  if (fs.readdirSync(dir).length) throw new Error("Destination must be new or completely empty");
}

// Capture the parent and any empty destination before operator review. Recheck on use.
function validate(input:string) {
  if (!path.isAbsolute(input) || input.trim() !== input || redact(input)!==input ||
      /[\x00-\x1f]/.test(input) || input.split(/[\\/]/).some(p=>p===".." || p===".")) {
    throw new Error("Use an absolute, unambiguous project destination");
  }
  if (process.platform==="win32" && (!/^[a-z]:[\\/]/i.test(input) ||
      input.slice(3).split(/[\\/]/).some(p=>/[<>:"|?*]|[. ]$/.test(p) ||
        /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(p)))) {
    throw new Error("Invalid Windows project destination");
  }
  const dir = path.resolve(input);
  const parent = path.dirname(dir);
  if (dir === parent || dir.split(path.sep).some(p=>[".git",".kyro","node_modules"].includes(p.toLowerCase()))) {
    throw new Error("Protected destination");
  }
  const parentId = directoryChain(parent);
  const repo = workspaceIdentity(repository);
  const identity = workspaceIdentity(dir);
  if (identity === repo || identity.startsWith(repo+path.sep)) throw new Error("Choose a directory outside KYRO");
  return {dir,parent,parentId,identity};
}

export function existingProject(input:string) {
  const {dir,identity} = validate(input);
  const original = directoryChain(dir);
  return {dir,check:()=>{
    if (directoryChain(dir)!==original || workspaceIdentity(dir)!==identity) throw new Error("Repair workspace changed");
  }};
}

export function destination(input:string) {
  const {dir,parent,parentId,identity} = validate(input);
  let id = fs.lstatSync(dir,{throwIfNoEntry:false}) ? directoryId(dir) : undefined;
  if (id) empty(dir);
  const check = () => {
    if (directoryChain(parent)!==parentId || workspaceIdentity(dir)!==identity || (id && id!==directoryId(dir))) {
      throw new Error("Project destination changed since approval");
    }
  };
  return {
    dir, check,
    claim() {
      check();
      if (!id) {
        fs.mkdirSync(dir);
        id = directoryId(dir);
      }
      check();
      empty(dir);
    },
  };
}

export function plainFile(root:string,relative:string) {
  const file = path.join(root,relative);
  directoryChain(path.dirname(file));
  const info = fs.lstatSync(file);
  if (!info.isFile() || info.nlink !== 1) throw new Error("Expected a regular project file: "+relative);
  return file;
}

export function checkScaffold(root:string, files:Readonly<Record<string,string>>, phase:"install"|"build"|"run") {
  const expected = new Set(Object.keys(files).map(file=>file.split("/")[0]));
  if (phase!=="install") expected.add("node_modules");
  if (phase==="run") expected.add("dist");
  const entries = fs.readdirSync(root);
  if (entries.length!==expected.size || entries.some(name=>!expected.has(name))) {
    throw new Error("Unexpected project contents before "+phase);
  }
  for (const [name,contents] of Object.entries(files)) {
    if (!fs.readFileSync(plainFile(root,name)).equals(Buffer.from(contents))) {
      throw new Error("Project file changed since approval: "+name);
    }
  }
  if (fs.readdirSync(path.join(root,"src")).length!==1) throw new Error("Unexpected project source");
}
