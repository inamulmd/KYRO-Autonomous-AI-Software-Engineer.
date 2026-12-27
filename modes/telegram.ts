import { taskView, telegramOwner as owner } from "./task-view.js";
import { TaskPause } from "./task-pause.js";
import { directoryChain } from "./project/destination.js";
import {manage as manageQueue} from "./queue/commands.js";
import {Worker as QueueWorker} from "./queue/worker.js";
import { GitRepository } from "./git/repository.js";
import { cleanDisplay, reviewActions } from "./git/review.js";
import type { Approval } from "./agent/agent.js";
import { review, trace } from "./spec/specification.js";
import { memoryCommand } from "./memory/commands.js";
import { RepositorySession } from "./repository/commands.js";
import { repairProject } from "./repair/repair.js";
import { createProject, type ProjectOptions } from "./project/create.js";
import { parseProject } from "./project/template.js";
import { TaskStore } from "./task-store.js";
import { writePauseRecord } from "../ai/checkpoint.js";
import { redact } from "../ai/providers.js";
import { RoutingSession, modelGateway } from "../ai/model-gateway.js";
import { formatEvent, modelCommand } from "../ai/model-commands.js";
import { RoutingPaused } from "../ai/model-errors.js";

import { Markup, Telegraf } from "telegraf";
import { env } from "../config/env.js";
import { Planner } from "./planner/planner.js";
import type { ActionLog } from "./agent/types.js";

import fs from "node:fs";
import path from "node:path";

import { randomUUID } from "node:crypto";

const approvalMs = 300_000;
interface ActivePlan {
  planner: Planner;
  chatId: number;
  workspacePath: string;
  expires: number;
  controller: AbortController;
  running: boolean;
  pause: TaskPause;
  messageId?: number;
  directoryId?: string;
  direct?: boolean;
  privateChat:boolean;
  routing: RoutingSession;
  resume?: () => void;
}

function isOwner(userId?: number): boolean {
  return Boolean(
    env.telegramAllowedUserId &&
    userId !== undefined &&
    String(userId) === env.telegramAllowedUserId,
  );
}

export async function startTelegramBot(store = new TaskStore()): Promise<void> {
  const token = env.telegramBotToken;

  if (!token) {
    throw new Error(
      "TELEGRAM_BOT_TOKEN is missing. Add it to your .env file.",
    );
  }

  const bot = new Telegraf(token);

  const activePlans = new Map<string, ActivePlan>();

  const pendingApprovals = new Map<string, {
    chatId: number;
    expires: number;
    messageId: Promise<number>;
    decide: (approved: boolean) => void;
  }>();

  function requestActionApproval(
    chatId: number,
    actions: ActionLog[],
    planId: string,
    workspace: string,
    signal: AbortSignal,
  ): Promise<boolean> {
    const prompt = `Plan ${planId}\nWorkspace ${workspace}\nApprove changes?\n${reviewActions(actions)}`;
    return requestReview(chatId,planId,prompt,signal);
  }

  function requestReview(chatId:number,planId:string,prompt:string,signal:AbortSignal):Promise<boolean> {
    const id=randomUUID();
    const expires=Date.now()+approvalMs;
    if (signal.aborted || redact(prompt) !== prompt) return Promise.resolve(false);

    return new Promise(resolve => {
      const cancel = () => decide(false);
      const decide = (approved: boolean) => {
        pendingApprovals.delete(id);
        clearTimeout(timer);
        signal.removeEventListener("abort", cancel);
        resolve(approved && Date.now() < expires && !signal.aborted);
      };
      const timer = setTimeout(() => {
        cancel();
        void bot.telegram.sendMessage(chatId, "Approval expired.").catch(() => {});
      }, approvalMs);
      signal.addEventListener("abort", cancel, { once: true });
      const buttons = Markup.inlineKeyboard([[
        Markup.button.callback("Approve actions", "action:approve:" + id),
        Markup.button.callback("Reject actions", "action:reject:" + id),
      ]]);
      // Keep the entire change reviewable when it exceeds the text limit.
      const delivery = prompt.length <= 4000
        ? bot.telegram.sendMessage(chatId, prompt, buttons)
        : bot.telegram.sendDocument(chatId, {
            source: Buffer.from(prompt), filename: "kyro-approval.txt",
          }, { caption: "Review all proposed changes for " + planId, ...buttons });
      const messageId=delivery.then(message=>message.message_id,()=>{cancel();return -1;});
      pendingApprovals.set(id,{chatId,expires,decide,messageId});
    });
  }

  function launchPlan(planId:string, entry:ActivePlan, recovering:boolean) {
    // Run execution without blocking Telegram's callback handler.
    void (async () => {
      try {
        entry.controller.signal.throwIfAborted();
        if (entry.directoryId!==undefined && directoryChain(entry.workspacePath)!==entry.directoryId) {
          throw new Error("Selected workspace changed. Review a new task.");
        }
        if (!recovering && entry.directoryId===undefined) fs.mkdirSync(entry.workspacePath, { recursive: true });
        entry.routing.hooks.pause = (error, signal) => new Promise(resolve => {
          const finish = (value: boolean) => {
            delete entry.resume;
            signal.removeEventListener("abort", cancel);
            resolve(value);
          };
          const cancel = () => finish(false);
          entry.resume = () => finish(true);
          signal.addEventListener("abort", cancel, { once: true });
          void bot.telegram.sendMessage(entry.chatId,
            error.message + "\nUse /resume " + planId + " or /cancel " + planId).catch(cancel);
        });
        const approve:Approval=(actions,signal)=>requestActionApproval(entry.chatId,actions,planId,entry.workspacePath,signal);
        approve.selectFiles=async (actions,signal)=>{
          const chosen:string[]=[];
          await bot.telegram.sendMessage(entry.chatId,"Review each file. Approving only some applies those files and stops the task.");
          for (const [i,action] of actions.entries()) {
            signal.throwIfAborted();
            if (await requestReview(entry.chatId,planId,
              "Plan "+planId+" in "+entry.workspacePath+"\nFile "+(i+1)+" of "+actions.length+"\n"+reviewActions([action]),signal)) {
              chosen.push(action.id);
            }
          }
          return chosen;
        };
        const completedPlan = await entry.planner.runPlan(
          planId,approve,
          entry.workspacePath,
          { signal: entry.controller.signal, routing: entry.routing,
            checkpoint:async signal=>{
              await entry.pause.checkpoint(signal,paused=>entry.routing.onPaused?.(paused));
              if (entry.directoryId!==undefined && directoryChain(entry.workspacePath)!==entry.directoryId) {
                throw new Error("Selected workspace changed.");
              }
            },
          },
        );

        const summary = completedPlan.specification ? trace(completedPlan.specification,completedPlan.steps,completedPlan.actions ?? []) :
          entry.privateChat ? taskView(store,owner(Number(env.telegramAllowedUserId),entry.chatId),planId).detail :
          completedPlan.steps
          .map((step) => {
            const icon =
              step.status === "completed"
                ? "✅"
                : step.status === "failed"
                  ? "❌"
                  : "⏭️";

            return `${icon} ${step.id}: ${step.status}\n${step.description}\n${step.error ?? step.result ?? ""}`;
          })
          .join("\n\n");

        await bot.telegram.sendMessage(
          entry.chatId,
          `Planner finished: ${completedPlan.status}\n${entry.privateChat ? "/status " : "/task "}${planId}\n\n${redact(summary)}`.slice(
            0,
            3900,
          ),
        );
      } catch (error) {
        try {
          await bot.telegram.sendMessage(
            entry.chatId,
            `Planner execution failed:\n${
              error instanceof Error ? redact(error.message) : "Execution failed"
            }`.slice(0, 3900),
          );
        } catch (sendError) {
          console.error("Could not send Planner failure message");
        }
      } finally {
        activePlans.delete(planId);
      }
    })().catch((error) => {
      console.error("Unexpected Planner background error");
    });
  }

  function session(chatId:number) {
    return new RoutingSession(modelGateway(), {
      save: record => {
        try { writePauseRecord(record); }
        catch { console.warn("Could not save local pause record."); }
      },
      notify: event => {
        void bot.telegram.sendMessage(chatId, formatEvent(event)).catch(() => {});
      },
    });
  }

  let background:{chat:number;worker:QueueWorker;timer:NodeJS.Timeout}|undefined;
  const stopQueue=async()=>{
    if (!background) return;
    const current=background;
    clearInterval(current.timer);
    await current.worker.stop();
    if (background===current) background=undefined;
  };
  bot.command("queue",async ctx=>{
    if (!isOwner(ctx.from.id) || ctx.chat.type!=="private") return ctx.reply("Use the owner's private chat.");
    const chat=ctx.chat.id;
    const user=owner(ctx.from.id,chat);
    const [line="",...lines]=ctx.message.text.replace(/^\/queue(?:@\w+)?\s*/,"").trim().split(/\r?\n/);
    const [action="",...args]=line.split(/\s+/);
    const value=args.join(" ");
    try {
      if (action==="work" || action==="stop") {
        if (background && background.chat!==chat) return ctx.reply("Use the original private chat.");
        if (action==="stop") {
          await stopQueue();
          return ctx.reply("Queue worker stopped. Pending jobs remain queued.");
        }
        if (background) return ctx.reply("Queue worker already running.");
        const worker=new QueueWorker(store,user,{
          approve:(actions,signal)=>requestActionApproval(chat,actions,actions[0]!.taskId,actions[0]!.workspace,signal),
          notify:(id,text)=>{void bot.telegram.sendMessage(chat,id+" | "+text).catch(()=>{});},
        });
        const poll=()=>{
          try {worker.poll();}
          catch {void stopQueue().catch(()=>{});void bot.telegram.sendMessage(chat,"Queue worker stopped. Review local storage.").catch(()=>{});}
        };
        background={chat,worker,timer:setInterval(poll,1000).unref()};
        return ctx.reply("Queue worker running. Use /queue stop to cancel running jobs and stop the worker.");
      }
      const fields:Record<string,string>={};
      for (const field of lines) {
        const match=/^(workspace|priority|at|profile):\s*(.+)$/.exec(field.trim());
        if (action!=="add" || !match || Object.hasOwn(fields,match[1]!)) {
          return ctx.reply("Use /queue add GOAL with workspace: ABSOLUTE_PATH on the next line. Optional lines are priority, at and profile.");
        }
        fields[match[1]!]=match[2]!;
      }
      const result=await manageQueue(store,user,action || "list",value,fields);
      const text=result+(action==="add" && !background ? "\nStart processing with /queue work." : "");
      for (let i=0;i<text.length;i+=3900) await ctx.reply(text.slice(i,i+3900));
    } catch (error) {
      return ctx.reply(redact(error instanceof Error ? error.message : "Queue unavailable").slice(0,500));
    }
  });
  bot.command(["git","changes","diff","rollback"],async ctx=>{
    if (!isOwner(ctx.from.id) || ctx.chat.type!=="private") return ctx.reply("Use the owner's private chat.");
    const input=ctx.message.text.replace(/^\/\w+(?:@\w+)?\s*/,"").trim();
    const command=ctx.message.text.split(/[@\s]/)[0];
    try {
      let output:string;
      if (command==="/git") {
        const [query,workspace,...extra]=input.split(/\r?\n/);
        if (!workspace || !/^workspace:\s*/i.test(workspace) || extra.length) {
          return ctx.reply("Use /git status, /git branches or /git diff PATH. Add workspace: ABSOLUTE_PATH on the next line.");
        }
        const repo=new GitRepository(workspace.replace(/^workspace:\s*/i,"").trim());
        output=query==="branches" ? repo.branches() : query?.startsWith("diff ") ?
          repo.diff(query.slice(5)) : repo.status().summary;
      } else {
        const id=input.split(/\s+/)[0]!;
        const file=input.slice(id.length).trim();
        const review=store.changes(owner(ctx.from.id,ctx.chat.id),id);
        if (command==="/rollback") {
          if (!file) return ctx.reply("Use /rollback TASK_ID PATH to review one reverse diff.");
          const controller=new AbortController();
          // Return control to the bot so the owner can answer the approval prompt.
          const chat=ctx.chat.id;
          void review.rollback([file],preview=>requestReview(chat,id,preview,controller.signal),controller.signal)
            .then(files=>ctx.reply(files.length ? "Restored "+file : "Rollback cancelled."))
            .catch(()=>ctx.reply("Rollback stopped. Check the file and task.")).catch(()=>{});
          return;
        }
        output=file ? review.diff(file) : review.summary();
      }
      if (output.length>3800) return ctx.replyWithDocument({source:Buffer.from(output),filename:"kyro-review.txt"});
      return ctx.reply(output || "No differences.");
    } catch { return ctx.reply("Review unavailable. Check the workspace, task ID and file path."); }
  });
  bot.command("memory",async ctx=>{
    if (!isOwner(ctx.from.id) || ctx.chat.type!=="private") return ctx.reply("Use the owner's private chat.");
    const input=ctx.message.text.replace(/^\/memory(?:@\w+)?\s*/,"").trim();
    const [query="",workspace,...extra]=input.split(/\r?\n/);
    const user=owner(ctx.from.id,ctx.chat.id);
    if (!workspace || !/^workspace:\s*/i.test(workspace) || extra.length) {
      return ctx.reply(memoryCommand(store.memory,user,"","help")+"\nAdd workspace: ABSOLUTE_PATH on the next line. Telegram receives the notes.");
    }
    try {
      const root=workspace.replace(/^workspace:\s*/i,"").trim();
      if (redact(root)!==root) return ctx.reply("Use a path without credentials.");
      const result=memoryCommand(store.memory,user,root,query);
      return ctx.reply(redact(result).slice(0,3800));
    } catch {
      return ctx.reply("Memory unavailable. Check the workspace, entry and command. Omit all credentials.");
    }
  });
  const repository = new RepositorySession();
  bot.command("repo",async ctx=>{
    if (!isOwner(ctx.from.id) || ctx.chat.type!=="private") return ctx.reply("Use the owner's private chat.");
    const input=ctx.message.text.replace(/^\/repo(?:@\w+)?\s*/,"").trim();
    const [query="",workspace,...extra]=input.split(/\r?\n/);
    if (!workspace || !/^workspace:\s*/i.test(workspace) || extra.length) {
      return ctx.reply("Use /repo map, /repo refs SYMBOL, /repo search TEXT or /repo CHANGE REQUEST. Add workspace: ABSOLUTE_PATH on the next line. Results go to Telegram.");
    }
    try {
      const result=repository.inspect(workspace.replace(/^workspace:\s*/i,""),query);
      for (let i=0;i<result.length;i+=3800) await ctx.reply(result.slice(i,i+3800));
    } catch { return ctx.reply("Repository unavailable. Check the directory, permissions and query."); }
  });
  const projects = new Map<string,{chat:number;controller:AbortController}>();
  bot.command(["new","repair","browser"],async ctx=>{
    if (!isOwner(ctx.from.id)) return ctx.reply("Access denied.");
    const chat = ctx.chat.id;
    const input = ctx.message.text;
    if (redact(input)!==input) return ctx.reply("Remove credentials from the request.");
    const browser=/^\/browser(?:@\w+)?(?:\s|$)/.test(input);
    if (browser && ctx.chat.type!=="private") return ctx.reply("Use the owner's private chat.");
    const repair = /^\/repair(?:@\w+)?(?:\s|$)/.test(input);
    const dir = input.replace(/^\/(?:browser|repair)(?:@\w+)?\s*/,"").trim();
    if (browser && !dir) return ctx.reply("Use /browser ABSOLUTE_PATH with a trusted static site and kyro.browser.json.");
    if (repair && !dir) return ctx.reply("Use /repair E:\\Projects\\my-api");
    let request;
    try { request = repair || browser ? undefined : parseProject(input); }
    catch { return ctx.reply("Use /new node-ts my-api E:\\Projects\\my-api"); }

    const controller = new AbortController();
    let task = "";
    // Return to the update loop so the owner can approve, reject or cancel.
    const options:ProjectOptions = {
      store,owner:owner(ctx.from.id,chat),signal:controller.signal,
      approve:(actions,signal)=>requestActionApproval(chat,actions,actions[0]!.taskId,actions[0]!.workspace,signal),
      notify:(id,stage)=>{
        task = id;
        projects.set(id,{chat,controller});
        void bot.telegram.sendMessage(chat,stage+"\n/cancel "+id).catch(()=>{});
      },
    };
    const execution = browser ? import("./browser/verify.js").then(({verifyBrowser})=>verifyBrowser(dir,options)) :
      request ? createProject(request,options) : repairProject(dir,{...options,routing:session(chat)});
    const label = browser ? "Browser check" : repair ? "Repair" : "Project setup";
    void execution.then(result=>bot.telegram.sendMessage(chat,
      (browser ? "Browser checks passed. Local evidence in " : "Project verified in ")+result.directory+"\n"+result.evidence+
        (browser ? "" : repair ? "\nRebuild the project to refresh your dist directory." : "\nRun npm start in the project to serve it again.")),
      error=>bot.telegram.sendMessage(chat,controller.signal.aborted ? label+" cancelled." :
        label+" stopped. "+(error instanceof Error ? redact(error.message).split("\n")[0] : "Check the destination.")))
      .catch(()=>console.error("Project result delivery failed"))
      .finally(()=>projects.delete(task));
  });

  const selected=new Map<number,{root:string;identity:string}>();
  function selectWorkspace(input:string) {
    const root=path.resolve(input);
    if (!path.isAbsolute(input) || root===path.parse(root).root || cleanDisplay(input)!==input ||
        /[\r\n\t]/.test(input) || !fs.lstatSync(root).isDirectory()) throw new Error("Invalid workspace");
    return {root,identity:directoryChain(root)};
  }
  bot.command("workspace",async ctx=>{
    if (!isOwner(ctx.from.id) || ctx.chat.type!=="private") return ctx.reply("Use the owner's private chat.");
    const input=ctx.message.text.replace(/^\/workspace(?:@\w+)?\s*/,"").trim();
    try {
      if (input==="clear") selected.delete(ctx.chat.id);
      else if (input) selected.set(ctx.chat.id,selectWorkspace(input));
      const choice=selected.get(ctx.chat.id);
      return ctx.reply(choice ? "Selected workspace\n"+choice.root :
        "No workspace selected. Use /workspace ABSOLUTE_PATH.");
    } catch { return ctx.reply("Select an existing absolute project directory without links."); }
  });

  bot.command("pause",async ctx=>{
    if (!isOwner(ctx.from.id) || ctx.chat.type!=="private") return ctx.reply("Use the owner's private chat.");
    const id=ctx.message.text.split(/\s+/)[1] ?? "";
    const entry=activePlans.get(id);
    if (!entry?.running || entry.chatId!==ctx.chat.id || entry.controller.signal.aborted) {
      return ctx.reply("No running plan with that ID in this chat.");
    }
    if (entry.resume) return ctx.reply("Already waiting for a model. Use /resume "+id);
    return ctx.reply(entry.pause.request());
  });

  bot.command(["tasks","task","status","history"],async ctx=>{
    if (!isOwner(ctx.from.id)) return ctx.reply("Access denied.");
    const user=owner(ctx.from.id,ctx.chat.id);
    const [command,id]=ctx.message.text.replace(/@\w+/,"").split(/\s+/);
    if ((command==="/status" || command==="/history") && ctx.chat.type!=="private") {
      return ctx.reply("Use the owner's private chat.");
    }
    try {
      if (command==="/status" && id) {
        const draft=activePlans.get(id);
        if (draft && draft.chatId===ctx.chat.id && !draft.running && Date.now()<draft.expires) {
          return ctx.reply(id+" | awaiting plan approval");
        }
      }
      const summary=id && command==="/status" ? taskView(store,user,id).detail : cleanDisplay(store.summary(user,id));
      if (summary.length>3900) return ctx.replyWithDocument({source:Buffer.from(summary),filename:"kyro-task.txt"});
      return ctx.reply(summary);
    } catch { return ctx.reply("Task unavailable."); }
  });

  const help=[
    "KYRO commands",
    "/workspace PATH - Select an existing private workspace for this session. Use clear to unset.",
    "/run GOAL - Review a direct Agent task in the selected workspace",
    "/plan GOAL - Review a multi-step plan",
    "/spec GOAL - Review a feature specification",
    "Optional lines on a new task: workspace: ABSOLUTE_PATH and profile: NAME",
    "/revise ID feedback - Replace a pending draft",
    "/replan ID feedback - Replan a failed specification",
    "/status ID - Progress, results and recorded checks",
    "/tasks or /history - Recent tasks",
    "/task ID - Full task journal summary",
    "/pause ID - Pause a running plan at a checkpoint",
    "/resume ID - Continue paused or interrupted work",
    "/cancel ID - Stop a task",
    "/diff ID [PATH] or /changes ID [PATH] - Review recorded files",
    "/rollback ID PATH - Review a reverse diff",
    "/new node-ts NAME PATH - Create and verify an HTTP project",
    "/repair PATH - Check and repair a TypeScript project",
    "/browser PATH - Check a static site",
    "/repo, /memory, /git - Inspect a workspace",
    "/queue - Manage background jobs",
    "/model help, /providers - Model settings and health",
    "/start, /help, /ping, /id - Bot commands",
  ].join("\n");
  bot.start(ctx=>ctx.reply("Welcome to KYRO!\n\n"+help));
  bot.help(ctx=>ctx.reply(help));

  bot.command("ping", async (ctx) => {
    await ctx.reply("Pong! KYRO is online.");
  });

  bot.command("id", async (ctx) => {
    if (
      env.telegramAllowedUserId &&
      !isOwner(ctx.from?.id)
    ) {
      await ctx.reply("Access denied.");
      return;
    }

    await ctx.reply(`Your Telegram user ID is: ${ctx.from.id}`);
  });

  bot.command(["model", "models", "providers", "provider", "budget"], async ctx => {
    if (!isOwner(ctx.from.id)) return ctx.reply("Access denied.");
    const output = await modelCommand(ctx.message.text);
    for (let i = 0; i < output.length; i += 3900) await ctx.reply(output.slice(i, i + 3900));
  });

  bot.command("resume", async ctx => {
    if (!isOwner(ctx.from.id)) return ctx.reply("Access denied.");
    const id = ctx.message.text.split(/\s+/)[1] ?? "";
    const entry = activePlans.get(id);
    if (!entry) {
      try {
        const planner = new Planner(store,owner(ctx.from.id,ctx.chat.id));
        const {workspace} = planner.restore(id);
        const restored: ActivePlan = {
          planner, routing:session(ctx.chat.id), workspacePath:workspace, chatId:ctx.chat.id,
          pause:new TaskPause(),privateChat:ctx.chat.type==="private",running:true, expires:Date.now(), controller:new AbortController(),
        };
        activePlans.set(id,restored);
        launchPlan(id,restored,true);
        return ctx.reply("Checking saved evidence for "+id);
      } catch (error) {
        return ctx.reply(error instanceof Error ? redact(error.message) : "Task unavailable.");
      }
    }
    if (entry.chatId===ctx.chat.id && entry.pause.resume()) return ctx.reply("Manual pause released.");
    if (!entry.resume || entry.chatId !== ctx.chat.id) return ctx.reply("No paused plan with that ID.");
    entry.resume();
    return ctx.reply("Checking model availability.");
  });
  bot.command(["plan","run","spec","revise","replan"], async (ctx) => {
    if (!isOwner(ctx.from?.id)) {
      await ctx.reply(
        "Access denied. Configure TELEGRAM_ALLOWED_USER_ID in .env.",
      );
      return;
    }

    const messageText =
      ctx.message && "text" in ctx.message ? ctx.message.text : "";

    const command=messageText.split(/[@\s]/)[0]!;
    if (command!=="/plan" && ctx.chat.type!=="private") return ctx.reply("Use the owner's private chat.");
    const rawRequest=messageText.replace(/^\/\w+(?:@\w+)?\s*/,"").trim();

    if (redact(rawRequest) !== rawRequest) {
      await ctx.reply("Remove credentials from the request. Configure keys locally.");
      return;
    }
    const revise=command==="/revise" || command==="/replan";
    const [previousId="",...feedback]=rawRequest.split(/\s+/);
    let prior:ActivePlan|undefined;
    let original:string|undefined;
    if (revise) {
      if (!feedback.length) return ctx.reply("Provide the draft ID and feedback.");
      if (command==="/revise") {
        prior=activePlans.get(previousId);
        if (!prior || prior.running || prior.chatId!==ctx.chat.id || prior.expires<=Date.now() ||
            !prior.planner.getPlan(previousId)) return ctx.reply("Draft unavailable.");
        original=prior.workspacePath;
      } else {
        try {
          const record=store.inspect(owner(ctx.from.id,ctx.chat.id),previousId);
          if (record.status!=="failed" || !record.data.specification) return ctx.reply("Use a failed specification ID.");
          original=record.data.workspace;
        } catch { return ctx.reply("Specification unavailable."); }
      }
    }
    const previous=prior?.planner.getPlan(previousId);
    const direct=command==="/run" || !!prior?.direct;
    const specification=command==="/spec" || command==="/replan" || !!previous?.specification;
    const requestLines = rawRequest.split(/\r?\n/);
    const profiles=requestLines.filter(line=>/^\s*profile\s*:/i.test(line));
    const profile=profiles[0]?.replace(/^\s*profile\s*:/i,"").trim();
    if (profiles.length && (revise || ctx.chat.type!=="private" || profiles.length!==1 || !profile ||
        !Object.hasOwn(modelGateway().config.profiles,profile) || modelGateway().config.profiles[profile]!.maxCostUsd)) {
      return ctx.reply("Use one configured free profile on a new /run, /plan or /spec in private chat.");
    }
    const paths=requestLines.filter(line=>/^\s*workspace\s*:/i.test(line));
    if (paths.length>1 || (revise && paths.length)) return ctx.reply("Use one workspace on a new task only.");
    const workspaceLine=paths[0];
    const choice=ctx.chat.type==="private" && !original && !workspaceLine ? selected.get(ctx.chat.id) : undefined;
    const rawWorkspacePath=original ?? workspaceLine?.replace(/^\s*workspace\s*:/i,"").trim() ?? choice?.root ?? process.cwd();

    if (!rawWorkspacePath) {
      await ctx.reply("Please provide a workspace path.");
      return;
    }

    if (workspaceLine && !path.isAbsolute(rawWorkspacePath)) {
      await ctx.reply(
        "Please provide an absolute workspace path, for example: E:\\Projects\\TaskFlow",
      );
      return;
    }

    const workspacePath = path.resolve(original ?? rawWorkspacePath);
    let directoryId:string|undefined;
    try {
      if (direct || specification || choice || original) {
        if (!original && !workspaceLine && !choice) throw new Error();
        directoryId=selectWorkspace(workspacePath).identity;
        const expected=prior?.directoryId ?? choice?.identity;
        if (expected!==undefined && expected!==directoryId) throw new Error();
      } else if (fs.existsSync(workspacePath)) {
        if (!fs.statSync(workspacePath).isDirectory()) throw new Error();
        directoryId=directoryChain(workspacePath);
      }
    } catch {
      return ctx.reply("Select an existing workspace with /workspace ABSOLUTE_PATH or add a workspace: line.");
    }

    const goalLines=requestLines.filter(line=>line!==workspaceLine && line!==profiles[0]);

    const goal=previous && !specification
      ? previous.goal+"\nAdditional instructions from owner: "+feedback.join(" ")
      : goalLines.join("\n").trim();

    if (goal.length>8000) return ctx.reply("Please shorten this request.");
    if (!goal) {
      await ctx.reply(
        "Usage:\n/plan Create a TypeScript project\nworkspace: E:\\Projects\\MyProject",
      );
      return;
    }

    if (prior) activePlans.delete(previousId);
    const statusMessage = await ctx.reply(direct ? "Preparing Agent task..." : "Generating your plan...");
    let draftId:string|undefined;

    try {
      const planner = prior?.planner ?? new Planner(store,owner(ctx.from.id,ctx.chat.id));
      const routing = prior?.routing ?? session(ctx.chat.id);
      routing.bindWorkspace(workspacePath);
      if (profile) await routing.useProfile(profile);
      const plan = direct ? planner.createPlanFromSteps(goal,[{id:"agent",description:goal,dependencies:[]}])
        : revise && specification ? await planner.reviseSpecification(previousId,feedback.join(" "),routing)
        : specification ? await planner.createSpecification(goal,routing) : await planner.createPlan(goal,routing);
      draftId=plan.id;

      activePlans.set(plan.id, {
        planner, routing,
        chatId: ctx.chat.id,
        privateChat:ctx.chat.type==="private",running: false, pause:new TaskPause(),messageId:statusMessage.message_id,direct,
        ...(directoryId!==undefined && {directoryId}),
        workspacePath,
        expires: Date.now() + approvalMs,
        controller: new AbortController(),
      });

      setTimeout(() => {
        const entry = activePlans.get(plan.id);
        if (entry && !entry.running) activePlans.delete(plan.id);
      }, approvalMs).unref();

      const stepsText = plan.steps
        .map(
          (step) =>
            `${step.id}: ${step.description}\n` +
            `Dependencies: ${step.dependencies.join(", ") || "None"}`,
        )
        .join("\n\n");

      const detail=(plan.specification ? review(plan.specification) : direct ? "Direct Agent task" : stepsText)+
        (ctx.chat.type==="private" ? "\nTo revise, send /revise "+plan.id+" followed by feedback." : "");
      const proposal = `Plan ${plan.id}\nGoal: ${plan.goal}\nWorkspace: ${workspacePath}\n${routing.policy ? "Profile "+routing.policy.name+"\n" : ""}\n${detail}`;
      if (redact(proposal) !== proposal) {
        activePlans.delete(plan.id);
        throw new Error("Sensitive plan blocked");
      }
      if (proposal.length > 3900) {
        await ctx.telegram.sendDocument(ctx.chat.id, {
          source: Buffer.from(proposal), filename: "kyro-plan.txt",
        });
      }
      await ctx.telegram.editMessageText(
        ctx.chat.id,
        statusMessage.message_id,
        undefined,
        proposal.length > 3900 ? "Review the attached plan " + plan.id : proposal,
        {
          reply_markup: {
            inline_keyboard: [
              [
                {
                  text: "✅ Approve plan",
                  callback_data: `plan:approve:${plan.id}`,
                },
                {
                  text: "❌ Reject plan",
                  callback_data: `plan:reject:${plan.id}`,
                },
              ],
            ],
          },
        },
      );
    } catch (error) {
      if (draftId) activePlans.delete(draftId);
      await ctx.reply(error instanceof RoutingPaused ? error.message + " Retry /plan when ready." :
        "Could not generate or display the plan. Check provider and bot settings.");
    }
  });

  bot.command("cancel", async ctx => {
    if (!isOwner(ctx.from.id)) return ctx.reply("Access denied.");
    const id = ctx.message.text.split(/\s+/)[1] ?? "";
    const project = projects.get(id);
    if (project && project.chat === ctx.chat.id) {
      project.controller.abort(new Error("Cancelled by owner"));
      return ctx.reply("Cancellation requested.");
    }
    const entry = activePlans.get(id);
    if (!entry) {
      try {
        store.cancel(owner(ctx.from.id,ctx.chat.id),id);
        return ctx.reply("Task cancelled.");
      } catch { return ctx.reply("No cancellable task with that ID."); }
    }
    if (entry.chatId !== ctx.chat.id) return ctx.reply("Use /cancel <plan ID>.");
    entry.controller.abort(new Error("Cancelled by owner"));
    if (!entry.running) activePlans.delete(id);
    return ctx.reply("Cancellation requested.");
  });

  bot.action(/^plan:(approve|reject):(plan_[a-f0-9-]+)$/, async ctx => {
    const planId = ctx.match[2]!;
    const entry = activePlans.get(planId);
    if (!isOwner(ctx.from.id) || !entry || entry.chatId !== ctx.chat?.id ||
        entry.messageId!==ctx.callbackQuery.message?.message_id ||
        entry.running || Date.now() >= entry.expires) {
      await ctx.answerCbQuery("Plan unavailable or already handled.").catch(() => {});
      return;
    }

    // Consume the decision before any network I/O.
    if (ctx.match[1] === "reject") {
      activePlans.delete(planId);
      await ctx.answerCbQuery("Plan rejected.").catch(() => {});
      await ctx.editMessageText("Plan rejected. No steps were executed.").catch(() => {});
      return;
    }
    entry.running = true;
    void ctx.answerCbQuery("Plan approved.").catch(() => {});
    void ctx.editMessageText("Running. To stop, use /cancel " + planId).catch(() => {});

    launchPlan(planId,entry,false);

  });

  bot.action(/^action:(approve|reject):([a-f0-9-]+)$/, async ctx => {
    const pending = pendingApprovals.get(ctx.match[2]!);
    if (!isOwner(ctx.from.id) || !pending || pending.chatId !== ctx.chat?.id ||
        await pending.messageId!==ctx.callbackQuery.message?.message_id ||
        pendingApprovals.get(ctx.match[2]!)!==pending || Date.now() >= pending.expires) {
      await ctx.answerCbQuery("Approval unavailable.").catch(() => {});
      return;
    }
    const approved = ctx.match[1] === "approve";
    pending.decide(approved);
    await ctx.answerCbQuery(approved ? "Approved." : "Rejected.").catch(() => {});
  });

  bot.catch((error) => {
    console.error("Telegram bot error");
  });

  const shutdown=(signal:string)=>{
    void stopQueue().catch(()=>console.error("Queue shutdown failed")).finally(()=>bot.stop(signal));
  };
  process.once("SIGINT",()=>shutdown("SIGINT"));
  process.once("SIGTERM",()=>shutdown("SIGTERM"));
  await bot.launch();
  console.log("KYRO Telegram bot is running.");
}
