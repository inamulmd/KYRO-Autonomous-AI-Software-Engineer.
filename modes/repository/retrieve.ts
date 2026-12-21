import path from "node:path";
import { terms, type Entry, type Kind, type RepositoryIndex } from "./index.js";

const noise = new Set(("the and for from with into when this that then should would must you your how where why "+
  "what add create change update fix implement allow make handle support behavior return fail error failed "+
  "expected actual equal assertion test tests unit spec file src dist code project function type typescript "+
  "javascript node module new use check run true false input output string number ts js mjs tsx").split(" "));

function keywords(query:string) {
  return [...terms(query.slice(0,5000))].filter(word=>!noise.has(word)).slice(0,64);
}

function ranked(index:RepositoryIndex,query:string) {
  const words=keywords(query);
  const scores=new Map<Entry,number>();
  const add=(entry:Entry,n:number)=>scores.set(entry,(scores.get(entry) ?? 0)+n);
  const literal=query.toLowerCase().replaceAll("\\","/");
  for (const word of words) {
    const matches=index.matches(word);
    const weight=1+Math.log((index.size+1)/(matches.size+1));
    for (const file of matches) {
      const entry=index.get(file)!;
      const boost=entry.pathTerms.has(word) ? 4 : entry.symbolTerms.has(word) ? 3 : 1;
      add(entry,weight*boost);
    }
  }
  for (const entry of index.files()) {
    const file=entry.path.toLowerCase();
    if (literal.includes(file)) add(entry,100);
    else if (literal.includes(path.posix.basename(file))) add(entry,30);
    if (entry.kind==="instruction") scores.delete(entry);
    if (entry.kind==="document" && scores.has(entry)) scores.set(entry,scores.get(entry)!*0.4);
  }
  // One hop only. A test can locate an otherwise unnamed implementation and vice versa.
  for (const [entry,score] of [...scores]) {
    const neighbors = [...entry.importsLocal,...entry.importedBy];
    for (const file of neighbors) {
      const other=index.get(file)!;
      const paired = entry.kind==="source" && other.kind==="test" || entry.kind==="test" && other.kind==="source";
      add(other,score*(paired ? 0.55 : 0.15)/Math.sqrt(Math.max(1,neighbors.length)));
    }
  }
  const sorted=[...scores].sort(([a,ma],[b,mb])=>mb-ma || (a.path<b.path ? -1 : 1));
  const first=sorted[0]?.[0];
  if (!first) return [];
  const pair = first.kind==="source" ? "test" : first.kind==="test" ? "source" : "";
  const candidates=sorted.filter(([entry,score])=>entry.kind===pair && score>=sorted[0]![1]*0.08);
  const links=new Set([...first.importedBy,...first.importsLocal]);
  const companion=candidates.find(([entry,score])=>links.has(entry.path) && score>=candidates[0]![1]*0.5)
    ?? candidates[0];
  return [...new Set([first,...(companion ? [companion[0]] : []),...sorted.map(([entry])=>entry)])].slice(0,6);
}

function instructions(index:RepositoryIndex,entries:Entry[]) {
  return [...index.files()].filter(e=>{
    if (e.kind!=="instruction") return false;
    const scope=path.posix.dirname(e.path);
    return scope==="." || scope===".github" || entries.some(entry=>entry.path.startsWith(scope+"/"));
  }).sort((a,b)=>b.path.split("/").length-a.path.split("/").length || a.path.localeCompare(b.path));
}

function focus(entry:Entry,words:string[],query:string) {
  const offset=query.replaceAll("\\","/").indexOf(entry.path);
  if (offset>=0) {
    const hint=/^[:(](\d+)/.exec(query.slice(offset+entry.path.length));
    if (hint) return Math.max(0,Math.min(entry.lines.length-1,Number(hint[1])-1));
  }
  let best=0, highest=0;
  const symbols=new Set(entry.declarations.map(d=>d.line));
  for (const [i,line] of entry.lines.entries()) {
    const lower=line.toLowerCase();
    const matches=words.filter(word=>lower.includes(word)).length;
    const score=matches*(symbols.has(i+1) ? 1.5 : 1);
    if (score>highest) { highest=score; best=i; }
  }
  return best;
}

interface Section {path:string;kind:Kind;line:number;text:string}
const bytes=(value:unknown)=>Buffer.byteLength(JSON.stringify(value));
function excerpt(entry:Entry,anchor:number,limit:number,words:string[]):Section|undefined {
  let first=anchor, last=anchor;
  const part:Section={path:entry.path,kind:entry.kind,line:anchor+1,text:entry.lines[anchor]!};
  if (bytes(part)>limit) {
    // Truncate by Unicode code point and measure the escaped JSON, including metadata.
    const lower=part.text.toLowerCase();
    const matches=words.map(word=>lower.indexOf(word)).filter(i=>i>=0);
    const start=matches.length ? Math.min(...matches) : 0;
    const chars=Array.from(part.text);
    const center=Array.from(part.text.slice(0,start)).length;
    const window=(size:number)=>{
      const from=Math.max(0,Math.min(chars.length-size,center-Math.floor(size/3)));
      return chars.slice(from,from+size).join("");
    };
    let lo=0,hi=Math.min(chars.length,limit);
    while (lo<hi) {
      const mid=Math.ceil((lo+hi)/2);
      part.text=window(mid);
      if (bytes(part)<=limit) lo=mid;
      else hi=mid-1;
    }
    part.text=window(lo);
  } else {
    let remaining=limit-bytes(part);
    while (first>0 || last<entry.lines.length-1) {
      const up=first>0 && (last===entry.lines.length-1 || (anchor-first)*2<=last-anchor);
      // Quotation marks around each line cost as much as the escaped newline.
      const cost=bytes(entry.lines[up ? first-1 : last+1]);
      if (cost>remaining) break;
      remaining-=cost;
      if (up) first--; else last++;
    }
    part.line=first+1;
    part.text=entry.lines.slice(first,last+1).join("\n");
  }
  return part.text.trim() && bytes(part)<=limit ? part : undefined;
}

// The budget includes paths, labels, line numbers, JSON escaping and delimiters.
export function retrieve(index:RepositoryIndex,query:string,budget=8192) {
  if (!Number.isInteger(budget) || budget<128 || budget>65536) throw new Error("Context budget must be 128 to 65536 bytes");
  const selected=ranked(index,query);
  const rules=instructions(index,selected.slice(0,2)).slice(0,3);
  const order=[...selected.slice(0,2),...rules,...selected.slice(2)];
  const sections:Section[]=[];
  const words=keywords(query);
  for (const [i,entry] of order.entries()) {
    const available=budget-bytes(sections)-(sections.length ? 1 : 0);
    const reserve=Math.max(0,Math.min(2,order.length)-i-1)*Math.min(220,Math.floor(budget/3));
    const cap=entry.kind==="instruction" ? 900 : i<2 && order.length>1 ?
      Math.max(160,Math.floor(budget*(rules.length ? 0.37 : 0.48))) : 3600;
    const limit=Math.min(available-reserve,cap);
    if (limit<64) continue;
    const part=excerpt(entry,focus(entry,words,query),limit,words);
    if (part && bytes([...sections,part])<=budget) sections.push(part);
  }
  return {sections,bytes:bytes(sections),budget};
}

export function hints(index:RepositoryIndex,query:string) {
  const selected=ranked(index,query);
  const files=[...selected.slice(0,4),...instructions(index,selected.slice(0,4)).slice(0,3)];
  const lines:string[]=[];
  for (const entry of files) {
    const symbols=entry.declarations.slice(0,4).map(s=>s.name+"@"+s.line).join(", ");
    const item=entry.kind+" "+entry.path+(symbols ? " "+symbols : "");
    if (Buffer.byteLength([...lines,item].join("\n"))<=1200) lines.push(item);
  }
  return lines.join("\n");
}

export function architecture(index:RepositoryIndex) {
  const files=[...index.files()];
  const areas=new Map<string,number>();
  const external=new Set<string>();
  for (const file of files) {
    const area=file.path.includes("/") ? file.path.split("/")[0]! : "(root)";
    areas.set(area,(areas.get(area) ?? 0)+1);
    for (const spec of file.imports) if (!spec.startsWith(".") && !spec.startsWith("node:")) external.add(spec);
  }
  const core=files.filter(f=>f.kind==="source").sort((a,b)=>b.importedBy.length-a.importedBy.length).slice(0,8);
  return [
    index.size+" files, "+files.filter(f=>f.kind==="test").length+" tests, "+
      files.reduce((n,f)=>n+f.importsLocal.length,0)+" local imports",
    "Areas: "+[...areas].slice(0,14).map(([k,v])=>k+" ("+v+")").join(", "),
    "External imports: "+[...external].sort().slice(0,16).join(", "),
    "Instruction files: "+files.filter(f=>f.kind==="instruction").map(f=>f.path).join(", "),
    "Most referenced modules",
    ...core.map(f=>f.path+" ("+f.importedBy.length+" dependents) -> "+(f.importsLocal.slice(0,4).join(", ") || "-")),
    ...(index.stats.truncated ? ["Partial map: indexing limit reached."] : []),
  ].join("\n");
}
