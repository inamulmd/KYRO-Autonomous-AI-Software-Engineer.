import { missingPrefixes, plannedProbe } from "./target-probe.js";
import { contentDigest } from "./action-tracker.js";
import { directoryChain } from "../project/destination.js";
import { assertReviewable, sensitivePath } from "../git/review.js";
import { redact } from "../../ai/providers.js";
import fs from "node:fs";
import path from "node:path";
import { catalog, prepareWorkflow, skills, skillText, type Workflow } from "../extensions/catalog.js";
import { exec } from "node:child_process";
import type { ShellResult } from "./types.js";


import type { AgentConfig, ActionLog } from "./types.js";
import { ActionTracker } from "./action-tracker.js";

const TEXT_EXT = new Set([
  ".ts",
  ".tsx",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  ".json",
  ".md",
  ".mdx",
  ".css",
  ".html",
  ".yml",
  ".yaml",
  ".toml",
  ".txt",
]);

function isProbablyTextFile(filePath: string): boolean {
  const ext = path.extname(filePath).toLowerCase();
  return TEXT_EXT.has(ext) || ext === "";
}

export class ToolExecutor {
  private overlay = new Map<string, string>();
  private deleted = new Set<string>();
  private readonly norm = (rel: string) =>
    path.posix.normalize(rel.split(path.sep).join("/")).replace(/^\.\//, "");

  constructor(
    private readonly tracker: ActionTracker,
    private readonly config: AgentConfig,
  ) {}

  private resolveSafe(rel: string): string {
    const root = this.config.codebasePath;
    if (!rel.trim() || path.isAbsolute(rel) || rel.includes("\0") ||
        (process.platform === "win32" && (rel.includes(":") ||
          rel.split(/[\\/]/).some(part => part !== "." && /[. ]$/.test(part))))) {
      throw new Error("Invalid workspace path");
    }
    this.assertNotExcluded(rel, "workspace");
    const target = path.resolve(root, rel);
    const relative = path.relative(root, target);
    if (relative.split(path.sep)[0] === ".." || path.isAbsolute(relative)) {
      throw new Error("Path escapes workspace");
    }
    // Inspect even dangling links, including Windows directory junctions.
    let current = root;
    for (const part of ["", ...relative.split(path.sep)]) {
      current = path.join(current, part);
      const stat = fs.lstatSync(current, { throwIfNoEntry: false });
      if (!stat) break;
      if (stat.isSymbolicLink() || (stat.isFile() && stat.nlink > 1)) {
        throw new Error("Linked paths are not allowed");
      }
    }
    return target;
  }

  private excluded(relPath: string): boolean {
    const norm = this.norm(relPath).toLowerCase();
    const segments = norm.split("/");
    const base = segments[segments.length - 1] ?? "";

    for (const pat of this.config.excludePatterns) {
      if (pat === "*.log" && base.endsWith(".log")) return true;
      if (pat === ".env*" && segments.some(segment => segment.startsWith(".env"))) return true;
      if (pat.includes("*")) continue;
      if (segments.includes(pat) || norm === pat || norm.startsWith(`${pat}/`))
        return true;
    }
    return false;
  }

  private assertNotExcluded(rel: string, op: string): void {
    if (this.excluded(rel)) {
      throw new Error(`${op}: path is excluded by policy: ${rel}`);
    }
  }

  getEffectiveText(rel: string): string | undefined {
    const key = this.norm(rel);
    if (this.deleted.has(key)) return undefined;
    if (this.overlay.has(key)) return this.overlay.get(key);
    const abs = this.resolveSafe(rel);
    if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) return undefined;
    if (fs.statSync(abs).size > this.config.maxFileSizeToRead) throw new Error("File too large");
    return fs.readFileSync(abs, "utf8");
  }

  // A matching target is read evidence, never a write, approval or rollback point.
  reuseFile(rel:string,hash:string,toolCallId?:string) {
    const text=this.getEffectiveText(rel);
    if(text===undefined || contentDigest(text)!==hash)throw Error("File changed. Review "+rel+" before continuing.");
    assertReviewable(rel,text);
    if(redact(text)!==text)throw Error("Sensitive file blocked");
    const evidence="Verified unchanged "+Buffer.byteLength(text)+" bytes";
    this.tracker.log({type:"code_analysis",status:"executed",path:this.norm(rel),contentHash:hash,evidence,
      details:{toolName:"verify_existing",...(toolCallId && {toolCallId})}});
    return evidence+" in "+rel;
  }

  // A missing planned path is an observation. It never proves a write or grants approval.
  private missing(toolName: keyof typeof missingPrefixes, rel: string, toolCallId: string, newFiles: readonly string[]) {
    if (!plannedProbe(toolName, rel, newFiles)) throw new Error(missingPrefixes[toolName] + rel);
    const result = "This path does not exist yet. Use create_file only for the current step's targets. Leave later files to their own steps. KYRO creates parent folders on approval.";
    this.tracker.log({ type: "code_analysis", status: "executed", path: this.norm(rel),
      details: { after: result, toolName, toolCallId } });
    return result;
  }

  readFile(rel: string, toolCallId: string, newFiles: readonly string[] = []): string {
    this.assertNotExcluded(rel, "read_file");
    const abs = this.resolveSafe(rel);
    const st = fs.lstatSync(abs, { throwIfNoEntry: false });
    if (!st) return this.missing("read_file", rel, toolCallId, newFiles);
    if (!st.isFile()) throw new Error(missingPrefixes.read_file + rel);
    if (st.size > this.config.maxFileSizeToRead) {
      throw new Error(`File too large: ${rel}`);
    }
    const text = fs.readFileSync(abs, "utf8");
    this.tracker.log({
      type: "code_analysis",
      path: this.norm(rel),
      details: { after: text, toolName: "read_file",toolCallId, },
      status: "executed",
    });
    return text;
  }

  createFile(rel: string, content: string,toolCallId: string,): string {
    if (!this.config.tools.allowFileCreation)
      throw new Error("File creation disabled");
    this.assertNotExcluded(rel, "create_file");
    const key = this.norm(rel);
    const abs = this.resolveSafe(rel);
    if (this.overlay.has(key) || (fs.existsSync(abs) && !this.deleted.has(key))) {
      throw new Error(`create_file: already exists: ${rel}`);
    }
    this.deleted.delete(key);
    this.overlay.set(key, content);
    this.tracker.log({
      type: "file_create",
      path: key,
      details: { after: content, toolCallId, },
      status: "pending",
    });
    return `Staged new file: ${key}`;
  }

 modifyFile(rel: string,content: string,toolCallId: string,): string {
    if (!this.config.tools.allowFileModification)
      throw new Error("File modification disabled");
    this.assertNotExcluded(rel, "modify_file");
    const before = this.getEffectiveText(rel);
    if (before === undefined)
      throw new Error(`modify_file: file not found: ${rel}`);
    const key = this.norm(rel);
    this.overlay.set(key, content);
    this.tracker.log({
      type: "file_modify",
      path: key,
     details: {
          before,
          after: content,
          toolCallId,
        },
      status: "pending",
    });
    return `Staged update: ${key}`;
  }

  deleteFile(rel: string,toolCallId: string,): string {
    if (!this.config.tools.allowFileModification)
      throw new Error("File deletion disabled");

    this.assertNotExcluded(rel, "delete_file");

    const before = this.getEffectiveText(rel);

    if (before === undefined)
      throw new Error(`delete_file: file not found: ${rel}`);

    const key = this.norm(rel);

    this.overlay.delete(key);
    this.deleted.add(key);

    this.tracker.log({
      type: "file_delete",
      path: key,
      details: {
        before,
        toolCallId,
      },
      status: "pending",
    });

    return `Staged delete: ${key}`;
  }

  // Native picker only. Folder removal is never a model tool or a recursive operation.
  private readonly folderStamps=new Map<string,string>();

  private folderPath(rel:string) {
    if (!rel || rel.includes("\\") || rel.includes("$(") || sensitivePath(rel) ||
        rel.split("/").some(p=>!p || p.startsWith(".") || /^(vendor|coverage)$/i.test(p)))
      throw Error("Choose a visible project subfolder.");
    return this.resolveSafe(rel);
  }

  emptyFolders(includeContents=false) {
    const choices:{name:string;stamp:string}[]=[];
    const queue:string[]=[];
    const addChildren=(prefix:string,entries:fs.Dirent[])=>{
      for (const entry of entries) {
        if (queue.length>=2000) break;
        if (entry.isDirectory() && !entry.isSymbolicLink()) queue.push(prefix+entry.name);
      }
    };
    addChildren("",fs.readdirSync(this.config.codebasePath,{withFileTypes:true}));
    for (const name of queue) {
      if (name.length>500) continue;
      try {
        const dir=this.folderPath(name);
        const entries=fs.readdirSync(dir,{withFileTypes:true});
        if (entries.length) addChildren(name+"/",entries);
        if (!entries.length || includeContents) choices.push({name,stamp:contentDigest(directoryChain(dir))});
      } catch { /* Skip protected, linked, unreadable and disappearing folders. */ }
    }
    return {choices,limited:queue.length===2000};
  }

  checkEmptyFolder(name:string,stamp=this.folderStamps.get(name)) {
    const dir=this.folderPath(name);
    if (!stamp || contentDigest(directoryChain(dir))!==stamp || fs.readdirSync(dir).length)
      throw Error("Folder changed or is no longer empty. Review the folders again.");
    return dir;
  }

  // Expand a native selection into a bounded list of individual actions, children first.
  folderContents(roots:{name:string;stamp:string}[]) {
    const seen=new Set<string>();
    const entries:{name:string;stamp?:string}[]=[];
    const visit=(name:string,expected?:string)=>{
      if(seen.has(name.toLowerCase())) throw Error("Select each folder once without its parent.");
      seen.add(name.toLowerCase());
      if(seen.size>20) throw Error("Choose smaller folders. Review up to 20 files and folders at once.");
      const dir=this.folderPath(name);
      const stamp=contentDigest(directoryChain(dir));
      if(expected && expected!==stamp) throw Error("Folder changed. Select it again.");
      for(const child of fs.readdirSync(dir,{withFileTypes:true}).sort((a,b)=>a.name.localeCompare(b.name))){
        const item=name+"/"+child.name;
        if(child.isSymbolicLink() || child.name.startsWith(".") || child.name.includes("\\") ||
           sensitivePath(item) || item.length>500) throw Error("Folder contains hidden, linked or protected items. Review files separately.");
        if(child.isDirectory()) visit(item);
        else {
          if(!child.isFile()) throw Error("Unsupported folder entry.");
          if(seen.has(item.toLowerCase())) throw Error("Ambiguous file names.");
          seen.add(item.toLowerCase());
          if(seen.size>20) throw Error("Choose smaller folders. Review up to 20 files and folders at once.");
          this.resolveSafe(item);
          entries.push({name:item});
        }
      }
      entries.push({name,stamp});
    };
    for(const root of roots)visit(root.name,root.stamp);
    return entries;
  }

  stageEmptyFolderRemoval(name:string,stamp:string,toolCallId:string,afterContents=false) {
    if (!this.config.tools.allowFileModification) throw Error("Folder removal disabled");
    if (!afterContents) this.checkEmptyFolder(name,stamp);
    this.folderStamps.set(name,stamp);
    this.tracker.log({type:"folder_delete",path:name,status:"pending",
      details:{toolCallId,after:"Remove this empty directory only."}});
  }

  createFolder(rel: string, toolCallId: string): string {
    if (!this.config.tools.allowFolderCreation)
      throw new Error("Folder creation disabled");

    this.resolveSafe(rel);

    const key = this.norm(rel);

    this.tracker.log({
      type: "folder_create",
      path: key,
      details: {
        after: key,
        toolCallId,
      },
      status: "pending",
    });

    return `Staged folder: ${key}`;
}

  listFiles(rel: string, recursive: boolean, toolCallId: string, newFiles: readonly string[] = []): string {
    this.assertNotExcluded(rel, "list_files");
    const abs = this.resolveSafe(rel);
    if (!fs.lstatSync(abs, { throwIfNoEntry: false }))
      return this.missing("list_files", rel, toolCallId, newFiles);

    const lines: string[] = [];
    const walk = (dir: string, prefix: string) => {
      const entries = fs.readdirSync(dir, { withFileTypes: true });
      for (const ent of entries) {
        const full = path.join(dir, ent.name);
        const relP = path.relative(this.config.codebasePath, full);
        if (ent.isSymbolicLink() || this.excluded(relP)) continue;
        if (ent.isDirectory()) {
          lines.push(`${prefix}${ent.name}/`);
          if (recursive) walk(full, `${prefix}${ent.name}/`);
        } else {
          lines.push(`${prefix}${ent.name}`);
        }
      }
    };

    if (fs.statSync(abs).isDirectory()) walk(abs, "");
    else lines.push(path.relative(this.config.codebasePath, abs));

    const out = lines.sort().join("\n");
    this.tracker.log({
      type: "code_analysis",
      path: this.norm(rel),
      details: { after: out, toolName: "list_files", toolCallId, },
      status: "executed",
    });
    return out || "(empty)";
  }

searchFiles(
  rootRel: string,
  globPattern: string,
  contentQuery: string | undefined,
  toolCallId: string,
  newFiles: readonly string[] = [],
): string {
    this.assertNotExcluded(rootRel, "search_files");
    const rootAbs = this.resolveSafe(rootRel);
    if (!fs.lstatSync(rootAbs, { throwIfNoEntry: false }))
      return this.missing("search_files", rootRel, toolCallId, newFiles);

    const results: string[] = [];
    const regexFromGlob = (g: string): RegExp => {
      const escaped = g
        .replace(/[.+^${}()|[\]\\]/g, "\\$&")
        .replace(/\*\*/g, "§§")
        .replace(/\*/g, "[^/\\\\]*")
        .replace(/§§/g, ".*")
        .replace(/\?/g, ".");
      return new RegExp(`^${escaped}$`, "i");
    };
    const nameRe = regexFromGlob(globPattern.replace(/\\/g, "/"));

    const walk = (dir: string) => {
      for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, ent.name);
        const relP = path
          .relative(this.config.codebasePath, full)
          .split(path.sep)
          .join("/");
        if (ent.isSymbolicLink() || this.excluded(relP)) continue;
        if (ent.isDirectory()) walk(full);
        else if (nameRe.test(relP) || nameRe.test(ent.name)) {
          if (contentQuery) {
            if (!isProbablyTextFile(full)) continue;
            if (fs.statSync(full).size > this.config.maxFileSizeToRead) continue;
            const text = fs.readFileSync(this.resolveSafe(relP), "utf8");
            if (!text.includes(contentQuery)) continue;
          }
          results.push(relP);
        }
      }
    };

    if (fs.statSync(rootAbs).isDirectory()) walk(rootAbs);
    else {
      const relP = path
        .relative(this.config.codebasePath, rootAbs)
        .split(path.sep)
        .join("/");
      results.push(relP);
    }

    const out = [...new Set(results)].sort().join("\n");
    this.tracker.log({
      type: "code_analysis",
      path: this.norm(rootRel),
      details: {
      after: out || "(no matches)",
      toolName: "search_files",
      toolCallId,
      },
      status: "executed",
    });
    return out || "(no matches)";
  }

  analyzeCodebase(rootRel: string, toolCallId: string, newFiles: readonly string[] = []): string {
    const rootAbs = this.resolveSafe(rootRel);
    if (!fs.lstatSync(rootAbs, { throwIfNoEntry: false }))
      return this.missing("analyze_codebase", rootRel, toolCallId, newFiles);

    let files = 0;
    let dirs = 0;
    const walk = (dir: string) => {
      for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, ent.name);
        const relP = path.relative(this.config.codebasePath, full);
        if (ent.isSymbolicLink() || this.excluded(relP)) continue;
        if (ent.isDirectory()) {
          dirs++;
          walk(full);
        } else {
          files++;
        }
      }
    };
    if (fs.statSync(rootAbs).isDirectory()) walk(rootAbs);
    else files = 1;

    const summary = `Files: ${files} | Directories: ${dirs}`;
    this.tracker.log({
      type: "code_analysis",
      path: this.norm(rootRel),
      details: {
        after: summary,
        toolName: "analyze_codebase",
        toolCallId,
      },
      status: "executed",
    });
    return summary;
  }

 queueShell(command: string, toolCallId: string): string {
    if (!this.config.tools.allowShellExecution) {
      throw new Error("Shell execution disabled");
    }

   const interactiveAppCommand = command
  .split(/&&|\|\||[;&|]/)
  .some((part) =>
    /^(?:start(?:\.exe)?\s+(?:"[^"]*"\s+)?)?(?:notepad(?:\.exe)?|write(?:\.exe)?|explorer(?:\.exe)?|code(?:\.cmd|\.exe)?|notepad\+\+)(?:\s|$)/i.test(
      part.trim(),
    ),
  );

  if (interactiveAppCommand) {
    return JSON.stringify({
      success: false,
      blocked: true,
      error:
        "Launching interactive desktop applications is blocked. Use the Agent's file tools to read, create, or modify files instead.",
    });
  } 

    const action = this.tracker.log({
      type: "tool_execute",
      path: "shell",
      details: {
        command,
        toolName: "execute_shell",
        toolCallId,
      },
      status: "pending",
    });

    return JSON.stringify({
      status: "pending_approval",
      actionId: action.id,
      command,
      message: "Command queued. Waiting for user approval.",
    });
}

  private readonly pendingExtensions = new Map<string,ReturnType<typeof prepareWorkflow>>();

  extensionTools() {
    if (!this.config.tools.allowShellExecution) return [];
    return catalog(this.config.codebasePath,true).workflows.filter(w=>
      w.steps.every(s=>!this.excluded(s.file))).slice(0,8);
  }

  queueExtension(workflow:Workflow, toolCallId:string) {
    if (!this.config.tools.allowShellExecution) throw new Error("Extension execution disabled");
    for (const {file} of workflow.steps) this.resolveSafe(file);
    const pending = prepareWorkflow(this.config.codebasePath,workflow.grant);
    const toolName = workflow.grant.tool;
    const action = this.tracker.log({
      type:"tool_execute",path:toolName,status:"pending",
      details:{command:pending.preview,toolName,toolCallId},
    });
    this.pendingExtensions.set(action.id,pending);
    return JSON.stringify({status:"pending_approval",actionId:action.id});
  }

  listSkills(toolCallId: string): string {
    const out = skills(this.config.codebasePath).join("\n");
    this.tracker.log({
      type: "code_analysis",
      path: "skills",
      details: {
        after: out || "(none)",
        toolName: "list_skills",
        toolCallId,
      },
      status: "executed",
    });
    return out || "(none)";
  }

  readSkill(skillPath: string, toolCallId: string): string {
    const abs = path.resolve(this.config.codebasePath,skillPath);
    const text = skillText(this.config.codebasePath,abs);
    this.tracker.log({
      type: "code_analysis",
      path: abs,
      details: {
          after: text,
          toolName: "read_skill",
          toolCallId,
        },
      status: "executed",
    });
    return text;
  }


  private runShell(command: string, signal: AbortSignal, timeout: number): Promise<ShellResult> {
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
      /^(path|pathext|systemroot|comspec|windir|tmp|temp|home|userprofile|localappdata|appdata|lang)$/i.test(key)
    ));
    return new Promise(resolve => {
      const child = exec(command, {
        cwd: this.config.codebasePath, env, signal, timeout,
        windowsHide: true, maxBuffer: 1024 * 1024,
      }, (error, stdout, stderr) => resolve({
        command, stdout: redact(stdout), stderr: redact(stderr),
        exitCode: error ? (typeof error.code === "number" ? error.code : null) : 0,
        ...(error && { error: error.killed ? "Shell stopped or timed out" : "Shell command failed" }),
      }));
      child.stdin?.end();
    });
  }

  verify(action: ActionLog): string {
    const file = this.resolveSafe(action.path);
    if (action.type === "file_delete" || action.type === "folder_delete") {
      if (fs.existsSync(file)) throw new Error("Path still exists");
      return "Verified absence";
    }
    if (action.type === "folder_create") {
      if (!fs.statSync(file).isDirectory()) throw new Error("Expected a directory");
      return "Verified directory";
    }
    if (action.contentHash) {
      const actual = fs.readFileSync(file);
      if (contentDigest(actual) !== action.contentHash) throw new Error("File verification failed");
      return "Verified " + actual.length + " bytes";
    }
    const bytes = Buffer.from(action.details.after!);
    if (fs.statSync(file).size !== bytes.length || !fs.readFileSync(file).equals(bytes)) {
      throw new Error("File verification failed");
    }
    return "Verified " + bytes.length + " bytes";
  }

  private applyFile(action: ActionLog): string {
    const target = this.resolveSafe(action.path);
    if (action.type === "folder_delete") {
      // rmdir also refuses any entry added between the final check and the system call.
      fs.rmdirSync(this.checkEmptyFolder(action.path));
    } else if (action.type === "folder_create") {
      fs.mkdirSync(target, { recursive: true });
    } else if (action.type === "file_create") {
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, action.details.after!, { flag: "wx" });
    } else {
      if (!fs.readFileSync(target).equals(Buffer.from(action.details.before!))) {
        throw new Error("File changed since approval was requested");
      }
      if (action.type === "file_delete") fs.unlinkSync(target);
      else fs.writeFileSync(target, action.details.after!, { flag: "w" });
    }
    return this.verify(action);
  }

  async executeApproved(id: string, signal: AbortSignal, shellMs: number): Promise<ActionLog> {
    signal.throwIfAborted();
    const action = this.tracker.updateStatus(id, "running");
    const started = Date.now();
    let shell: ShellResult | undefined;
    try {
      let evidence: string;
      if (action.type === "tool_execute") {
        this.resolveSafe(".");
        if (action.path === "shell") {
          shell = await this.runShell(action.details.command!, signal, shellMs);
        } else {
          const pending = this.pendingExtensions.get(id);
          if (!pending || pending.preview!==action.details.command) throw new Error("Missing extension approval context");
          const stdout = await pending.run(AbortSignal.any([signal,AbortSignal.timeout(shellMs)]));
          shell = {command:action.path,stdout,stderr:"",exitCode:0};
        }
        signal.throwIfAborted();
        if (shell.error || shell.exitCode !== 0) {
          throw new Error("Shell failed with exit code " + shell.exitCode);
        }
        evidence = "Exit code 0";
      } else {
        evidence = this.applyFile(action);
      }
      return this.tracker.updateStatus(id, "executed", {
        evidence, durationMs: Date.now() - started, ...(shell && { shell }),
      });
    } catch (error) {
      this.tracker.updateStatus(id, signal.aborted ? "cancelled" : "failed", {
        error: error instanceof Error ? redact(error.message) : "Execution failed",
        durationMs: Date.now() - started, ...(shell && { shell }),
      });
      throw error;
    }
  }

  clearStaging(): void {
    this.folderStamps.clear();
    this.pendingExtensions.clear();
    this.overlay.clear();
    this.deleted.clear();
  }
}
