import {execFileSync} from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import {workspaceIdentity,redact} from "../../ai/providers.js";
import {cleanDisplay,patch,sensitivePath,suggest} from "./review.js";

interface Change {file:string;status:string}

function git(root:string,args:string[]) {
  const env=Object.fromEntries(Object.entries(process.env).filter(([name])=>
    /^(path|pathext|systemroot|comspec|windir|tmp|temp|home|userprofile|localappdata|appdata|lang)$/i.test(name)));
  try {
    const output=execFileSync("git",["--no-pager","--literal-pathspecs","-c","core.fsmonitor=false",
      "-c","core.hooksPath="+(process.platform==="win32" ? "NUL" : "/dev/null"),...args],{
      cwd:root,windowsHide:true,timeout:20_000,maxBuffer:4*1024*1024,stdio:["ignore","pipe","pipe"],
      env:{...env,GIT_OPTIONAL_LOCKS:"0",GIT_TERMINAL_PROMPT:"0"},
    });
    return new TextDecoder("utf-8",{fatal:true}).decode(output);
  } catch {
    throw new Error("Git "+args[0]+" failed. Check the repository, names, permissions and output size.");
  }
}

export class GitRepository {
  readonly root:string;
  constructor(workspace:string) {
    if (!path.isAbsolute(workspace)) throw new Error("Choose an absolute Git project directory.");
    this.root=workspaceIdentity(workspace);
    if (cleanDisplay(this.root)!==this.root || /[\t\r\n]/.test(this.root)) throw new Error("Unsafe repository path.");
    this.checkRoot();
  }

  private checkRoot() {
    if (workspaceIdentity(git(this.root,["rev-parse","--show-toplevel"]).trimEnd())!==this.root) {
      throw new Error("Select the Git repository root.");
    }
  }

  status() {
    this.checkRoot();
    const branch=git(this.root,["branch","--show-current"]).trim() || "detached HEAD";
    const records=git(this.root,["status","--porcelain=v1","-z","--untracked-files=all","--no-renames"]);
    const changes:Change[]=records.split("\0").filter(Boolean).map(row=>({status:row.slice(0,2),file:row.slice(3)}));
    const files=changes.filter(c=>!sensitivePath(c.file));
    const lines=files.map(c=>c.status+" "+c.file);
    const summary=[cleanDisplay(branch)+" | "+changes.length+" changes | "+(changes.length-files.length)+" hidden",
      ...lines,...(files.length ? ["Suggested commit message",suggest(files.map(c=>c.file))] : [])].join("\n");
    return {branch,files,summary};
  }

  diff(file:string) {
    const entry=this.status().files.find(c=>c.file===file);
    if (!entry) throw new Error("No reviewable change for this path.");
    if (entry.status==="??") {
      const target=path.resolve(this.root,file);
      const stat=fs.lstatSync(target);
      if (!stat.isFile() || stat.nlink!==1 || workspaceIdentity(target)!==(process.platform==="win32" ? target.toLowerCase() : target) || stat.size>1024*1024) {
        throw new Error("Untracked file is linked, too large or not a regular file.");
      }
      const body=fs.readFileSync(target,"utf8");
      if (body.includes("\0") || body.includes("\ufffd")) return "Binary or unsupported file.";
      return cleanDisplay(patch(file,undefined,body));
    }
    const diff=(options:string[])=>git(this.root,["diff","--no-ext-diff","--no-textconv","--no-color",...options,"--",file]);
    return cleanDisplay(["Staged",diff(["--cached"]) || "(none)","Working tree",diff([]) || "(none)"].join("\n"));
  }

  branches() {
    return cleanDisplay(git(this.root,["branch","--no-color","--list"])+"\n"+git(this.root,["worktree","list"]));
  }

  async createBranch(name:string,approve:(description:string)=>Promise<boolean>,destination?:string) {
    this.checkRoot();
    if (!/^[a-zA-Z0-9][\w./-]{0,99}$/.test(name) || redact(name)!==name) throw new Error("Invalid branch name.");
    git(this.root,["check-ref-format","--branch",name]);
    const head=()=>git(this.root,["rev-parse","--verify","HEAD"]).trim();
    const base=head();
    const validate=()=>{
      this.checkRoot();
      if (base!==head()) throw new Error("HEAD changed. Review again.");
      if (destination!==undefined) {
        const parent=workspaceIdentity(path.dirname(this.root));
        if (!path.isAbsolute(destination) || workspaceIdentity(path.dirname(path.resolve(destination)))!==parent ||
            cleanDisplay(destination)!==destination || /[\r\n\t]/.test(destination) ||
            fs.lstatSync(destination,{throwIfNoEntry:false})) {
          throw new Error("Choose a new, unused sibling directory for the worktree.");
        }
      }
    };
    validate();
    const description="Create branch "+name+" from "+base+" in "+this.root+
      (destination ? "\nCheck out a separate worktree in "+destination : "\nLeave the current checkout unchanged.");
    if (await approve(description)!==true) return false;
    validate();
    if (destination) git(this.root,["worktree","add","-b",name,"--",path.resolve(destination),base]);
    else git(this.root,["branch","--no-track",name,base]);
    return true;
  }
}
