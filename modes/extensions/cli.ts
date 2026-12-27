import { confirm } from "@clack/prompts";
import fs from "node:fs";
import path from "node:path";
import { cleanDisplay } from "../git/review.js";
import { catalog, prepareWorkflow, skills } from "./catalog.js";

export async function extensionsCLI(action:string,name:string|undefined,workspace:string) {
  const stop = new AbortController();
  const cancel = ()=>stop.abort();
  process.once("SIGINT",cancel);
  try {
    const root = path.resolve(workspace);
    if (!fs.lstatSync(root).isDirectory()) throw new Error("Expected a plain workspace directory");
    const {workflows,issues} = catalog(root);
    for (const issue of issues) console.error(issue);
    if (action==="list" && !name) {
      console.log("Skills");
      for (const file of skills(root)) console.log(" ",file);
      console.log("Workflows");
      for (const w of workflows) console.log(" ",w.grant.tool,w.version,w.enabled ? "granted" : "disabled");
      if (!workflows.length) console.log("  No compatible plugins found.");
      return;
    }
    if (!["inspect","check","run"].includes(action) || !name) throw new Error("Use list, inspect NAME, check NAME or run NAME");
    const entry = workflows.find(w=>w.grant.tool===name);
    if (!entry) throw new Error("Unknown or incompatible workflow");
    if (action==="inspect") {
      console.log(cleanDisplay("Untrusted server source from "+entry.dir+"\n"+entry.source));
      console.log("Workflow",entry.version,JSON.stringify(entry.steps,null,2));
      console.log("After reviewing the code, merge this grant into ~/.kyro/extensions.json");
      console.log(JSON.stringify({grants:[entry.grant]},null,2));
      return;
    }
    const prepared = prepareWorkflow(root,entry.grant,action==="check");
    if (!process.stdin.isTTY || !process.stdout.isTTY) throw new Error("MCP execution requires an interactive terminal");
    console.log(prepared.preview);
    if (await confirm({message:"Launch this server?",initialValue:false,signal:stop.signal})!==true) {
      throw new Error("Extension declined");
    }
    console.log(await prepared.run(stop.signal));
  } catch (error) {
    console.error(cleanDisplay(error instanceof Error ? error.message : "Extension stopped"));
    process.exitCode = 1;
  } finally {
    process.off("SIGINT",cancel);
  }
}
