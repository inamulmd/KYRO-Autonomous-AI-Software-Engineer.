import { createBrowserDemo } from "./browser/demo.js";
import { TaskStore } from "./task-store.js";
import test from "node:test";
import assert from "node:assert/strict";
import { Telegraf, Telegram } from "telegraf";
import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { TaskRun, type Approval, type RunOptions, type Infer } from "./agent/agent.js";
import { Planner } from "./planner/planner.js";

test("overlapping plan callbacks start once and acknowledge each press once", {timeout: 15_000}, async t => {
  process.env.KYRO_MODEL_POOL=JSON.stringify({
    models:[{id:"openrouter/free",billing:"free",inputCost:0,outputCost:0,tools:true,structured:true}],
    profiles:{small:{models:["openrouter/free"],maxRequests:5}},
  });
  process.env.DOTENV_CONFIG_PATH = process.platform === "win32" ? "NUL" : "/dev/null";
  process.env.OPENROUTER_API_KEY = "test-credential-only";
  process.env.TELEGRAM_ALLOWED_USER_ID = "42";
  process.env.TELEGRAM_BOT_TOKEN = "test-telegram-credential";
  const { startTelegramBot } = await import("./telegram.js");
  let bot!: Telegraf;
  const replies:string[]=[];
  let shown!:()=>void, cancelledBrowser!:()=>void;
  const review=new Promise<void>(resolve=>{shown=resolve;});
  const stoppedBrowser=new Promise<void>(resolve=>{cancelledBrowser=resolve;});
  let restored!:()=>void;
  const rolledBack=new Promise<void>(resolve=>{restored=resolve;});
  let planId = "";
  let runs = 0;
  let acknowledgements = 0;
  let actionButton = "";
  let resolveButton!: () => void;
  const ready = new Promise<void>(resolve => { resolveButton = resolve; });
  let notify!: () => void;
  const finished = new Promise<void>(resolve => { notify = resolve; });
  let projectButton="";
  let stopped!:()=>void;
  const rejected=new Promise<void>(resolve=>{stopped=resolve;});
  let repairStopped!:()=>void;
  const cancelled=new Promise<void>(resolve=>{repairStopped=resolve;});
  const root = fs.mkdtempSync(path.join(tmpdir(),"kyro-bot-"));
  t.after(() => fs.rmSync(root, { recursive:true, force:true }));
  const goal = "Create a file named a.txt";
  const infer: Infer = async messages => messages.length === 1 ?
    {text:"", calls:[{toolName:"create_file",toolCallId:"one",input:{path:"a.txt",content:"same"}}]} :
    {text:"Verified.",calls:[]};
  t.mock.method(Telegraf.prototype, "launch", async function(this: Telegraf) {
    bot = this;
    bot.botInfo = { id: 123, first_name: "Bot", is_bot: true, username: "kyro",
      can_join_groups: false, can_read_all_group_messages: false, supports_inline_queries: false };
  });
  t.mock.method(Telegram.prototype, "callApi", async (method: string, payload: {text?:string;reply_markup?:{inline_keyboard:{callback_data:string}[][]}}) => {
    if (payload.text) replies.push(payload.text);
    if (payload.text?.includes("headless Chromium") && payload.reply_markup) shown();
    if (payload.text==="Browser check cancelled.") cancelledBrowser();
    if (payload.text==="Restored a.txt") restored();
    if (method === "sendDocument" && payload.reply_markup) {
      projectButton=payload.reply_markup.inline_keyboard[0]![1]!.callback_data;
    }
    if (payload.text?.startsWith("Project setup stopped.")) stopped();
    if (payload.text==="Repair cancelled.") repairStopped();
    if (method === "sendMessage" && payload.reply_markup) {
      actionButton = payload.reply_markup.inline_keyboard[0]![0]!.callback_data;
      resolveButton();
    }
    if (payload.text?.startsWith("Planner finished: completed")) notify();
    if (method === "answerCallbackQuery") acknowledgements++;
    return { message_id: 1 };
  });
  t.mock.method(Planner.prototype, "createPlan", async function(this: Planner) {
    const plan = this.createPlanFromSteps(goal, [{id:"one", description:goal, dependencies:[]}]);
    planId = plan.id;
    return plan;
  });
  const runPlan = Planner.prototype.runPlan;
  t.mock.method(Planner.prototype, "runPlan", async function(this: Planner, id:string, approve: Approval, workspace:string, options:RunOptions) {
    runs++;
    return runPlan.call(this,id,approve,workspace,{...options,infer});
  });
  const state = fs.mkdtempSync(path.join(tmpdir(),"kyro-bot-db-"));
  const store = new TaskStore(state);
  t.after(()=>{ store.close(); fs.rmSync(state,{recursive:true,force:true}); });
  await startTelegramBot(store);
  const from = {id:42, first_name:"Owner", is_bot:false};
  const chat = {id:23, type:"private" as const, first_name:"Owner"};
  const message = {from, chat, message_id:1, date:1, text:"/plan offline\nworkspace: " + root,
    entities:[{type:"bot_command" as const, offset:0, length:5}]};
  await bot.handleUpdate({update_id:0, message:{...message,text:"/plan test-credential-only"}});
  assert.equal(planId,"","Reject a Telegram goal containing the configured credential");
  const profiled={...message,text:message.text+"\nprofile: small"};
  await bot.handleUpdate({update_id:40,message:{...profiled,chat:{id:-1,type:"group",title:"Group"}}});
  assert.match(replies.at(-1) ?? "",/private chat/);
  await bot.handleUpdate({update_id:41,message:{...message,text:message.text+"\nprofile: absent"}});
  assert.match(replies.at(-1) ?? "",/configured free profile/);
  assert.equal(planId,"");
  await bot.handleUpdate({update_id:1, message:profiled});
  assert.match(replies.at(-1) ?? "",/Profile small/);
  const press = (id: number) => bot.handleUpdate({ update_id:id,
    callback_query:{id:String(id), from, message, chat_instance:"test", data:"plan:approve:" + planId} });
  await Promise.all([press(2), press(3)]);
  assert.equal(runs, 1);
  assert.equal(acknowledgements, 2);
  await ready;
  const pressAction = (id:number, chatId=23, owner=42) => bot.handleUpdate({update_id:id,
    callback_query:{id:String(id), from:{...from,id:owner},
      message:{...message,chat:{...chat,id:chatId}}, chat_instance:"test", data:actionButton}});
  await pressAction(4,99);
  await pressAction(5,23,99);
  assert.deepEqual(fs.readdirSync(root),[]);
  await Promise.all([pressAction(6),pressAction(7)]);
  await finished;
  assert.equal(acknowledgements,6);
  assert.equal(store.inspect("telegram:42:23",planId).status,"completed");
  assert.equal(store.inspect("telegram:42:23",planId).data.policy?.name,"small");
  assert.equal(store.inspect("telegram:42:23",planId).data.requestLimit,5);
  assert.equal(store.list("telegram:42:99").length,0);
  await t.test("project approval belongs to the requesting owner and chat, and rejection writes nothing",async()=>{
    const destination = path.join(root,"new app");
    const command = {...message,text:"/new node-ts demo "+destination,
      entities:[{type:"bot_command" as const,offset:0,length:4}]};
    await bot.handleUpdate({update_id:8,message:{...command,from:{...from,id:88}}});
    assert.equal(projectButton,"");
    await bot.handleUpdate({update_id:9,message:command});
    assert.match(projectButton,/^action:reject:/);
    actionButton=projectButton;
    await pressAction(10,99);
    await pressAction(11,23,88);
    const item=store.list("telegram:42:23").find(t=>t.id.startsWith("project_"))!;
    assert.equal(item.status,"in_progress");
    await pressAction(12);
    await rejected;
    assert.equal(store.inspect("telegram:42:23",item.id).status,"failed");
    assert.equal(fs.existsSync(destination),false);
  });
  await t.test("only the originating Telegram chat can cancel repair before execution",async()=>{
    const workspace=path.join(root,"repair app");
    fs.mkdirSync(path.join(workspace,"src"),{recursive:true});
    fs.writeFileSync(path.join(workspace,"package.json"),'{"name":"service","scripts":{"start":"node dist/server.js"}}');
    fs.writeFileSync(path.join(workspace,"tsconfig.json"),'{"compilerOptions":{"strict":true}}');
    fs.writeFileSync(path.join(workspace,"src/server.ts"),"export const port=1234;");
    const send = (update_id:number,text:string,chatId=23)=>bot.handleUpdate({update_id,message:{
      ...message,chat:{...chat,id:chatId},text,
      entities:[{type:"bot_command" as const,offset:0,length:7}],
    }});
    await send(13,"/repair "+workspace);
    const item=store.list("telegram:42:23").find(t=>t.id.startsWith("repair_"))!;
    await send(14,"/cancel "+item.id,99);
    assert.equal(store.inspect("telegram:42:23",item.id).status,"in_progress");
    await send(15,"/cancel "+item.id);
    await cancelled;
    await pressAction(16);
    const record=store.inspect("telegram:42:23",item.id);
    assert.equal(record.status,"cancelled");
    assert.equal(record.data.actions[0]!.status,"cancelled");
    assert.equal(fs.existsSync(path.join(workspace,"dist")),false);
  });
  await t.test("repository inspection requires the owner and a private chat",async()=>{
    fs.writeFileSync(path.join(root,"billing.ts"),"export const invoiceRate = 1;");
    const repo={...message,text:"/repo refs invoiceRate\nworkspace: "+root};
    replies.length=0;
    await bot.handleUpdate({update_id:17,message:{...repo,from:{...from,id:88}}});
    await bot.handleUpdate({update_id:18,message:{...repo,chat:{id:-1,type:"group",title:"Group"}}});
    assert.doesNotMatch(replies.join("\n"),/billing\.ts/);
    await bot.handleUpdate({update_id:19,message:repo});
    assert.match(replies.at(-1) ?? "",/billing\.ts:1 const/);
  });
  await t.test("memory is private to the requesting owner, chat and workspace",async()=>{
    const command={...message,text:"/memory add decision Invoice uses queueing\nworkspace: "+root,
      entities:[{type:"bot_command" as const,offset:0,length:7}]};
    replies.length=0;
    await bot.handleUpdate({update_id:20,message:{...command,from:{...from,id:88}}});
    await bot.handleUpdate({update_id:21,message:{...command,chat:{id:-1,type:"group",title:"Group"}}});
    assert.equal(store.memory.list("telegram:88:23",root).length,0);
    assert.equal(store.memory.list("telegram:42:-1",root).length,0);
    await bot.handleUpdate({update_id:22,message:command});
    assert.match(replies.at(-1) ?? "",/^Saved [0-9a-f-]{36}/);
    const query={...command,text:"/memory find invoice\nworkspace: "+root};
    await bot.handleUpdate({update_id:23,message:{...query,chat:{...chat,id:99}}});
    assert.equal(replies.at(-1),"No active matches.");
    await bot.handleUpdate({update_id:24,message:query});
    assert.match(replies.at(-1) ?? "",/Invoice uses queueing/);
    assert.equal(store.memory.list("cli",root).length,0);
  });
  await t.test("private specification revision invalidates the first approval and allows cancellation",async t=>{
    const spec={product:"Add discounts",design:"Calculate integer prices",testFile:"pricing.test.mjs",
      requirements:[{id:"R1",description:"Discount",acceptance:"Reduce the total by ten percent"}],
      tasks:[{id:"T1",description:"Implement price calculation",requirements:["R1"],files:["pricing.mjs"],dependencies:[]}]};
    let drafts=0;
    t.mock.method(globalThis,"fetch",async()=>{
      drafts++;
      return Response.json({id:"test",model:"test",created:1,object:"chat.completion",
        choices:[{index:0,message:{role:"assistant",content:JSON.stringify(spec)},finish_reason:"stop"}],
        usage:{prompt_tokens:65,completion_tokens:30,total_tokens:95}});
    });
    const send=(update_id:number,command:string,id=42)=>bot.handleUpdate({update_id,message:{
      ...message,from:{...from,id},text:command,entities:[{type:"bot_command" as const,offset:0,length:command.indexOf(" ")}],
    }});
    const request="/spec Add checkout discounts\nworkspace: "+root;
    await send(25,request,88);
    assert.equal(drafts,0);
    await send(26,request);
    const first=replies.findLast(r=>r.startsWith("Plan plan_"))!;
    assert.match(first,/Specification revision 1/);
    assert.match(first,/Reduce the total/);
    const original=first.split("\n")[0]!.split(" ")[1]!;
    await send(27,"/revise "+original+" Use cents");
    const second=replies.findLast(r=>r.startsWith("Plan plan_"))!;
    assert.match(second,/Specification revision 2/);
    const revised=second.split("\n")[0]!.split(" ")[1]!;
    assert.notEqual(original,revised);
    await send(28,"/cancel "+revised);
    for (const [i,id] of [original,revised].entries()) {
      await bot.handleUpdate({update_id:29+i,callback_query:{id:"spec"+i,from,message,chat_instance:"test",data:"plan:approve:"+id}});
    }
    assert.equal(runs,1);
    assert.equal(drafts,2);
    assert.equal(fs.existsSync(path.join(root,"pricing.mjs")),false);
  });
  const cliRoot = fs.mkdtempSync(path.join(tmpdir(),"kyro-direct-"));
  t.after(() => fs.rmSync(cliRoot, {recursive:true,force:true}));
  await new TaskRun(goal,cliRoot,async () => true,{infer}).step(goal,goal);
  assert.deepEqual(fs.readFileSync(path.join(root,"a.txt")),fs.readFileSync(path.join(cliRoot,"a.txt")));
  await t.test("Telegram rollback requires the original private owner and an explicit confirmation",async()=>{
    const undo={...message,text:"/rollback "+planId+" a.txt",entities:[{type:"bot_command" as const,offset:0,length:9}]};
    actionButton="";
    await bot.handleUpdate({update_id:31,message:{...undo,from:{...from,id:88}}});
    assert.equal(actionButton,"");
    await bot.handleUpdate({update_id:32,message:undo});
    assert.match(replies.at(-1) ?? "",/-same/);
    assert.ok(actionButton);
    await pressAction(33,99);
    await pressAction(34,23,88);
    assert.equal(fs.readFileSync(path.join(root,"a.txt"),"utf8"),"same");
    await pressAction(35);
    await rolledBack;
    assert.equal(fs.existsSync(path.join(root,"a.txt")),false);
  });
  await t.test("browser verification requires a private owner and can be cancelled before launch",async()=>{
    const dir=createBrowserDemo(root);
    const command={...message,text:"/browser "+dir,entities:[{type:"bot_command" as const,offset:0,length:8}]};
    await bot.handleUpdate({update_id:36,message:{...command,chat:{id:-1,type:"group",title:"Group"}}});
    assert.match(replies.at(-1) ?? "",/private chat/);
    await bot.handleUpdate({update_id:37,message:{...command,from:{...from,id:88}}});
    assert.equal(replies.at(-1),"Access denied.");
    await bot.handleUpdate({update_id:38,message:command});
    await review;
    const owner="telegram:42:23";
    const item=store.list(owner).find(t=>t.id.startsWith("browser_"))!;
    assert.equal(item.status,"in_progress");
    await bot.handleUpdate({update_id:39,message:{...message,text:"/cancel "+item.id,
      entities:[{type:"bot_command" as const,offset:0,length:7}]}});
    await stoppedBrowser;
    assert.equal(store.inspect(owner,item.id).status,"cancelled");
    assert.equal(fs.existsSync(path.join(state,"browser",item.id)),false);
  });
  await t.test("private queue schedules supported free profiles and rejects cross-chat controls",async()=>{
    const cmd={...message,text:"/queue add Inspect this project\nworkspace: "+root+"\npriority: 7\nprofile: small\nat: 2099-01-02T10:00Z",
      entities:[{type:"bot_command" as const,offset:0,length:6}]};
    await bot.handleUpdate({update_id:42,message:{...cmd,from:{...from,id:88}}});
    await bot.handleUpdate({update_id:43,message:{...cmd,chat:{id:-1,type:"group",title:"Group"}}});
    assert.deepEqual(store.queue.list("telegram:88:23"),[]);
    assert.deepEqual(store.queue.list("telegram:42:-1"),[]);
    await bot.handleUpdate({update_id:44,message:cmd});
    assert.match(replies.at(-1) ?? "",/Queued job_/);
    const job=store.queue.list("telegram:42:23")[0]!;
    assert.equal(job.priority,7);
    assert.equal(job.due,Date.UTC(2099,0,2,10));
    const stop={...cmd,text:"/queue cancel "+job.id};
    await bot.handleUpdate({update_id:45,message:{...stop,chat:{...chat,id:99}}});
    assert.equal(replies.at(-1),"Job unavailable");
    await bot.handleUpdate({update_id:46,message:{...cmd,text:"/queue work"}});
    await bot.handleUpdate({update_id:47,message:{...cmd,text:"/queue stop"}});
    assert.equal(store.queue.inspect("telegram:42:23",job.id).job.status,"queued");
    await bot.handleUpdate({update_id:48,message:stop});
    assert.equal(store.queue.inspect("telegram:42:23",job.id).job.status,"cancelled");
  });
});
