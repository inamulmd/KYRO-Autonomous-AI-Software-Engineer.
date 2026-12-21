import {confirm,multiselect,select,text} from "@clack/prompts";
import type {ChangeReview} from "./checkpoints.js";
import {GitRepository} from "./repository.js";

export async function inspectGit(root:string) {
  const repo=new GitRepository(root);
  for (;;) {
    const {summary,files}=repo.status();
    console.log(summary);
    const choice=await select({message:"Git review",options:[
      {label:"Return to KYRO",value:"done"},
      {label:"Branches and worktrees",value:"list"},
      {label:"Create branch at HEAD",value:"branch"},
      {label:"Create isolated worktree on a new branch",value:"worktree"},
      ...files.map(c=>({label:c.status+" "+c.file,value:"diff "+c.file})),
    ]});
    if (typeof choice!=="string" || choice==="done") return;
    if (choice==="list") console.log(repo.branches());
    else if (choice.startsWith("diff ")) console.log(repo.diff(choice.slice(5)));
    else {
      const name=await text({message:"New local branch name"});
      if (typeof name!=="string") continue;
      const destination=choice==="worktree" ? await text({message:"Absolute path to a new sibling directory"}) : undefined;
      if (typeof destination==="symbol") continue;
      const created=await repo.createBranch(name,async message=>{
        console.log(message);
        return await confirm({message:"Create this local branch"+(destination ? " and worktree" : "")+"?",initialValue:false})===true;
      },destination);
      if (created) console.log("Created",name,destination ?? "");
    }
  }
}

export async function reviewTask(review:ChangeReview,undo:boolean,signal:AbortSignal) {
  const files=review.list().filter(c=>!c.blocked);
  console.log(review.summary());
  if (!files.length) return;
  if (!undo) {
    for (const {file} of files) console.log(review.diff(file));
    return;
  }
  const selected=await multiselect({message:"Choose KYRO file changes to undo",
    options:files.map(c=>({value:c.file,label:c.status+" "+c.file})),required:false,signal});
  if (!Array.isArray(selected) || !selected.length) return;
  const restored=await review.rollback(selected,async preview=>{
    console.log(preview);
    return await confirm({message:"Apply this reverse diff to the selected files?",initialValue:false,signal})===true;
  },signal);
  console.log(restored.length+" file changes undone.");
}
