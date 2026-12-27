import { cleanDisplay } from "./git/review.js";
import { monitor } from "./task-view.js";
import { inspectGit,reviewTask } from "./git/cli.js";
import { review } from "./spec/specification.js";
import path from "node:path";
import { statSync } from "node:fs";
import { memoryCommand } from "./memory/commands.js";
import { RepositorySession } from "./repository/commands.js";
import { repairProject } from "./repair/repair.js";
import { createProject } from "./project/create.js";
import { parseProject, stack } from "./project/template.js";
import { TaskStore } from "./task-store.js";
import { redact } from "../ai/providers.js";
import { writePauseRecord } from "../ai/checkpoint.js";
import { usd } from "../ai/task-routing.js";
import { modelGateway, RoutingSession } from "../ai/model-gateway.js";
import { formatEvent, modelCommand, isRoutingCommand } from "../ai/model-commands.js";
import { confirm, intro, isCancel, outro, select, text } from "@clack/prompts";
import { askAI, type Message } from "../ai/chat.js";
import { limited } from "./agent/agent.js";
import { approveCLI } from "./planner/agent-step-executor.js";
import { Planner } from "./planner/planner.js";

async function withCancellation<T>(run: (signal: AbortSignal) => Promise<T>) {
  const controller = new AbortController();
  const cancel = () => controller.abort(new Error("Cancelled by user"));
  process.once("SIGINT", cancel);
  try {
    return await run(controller.signal);
  } finally {
    process.off("SIGINT", cancel);
  }
}

function cliPlanner(store:TaskStore) {
  const planner=new Planner(store);
  planner.onStep=(number,total,description)=>{
    console.log("Step "+number+"/"+total+" | "+cleanDisplay(description).slice(0,300));
  };
  return planner;
}

function cliSession() {
  return new RoutingSession(modelGateway(), {
    notify: e => console.log(formatEvent(e)),
    save: record => {
      try { console.log("Pause record saved", writePauseRecord(record)); }
      catch { console.warn("Could not save the local pause record. Keep this process running."); }
    },
    pause: async (error, signal) => {
      console.log(error.message);
      while (!signal.aborted) {
        const answer = await text({ message: "Enter /resume, /model help or /cancel", signal });
        if (typeof answer !== "string" || answer === "/cancel") return false;
        if (answer === "/resume") return true;
        if (isRoutingCommand(answer)) console.log(await modelCommand(answer));
      }
      return false;
    },
  });
}

async function taskSession(store:TaskStore,workspace:string,profile:string) {
  const routing=cliSession();
  routing.bindWorkspace(workspace);
  if (profile) {
    const ledger=store.spending;
    await routing.useProfile(profile,{
      confirm:async description=>{
        console.log(description);
        return await confirm({message:"Authorize paid inference for this task?",initialValue:false})===true;
      },
      ledger,
    });
    console.log("Task profile",profile,routing.policy!.models.map(m=>m.provider+"/"+m.id).join(", "));
  }
  return routing;
}

export async function startCLI() {
  const store = new TaskStore();
  try {
    await runCLI(store);
  } finally {
    store.close();
  }
}

async function runCLI(store: TaskStore) {
  intro("KYRO CLI");
  for (const task of store.list("cli")) {
    if (task.status === "interrupted" || task.status === "needs_review") {
      console.log(task.id, task.status, task.goal.slice(0,90));
    }
  }

  const repository = new RepositorySession();
  let mode;
  let profile="";
  let workspace=process.cwd();
  for (;;) {
    mode = await text({ message: "Choose new, repair, browser, spec, repo, git, memory, chat, agent, planner, goal, /model profiles, /changes ID, /rollback ID, /queue, /tasks, /telegram [ID], /status ID, /resume ID, /cancel ID or /providers", placeholder: "planner" });
    if (typeof mode !== "string") return;
    profile="";
    if (/^(agent|planner)\s+--/.test(mode.trim())) {
      const match=/^(agent|planner)\s+--profile\s+([a-z][a-z0-9_-]{0,39})(?:\s+(.+))?$/.exec(mode.trim());
      if (!match) {console.log("Use agent or planner --profile NAME [ABSOLUTE_PATH]");continue;}
      profile=match[2]!;
      mode=match[1]!+(match[3] ? " "+match[3] : "");
    }
    if (mode.trim()==="/queue") {
      const {manage}=await import("./queue/commands.js");
      console.log(await manage(store,"cli","list"));
      console.log("Use npx tsx index.ts queue --help to schedule jobs or start a worker.");
      continue;
    }
    if (mode.trim()==="/budget") {
      const day=new Date().toISOString().slice(0,10);
      console.log(await modelCommand(mode.trim()),"UTC day",day,"including reservations",usd(store.spending.total(day)));
      continue;
    }
    const [command, id] = mode.trim().split(/\s+/);
    if (command && ["/telegram","/status","/history","/watch"].includes(command)) {
      try {
        await withCancellation(signal=>monitor(store,id,{
          telegram:command==="/telegram",watch:command==="/watch",
        },signal,console.log));
      } catch (error) {
        if (!(error instanceof Error && error.name==="AbortError")) console.error("Task unavailable. Check the ID and owner.");
      }
      continue;
    }
    if (command==="browser" || command==="/browser") {
      try {
        const choice=id ? mode.trim().replace(/^\/?browser\s+/,"") :
          await text({message:"Absolute static site directory with kyro.browser.json, or demo"});
        if (typeof choice!=="string" || !choice.trim()) continue;
        const {verifyBrowser}=await import("./browser/verify.js");
        const root=choice==="demo" ? (await import("./browser/demo.js")).createBrowserDemo() : choice;
        console.log("Browser workspace",root);
        const result=await withCancellation(signal=>verifyBrowser(root,{
          store,owner:"cli",signal,approve:approveCLI,
          notify:(task,stage)=>console.log(task,stage),
        }));
        console.log("Browser checks passed. Screenshots and reports saved in",result.directory);
      } catch (error) {
        console.error(error instanceof Error ? redact(error.message) : "Browser verification stopped");
      }
      continue;
    }
    if (command==="git" || command==="/git" || command==="/changes" || command==="/rollback") {
      try {
        if (command==="/changes" || command==="/rollback") {
          if (!id) throw new Error("Provide the task ID from /tasks.");
          const review=store.changes("cli",id);
          await withCancellation(signal=>reviewTask(review,command==="/rollback",signal));
        } else {
          const root=id ? mode.trim().replace(/^\/?git\s+/,"") :
            await text({message:"Absolute Git repository root",initialValue:process.cwd()});
          if (typeof root==="string") await store.queue.exclusive(root,()=>inspectGit(root));
        }
      } catch (error) {
        console.error(error instanceof Error ? redact(error.message) : "Review unavailable.");
      }
      continue;
    }
    if (command==="goal" || command==="spec" || command==="/spec" || command==="/replan") {
      try {
        const replan=command==="/replan";
        const previous=replan && id ? store.inspect("cli",id) : undefined;
        if (replan && (!previous?.data.specification || previous.status!=="failed")) {
          console.log("Use /replan ID for a failed specification."); continue;
        }
        const dir=previous?.data.workspace ?? (id ? mode.trim().replace(/^\/?(?:goal|spec)\s+/,"") :
          await text({message:"Absolute project directory",initialValue:process.cwd()}));
        if (typeof dir!=="string") continue;
        if (!path.isAbsolute(dir) || path.resolve(dir)===path.parse(dir).root ||
          redact(dir)!==dir || !statSync(dir).isDirectory()) throw new Error("Choose an existing project directory.");
        let request=await text({message:command==="goal" ? "What outcome should KYRO deliver?" : replan ? "What should change after the failure?" : "Describe the feature and its constraints"});
        if (typeof request!=="string" || !request.trim()) continue;
        if (command==="goal") {
          const check=await text({message:"What observable result should the acceptance test verify?"});
          if (typeof check!=="string" || !check.trim()) continue;
          request=request.trim()+"\nRequired acceptance test: "+check.trim();
          if (redact(request)!==request) throw new Error("Remove credentials from the goal and acceptance test.");
        }
        const routing=cliSession();
        routing.bindWorkspace(dir);
        const planner=cliPlanner(store);
        let plan=await withCancellation(signal=>previous
          ? planner.reviseSpecification(previous.data.id,request,routing,signal)
          : planner.createSpecification(request,routing,signal));
        for (;;) {
          console.log(plan.id,dir,"\n"+plan.goal+"\n"+review(plan.specification!));
          const choice=await select({message:"Review the specification and test command",options:[
            {value:"approve",label:"Approve and begin with individual action reviews"},
            {value:"revise",label:"Give feedback and regenerate"},
            ...(!plan.specification!.artifacts ? [{value:"docs",label:"Include three Markdown documents and review again"}] : []),
            {value:"cancel",label:"Cancel without executing"},
          ]});
          if (choice==="docs") { planner.includeArtifacts(plan.id); continue; }
          if (choice==="revise") {
            const feedback=await text({message:"What should change in the draft?"});
            if (typeof feedback!=="string" || !feedback.trim()) break;
            plan=await withCancellation(signal=>planner.reviseSpecification(plan.id,feedback,routing,signal));
            continue;
          }
          if (choice==="approve") {
            const result=await withCancellation(signal=>planner.runPlan(plan.id,approveCLI,dir,{signal}));
            console.log(store.summary("cli",plan.id));
            if (result.status==="failed") console.log("Review the failure and use /replan "+plan.id+" for a new draft.");
          }
          break;
        }
      } catch (error) {
        console.error(error instanceof Error ? redact(error.message) : "Specification unavailable.");
      }
      continue;
    }
    if ((command==="planner" || command==="agent") && id) {
      const dir=mode.trim().replace(/^(?:planner|agent)\s+/,"");
      try {
        if (!path.isAbsolute(dir) || path.resolve(dir)===path.parse(dir).root ||
            redact(dir)!==dir || !statSync(dir).isDirectory()) throw new Error();
        workspace=path.resolve(dir);
        mode=command;
        console.log("Workspace",workspace);
        break;
      } catch {
        console.error("Choose an existing project directory using an absolute path.");
        continue;
      }
    }
    if (command==="memory" || command==="/memory") {
      try {
        const root=id ? process.cwd() : await text({message:"Absolute project directory",initialValue:process.cwd()});
        if (typeof root!=="string") continue;
        if (!id) console.log(memoryCommand(store.memory,"cli",root,"help"));
        const query=id ? mode.trim().replace(/^\/?memory\s+/,"") : await text({message:"Memory command",initialValue:"list"});
        if (typeof query==="string") console.log(memoryCommand(store.memory,"cli",root,query));
      } catch (error) {
        console.error(error instanceof Error ? redact(error.message) : "Memory unavailable.");
      }
      continue;
    }
    if (command === "repo" || command === "/repo") {
      try {
        const root = id ? process.cwd() : await text({message:"Absolute project directory",initialValue:process.cwd()});
        if (typeof root!=="string") continue;
        const query = id ? mode.trim().replace(/^\/?repo\s+/,"") :
          await text({message:"Change request, map, search TEXT or refs SYMBOL",placeholder:"map"});
        if (typeof query==="string") console.log(repository.inspect(root,query));
      } catch (error) {
        console.error(error instanceof Error ? redact(error.message) : "Repository unavailable");
      }
      continue;
    }
    if (command === "/repair" || command === "repair") {
      try {
        const dir = id ? mode.trim().replace(/^\/?repair\s+/,"") :
          await text({message:"Absolute path to a trusted Node.js TypeScript project"});
        if (typeof dir!=="string" || !dir.trim()) continue;
        const result = await withCancellation(signal=>repairProject(dir,{
          store,owner:"cli",approve:approveCLI,signal,routing:cliSession(),
          notify:(task,stage)=>console.log(task,stage),
        }));
        outro("Verification passed after "+result.repairs+" corrections. "+result.evidence);
        return;
      } catch (error) {
        console.error(error instanceof Error ? redact(error.message) : "Repair stopped");
      }
      continue;
    }
    if (command === "/new" || command === "new") {
      try {
        let request;
        if (id) {
          request = parseProject(mode.trim().replace(/^new /,"/new "));
        } else {
          const choice = await select({message:"Project stack",options:[
            {value:stack,label:"Node.js + TypeScript",hint:"Local HTTP API"},
            {value:"back",label:"Back"},
          ]});
          if (choice!==stack) continue;
          const name = await text({message:"Project name",placeholder:"my-api"});
          if (typeof name!=="string") continue;
          const destination = await text({message:"Absolute destination outside KYRO (new or empty)",placeholder:"E:\\Projects\\my-api"});
          if (typeof destination!=="string") continue;
          request = {stack,name,destination};
        }
        const result = await withCancellation(signal=>createProject(request,{
          store,owner:"cli",approve:approveCLI,signal,
          notify:(task,stage)=>console.log(task,stage),
        }));
        console.log(result.evidence);
        console.log("Open",result.directory,"and run npm start to serve the app again.");
        outro("Project verified.");
        return;
      } catch (error) {
        console.error(error instanceof Error ? redact(error.message) : "Project setup failed");
      }
      continue;
    }
    if (command && ["/tasks","/task","/cancel","/resume"].includes(command)) {
      try {
        if (command === "/tasks" || command === "/task") console.log(store.summary("cli",id));
        else if (!id) console.log("Provide a task ID from /tasks");
        else if (command === "/cancel") {
          store.cancel("cli",id);
          console.log("Task cancelled.");
        } else {
          const planner = cliPlanner(store);
          const {workspace} = planner.restore(id);
          console.log(store.summary("cli",id));
          if (await confirm({message:"Resume this task in its original workspace?"}) !== true) continue;
          const result = await withCancellation(signal =>
            planner.runPlan(id,approveCLI,workspace,{signal,routing:cliSession()}));
          console.log(store.summary("cli",id));
          for (const step of result.steps) console.log(step.error ?? step.result ?? step.status);
          return;
        }
      } catch (error) {
        console.error(error instanceof Error ? redact(error.message) : "Task unavailable");
      }
      continue;
    }
    if (!isRoutingCommand(mode)) break;
    console.log(await modelCommand(mode));
  }

  if (mode === "planner") {
    const goal = await text({
      message: "What goal should the Planner complete?",
      placeholder: "Create a TypeScript calculator project",
    });

    if (isCancel(goal) || typeof goal !== "string" || !goal.trim()) {
      outro("Planner cancelled.");
      return;
    }

    const planner = cliPlanner(store);

    try {
      const routing=await taskSession(store,workspace,profile);
      const plan = await planner.createPlan(goal.trim(), routing);

      console.log("\nGenerated plan:");
      console.log(`Goal: ${redact(plan.goal)}`);

      for (const step of plan.steps) {
        console.log(`\n${step.id}: ${step.description}`);
        console.log(
          `Dependencies: ${step.dependencies.join(", ") || "None"}`,
        );
      }

      const approved = await withCancellation(signal =>
        limited(signal, 300_000, "Plan approval", current =>
          confirm({ message: "Approve this plan and begin execution?", signal: current })));

      if (isCancel(approved) || !approved) {
        outro("Plan cancelled. No steps executed.");
        return;
      }

      console.log("Task", plan.id);
      const completedPlan = await withCancellation(signal =>
        planner.runPlan(plan.id, approveCLI, workspace, { signal }));

      console.log("\nPlanner execution results:");
      if (profile) console.log(store.summary("cli",plan.id));

      for (const step of completedPlan.steps) {
        console.log(`${step.id}: ${step.status}`);

        if (step.result) console.log(step.result);
        if (step.error) {
          console.log(`Error: ${redact(step.error)}`);
        }
      }

      outro(`Planner finished with status: ${completedPlan.status}`);
    } catch (error) {
      console.error(
        "Planner failed:",
        error instanceof Error ? redact(error.message) : "Request failed",
      );
    }

    return;
  }

  if (mode === "agent") {
    const prompt = await text({
      message: "What should the agent do?",
      placeholder: "Describe your task...",
    });

    if (typeof prompt !== "string" || !prompt.trim()) return;
    try {
      const planner = cliPlanner(store);
      const plan = planner.createPlanFromSteps(prompt,[{id:"agent",description:prompt,dependencies:[]}]);
      console.log("Task",plan.id);
      const routing=await taskSession(store,workspace,profile);
      const result = await withCancellation(signal => planner.runPlan(
        plan.id,approveCLI,workspace,{signal,routing}));
      if (profile) console.log(store.summary("cli",plan.id));
      const step = result.steps[0]!;
      if (result.status !== "completed") throw new Error(step.error ?? result.status);
      console.log(step.result);
      outro("Agent session finished.");
    } catch (error) {
      outro(error instanceof Error ? redact(error.message) : "Agent failed");
    }
    return;
  }

  const messages: Message[] = [];
  const chat = cliSession();

  while (true) {
    const input = await text({
      message: "You:",
      placeholder: "Type your message...",
    });

    if (typeof input !== "string") {
      break;
    }

    if (isRoutingCommand(input)) {
      console.log(await modelCommand(input));
      continue;
    }
    if (input.toLowerCase() === "exit") {
      break;
    }

    messages.push({
      role: "user",
      content: input,
    });

    console.log("\nAI:\n");

    try {
      const response = await askAI(messages, chat, line => process.stdout.write(line));
      messages.push({
        role: "assistant",
        content: response,
      });

      console.log("\n");
    } catch (error) {
      messages.pop();
      console.error("\nChat failed", error instanceof Error ? redact(error.message) : "Request failed");
    }
  }

  outro("Goodbye from KYRO!");
}
