import { categories, type MemoryEntry, type ProjectMemory } from "./store.js";

const help=[
  "Use add CATEGORY TEXT, list [PAGE], find WORDS, show ID, edit ID TEXT, expire ID or delete ID.",
  "Categories include "+categories.join(", ")+".",
  "Use short, non-sensitive notes. Relevant notes may reach configured models. Session notes disappear on exit.",
].join("\n");

function summary(entry:MemoryEntry) {
  return entry.id+" | "+entry.category+" | "+(entry.stale ? "stale" : "active")+" | "+entry.body.slice(0,140);
}

export function memoryCommand(memory:ProjectMemory,owner:string,workspace:string,input:string) {
  const [command="",...parts]=input.trim().split(/\s+/);
  const [id="",...rest]=parts;
  if (!command || command==="help") return help;
  if (/[\r\n]/.test(input)) throw new Error("Use one command per line.");
  if (command==="add") {
    const saved=memory.add(owner,workspace,id,rest.join(" "));
    return "Saved "+saved+" in this workspace. Relevant notes may reach configured models.";
  }
  if (command==="edit" || command==="expire" || command==="delete") {
    if (!id || (command!=="edit" && rest.length)) return help;
    memory.change(owner,workspace,id,command,rest.join(" "));
    return (command==="edit" ? "Updated " : command==="expire" ? "Expired " : "Deleted ")+id;
  }
  if (command==="show" && id && !rest.length) {
    const entry=memory.list(owner,workspace).find(row=>row.id===id);
    if (!entry) throw new Error("Memory unavailable.");
    return [entry.id+" | "+entry.category+" | "+(entry.stale ? "stale" : "active"),
      "Owner "+owner+" | workspace "+workspace,
      "Source "+entry.source+" user | created "+new Date(entry.created).toISOString(),
      "Updated "+new Date(entry.updated).toISOString()+" | valid until "+
        (entry.expires===null ? "session ends" : new Date(entry.expires).toISOString()),entry.body].join("\n");
  }
  if (command==="find" && id) {
    const results=memory.find(owner,workspace,parts.join(" "));
    return results.slice(0,10).map(summary).join("\n") || "No active matches.";
  }
  if (command==="list" && !rest.length && (!id || /^[1-9]\d?$/.test(id))) {
    const rows=memory.list(owner,workspace);
    if (!rows.length) return "No memory in this workspace.";
    const page=Number(id || 1), pages=Math.ceil(rows.length/10);
    if (page>pages) throw new Error("Choose a page from 1 to "+pages+".");
    return ["Page "+page+" of "+pages,...rows.slice((page-1)*10,page*10).map(summary)].join("\n");
  }
  return help;
}
