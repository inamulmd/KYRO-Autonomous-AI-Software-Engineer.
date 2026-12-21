import fs from "node:fs";
import path from "node:path";
import ignore from "ignore";
import { redact, workspaceIdentity } from "../../ai/providers.js";
import { scan, resolveImport, type Syntax } from "./syntax.js";

const excluded = /^(?:node_modules|dist|build|target|out|vendor|coverage|__pycache__|venv|secrets?|credentials?|generated|tmp|temp)$/i;
const allowed = /\.(?:[cm]?[jt]sx?|md|json|py|rs|go|java|cs|rb|php|c|cpp|h|css|scss|html|vue|svelte|sql|toml|ya?ml)$/i;
const sensitive = /(?:^|[._-])(?:credentials?|secrets?|token|private[-_]?key|id_rsa|service[-_]?account|passwords?|auth[-_]?keys?|min|generated)(?:[._-]|$)|^(?:package-lock|npm-shrinkwrap)\.json$|^pnpm-lock\.yaml$/i;
const instruction = /(?:^|\/)(?:agents|claude|contributing)\.md$|^\.github\/copilot-instructions\.md$/i;
const testFile = /(?:^|\/)(?:tests?|__tests__|specs?)\/|(?:^|\/)(?:test|spec)[-_]|[._-](?:test|spec)s?\./i;
const source = /\.[cm]?[jt]sx?$/i;
const maxFile = 256*1024;
const maxBytes = 8*1024*1024;
const maxFiles = 2000;

export type Kind = "source" | "test" | "instruction" | "document";
export interface Entry extends Syntax {
  path:string;
  kind:Kind;
  stamp:string;
  lines:string[];
  terms:Set<string>;
  pathTerms:Set<string>;
  symbolTerms:Set<string>;
  importsLocal:string[];
  importedBy:string[];
}
type Rule = {base:string;matcher:ReturnType<typeof ignore>};
const empty = ():Syntax=>({declarations:[],references:new Map(),imports:[]});

export function terms(text:string) {
  const split = text.replace(/([a-z0-9])([A-Z])/g,"$1 $2").replace(/([A-Z])([A-Z][a-z])/g,"$1 $2");
  const words = split.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
  return new Set(words.filter(w=>w.length>1 && w.length<=80)
    .map(w=>w.length>4 && /[^s]s$/.test(w) ? w.slice(0,-1) : w));
}

function parse(file:string,body:string,stamp:string):Entry {
  const text = redact(body).replace(/\r\n?/g,"\n");
  const kind:Kind = instruction.test(file) ? "instruction" : testFile.test(file) ? "test" :
    /\.(?:md|json|toml|ya?ml)$/i.test(file) ? "document" : "source";
  const syntax = source.test(file) ? scan(text) : empty();
  const labels=syntax.declarations.map(d=>d.name);
  if (kind==="test") {
    for (const match of text.matchAll(/\b(?:test|it|describe)\s*\(\s*["'`]([^"'\n`]{1,240})["'`]/g)) labels.push(match[1]!);
  }
  return {...syntax,path:file,kind,stamp,lines:text.split("\n"),terms:terms(text),
    pathTerms:terms(file),symbolTerms:terms(labels.join(" ")),
    importsLocal:[],importedBy:[]};
}

function ignored(file:string,rules:Rule[]) {
  for (let i=rules.length-1;i>=0;i--) {
    const {base,matcher}=rules[i]!;
    const rule=matcher.test(file.slice(base.length));
    if (rule.ignored || rule.unignored) return rule.ignored;
  }
  return false;
}

export class RepositoryIndex {
  readonly root:string;
  private readonly identity:string;
  private entries = new Map<string,Entry>();
  private readonly postings = new Map<string,Set<string>>();
  stats = {indexed:0,reused:0,removed:0,skipped:0,bytes:0,truncated:false};

  constructor(root:string) {
    if (!path.isAbsolute(root)) throw new Error("Repository path must be absolute");
    this.root=path.resolve(root);
    this.identity=workspaceIdentity(root);
  }

  refresh(inputs?:ReadonlyMap<string,string>) {
    const next=new Map<string,Entry>();
    const stats={indexed:0,reused:0,removed:0,skipped:0,bytes:0,truncated:false};
    let visited=0;
    const visit = (folder:string,base:string,rules:Rule[],depth:number) => {
      if (depth>24) { stats.truncated=true; return; }
      const info=fs.lstatSync(folder);
      if (!info.isDirectory() || workspaceIdentity(folder)!==this.expected(base)) throw new Error("Linked repository directory");
      const config=path.join(folder,".gitignore");
      const cfg=fs.lstatSync(config,{throwIfNoEntry:false});
      if (cfg) {
        if (!cfg.isFile() || cfg.nlink!==1 || cfg.size>maxFile) throw new Error("Cannot safely load repository ignore rules");
        rules=[...rules,{base,matcher:ignore().add(fs.readFileSync(config,"utf8"))}];
      }
      const items=fs.readdirSync(folder,{withFileTypes:true}).sort((a,b)=>a.name<b.name ? -1 : a.name>b.name ? 1 : 0);
      for (const item of items) {
        if (++visited>20_000 || next.size>=maxFiles) { stats.truncated=true; break; }
        const name=item.name, file=base+name;
        if ((name.startsWith(".") && name!==".github") || excluded.test(name) || sensitive.test(name) ||
            item.isSymbolicLink() || /[\\\u0000-\u001f]/.test(name) || redact(name)!==name ||
            ignored(file+(item.isDirectory()?"/":""),rules)) continue;
        const full=path.join(folder,name);
        if (item.isDirectory()) {
          if (!inputs || [...inputs.keys()].some(key=>key.startsWith(file+"/"))) visit(full,file+"/",rules,depth+1);
          continue;
        }
        if (!item.isFile() || !allowed.test(name) || (inputs && !inputs.has(file))) continue;
        const stat=fs.lstatSync(full,{bigint:true});
        const size=Number(stat.size);
        if (!stat.isFile() || stat.nlink!==1n || size>maxFile || !size) { stats.skipped++; continue; }
        if (stats.bytes+size>maxBytes) { stats.truncated=true; continue; }
        stats.bytes+=size;
        const stamp=[stat.dev,stat.ino,stat.size,stat.mtimeNs,stat.ctimeNs].join(":");
        const cached=this.entries.get(file);
        if (!inputs && cached?.stamp===stamp) {
          stats.reused++;
          next.set(file,cached);
          continue;
        }
        const body=inputs?.get(file) ?? fs.readFileSync(full,"utf8");
        if (body.includes("\0") || body.includes("\ufffd") || /-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(body) ||
            Buffer.byteLength(body)>maxFile) { stats.skipped++; continue; }
        next.set(file,parse(file,body,inputs ? "" : stamp));
        stats.indexed++;
      }
    };
    if (workspaceIdentity(this.root)!==this.identity) throw new Error("Repository identity changed");
    visit(this.root,"",[],0);
    for (const file of this.entries.keys()) if (!next.has(file)) stats.removed++;
    this.stats=stats;
    if (stats.indexed || stats.removed) {
      this.entries=next;
      this.connect();
    }
    return stats;
  }

  private expected(base:string) {
    const full=path.join(this.identity,base).replace(/[\\/]$/,"");
    if (!base) return this.identity;
    return process.platform==="win32" ? full.toLowerCase() : full;
  }

  private connect() {
    this.postings.clear();
    const known=new Set(this.entries.keys());
    for (const entry of this.entries.values()) {
      entry.importedBy=[];
      entry.importsLocal=[...new Set(entry.imports.map(spec=>resolveImport(entry.path,spec,known))
        .filter((file):file is string=>!!file))];
      for (const word of new Set([...entry.terms,...entry.pathTerms])) {
        const group=this.postings.get(word) ?? new Set<string>();
        group.add(entry.path);
        this.postings.set(word,group);
      }
    }
    for (const entry of this.entries.values()) {
      for (const file of entry.importsLocal) this.entries.get(file)!.importedBy.push(entry.path);
    }
  }

  get size() { return this.entries.size; }
  get(file:string) { return this.entries.get(file); }
  files() { return this.entries.values(); }
  matches(term:string):ReadonlySet<string> { return this.postings.get(term) ?? new Set(); }

  search(query:string,limit=30) {
    const needle=query.trim().toLowerCase();
    const hits:{file:string;line:number;text:string}[]=[];
    if (!needle) return hits;
    for (const entry of this.files()) {
      for (const [n,text] of entry.lines.entries()) {
        const start=text.toLowerCase().indexOf(needle);
        if (start<0) continue;
        hits.push({file:entry.path,line:n+1,text:text.slice(Math.max(0,start-60),start+140)});
        if (hits.length>=limit) return hits;
      }
    }
    return hits;
  }

  references(name:string,limit=50) {
    const hits:{file:string;line:number;kind:string}[]=[];
    for (const entry of this.files()) {
      for (const d of entry.declarations) if (d.name===name) hits.push({file:entry.path,line:d.line,kind:d.kind});
      for (const line of entry.references.get(name) ?? []) hits.push({file:entry.path,line,kind:"reference"});
      if (hits.length>=limit) break;
    }
    return hits.slice(0,limit);
  }
}
