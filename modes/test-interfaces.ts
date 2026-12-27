import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import {tmpdir} from "node:os";
import path from "node:path";
import {spawn,spawnSync} from "node:child_process";
import {setTimeout as wait} from "node:timers/promises";
import {Telegraf,Telegram} from "telegraf";
import type {RunOptions,Approval} from "./agent/agent.js";
import {Planner} from "./planner/planner.js";
import {TaskStore} from "./task-store.js";
import {TaskPause} from "./task-pause.js";

async function until(check:()=>boolean) {
  const end=Date.now()+15000;
  while (!check()) {
    if (Date.now()>end) throw new Error("Timed out waiting for interface update");
    await wait(30);
  }
}

test("manual pause releases on cancellation and does not swallow the abort",async()=>{
  const pause=new TaskPause();
  const stop=new AbortController();
  pause.request();
  const events:boolean[]=[];
  const blocked=pause.checkpoint(stop.signal,value=>events.push(value));
  assert.deepEqual(events,[true]);
  stop.abort();
  await assert.rejects(blocked,/aborted/i);
  assert.deepEqual(events,[true,false]);
});

test("a private Telegram task is observable across processes with exact callback and evidence checks",
  {timeout:60000},async t=>{
  process.env.DOTENV_CONFIG_PATH=process.platform==="win32" ? "NUL" : "/dev/null";
  process.env.TELEGRAM_ALLOWED_USER_ID="42";
  process.env.TELEGRAM_BOT_TOKEN="telegram-offline-test-token";
  process.env.OPENROUTER_API_KEY="offline-test-credential";
  delete process.env.KYRO_MODEL_POOL;
  const {startTelegramBot}=await import("./telegram.js");
  const home=fs.mkdtempSync(path.join(tmpdir(),"kyro-interface-"));
  const root=path.join(home,"demo project");
  fs.mkdirSync(root);
  const store=new TaskStore(path.join(home,".kyro"));
  const file=path.join(root,"demo.txt");
  const owner="telegram:42:42";
  const options={env:{...process.env,HOME:home,USERPROFILE:home},windowsHide:true};
  const cmd=["--import","tsx","index.ts","tasks"];
  const cli=(...args:string[])=>spawnSync(process.execPath,[...cmd,...args],
    {...options,encoding:"utf8",timeout:15000});
  let bot!:Telegraf;
  let update=0,serial=0,runs=0;
  const messages:{text:string;button:string;messageId:number}[]=[];
  t.mock.method(Telegraf.prototype,"launch",async function(this:Telegraf) {
    bot=this;
    bot.botInfo={id:123,first_name:"Bot",is_bot:true,username:"kyro",
      can_join_groups:false,can_read_all_group_messages:false,supports_inline_queries:false};
  });
  t.mock.method(Telegram.prototype,"callApi",async (method:string,payload:{
    text?:string;message_id?:number;reply_markup?:{inline_keyboard:{callback_data:string}[][]};
  })=>{
    const messageId=payload.message_id ?? ++serial;
    const button=payload.reply_markup?.inline_keyboard[0]?.[0]?.callback_data ?? "";
    if (payload.text) messages.push({text:payload.text,button,messageId});
    return {message_id:messageId};
  });
  const original=Planner.prototype.runPlan;
  t.mock.method(Planner.prototype,"runPlan",function(this:Planner,id:string,approve:Approval,workspace:string,opts:RunOptions) {
    runs++;
    return original.call(this,id,approve,workspace,{...opts,infer:async conversation=>{
      if (conversation.length===1) {
        assert.match(JSON.stringify(conversation),/use the word ready/);
        return {text:"",calls:[{toolName:"create_file",toolCallId:"write",input:{path:"demo.txt",content:"ready"}}]};
      }
      return {text:"Saved demo.txt.",calls:[]};
    }});
  });
  let watcher:ReturnType<typeof spawn>|undefined;
  t.after(()=>{
    watcher?.kill();
    store.close();
    fs.rmSync(home,{recursive:true,force:true});
  });
  await startTelegramBot(store);
  const from={id:42,first_name:"Owner",is_bot:false};
  const chat={id:42,type:"private" as const,first_name:"Owner"};
  const send=async(text:string,chatId=42,userId=42)=>{
    await bot.handleUpdate({update_id:++update,message:{
      from:{...from,id:userId},chat:{...chat,id:chatId},message_id:++serial,date:1,text,
      entities:[{type:"bot_command",offset:0,length:text.split(" ")[0]!.length}],
    }});
    return messages.at(-1)!;
  };
  const press=async({button,messageId}:typeof messages[number],chatId=42,userId=42)=>{
    await bot.handleUpdate({update_id:++update,callback_query:{
      id:String(update),from:{...from,id:userId},chat_instance:"test",data:button,
      message:{chat:{...chat,id:chatId},message_id:messageId,date:1,text:"Approval",from},
    }});
  };
  assert.match((await send("/workspace "+root,42,77)).text,/private chat/);
  assert.match((await send("/run Create demo.txt")).text,/workspace/);
  assert.match((await send("/workspace "+root)).text,/Selected workspace/);
  assert.match((await send("/workspace",77)).text,/No workspace/);
  const draft=await send("/run Create a file named demo.txt");
  assert.match(draft.button,/^plan:approve:/);
  const old=draft.button.split(":")[2]!;
  const revised=await send("/revise "+old+" use the word ready");
  assert.match(revised.text,/Additional instructions/);
  const id=revised.button.split(":")[2]!;
  assert.notEqual(id,old);
  await press(draft);
  await press({...revised,messageId:1});
  await press(revised,77);
  await press(revised,42,77);
  assert.equal(runs,0);
  assert.match((await send("/status "+id)).text,/awaiting plan approval/);
  await press(revised);
  await until(()=>messages.some(m=>m.button.startsWith("action:approve:")));
  const action=messages.find(m=>m.button.startsWith("action:approve:"))!;
  assert.equal(store.inspect(owner,id).status,"in_progress");
  assert.match((await send("/pause "+id,77)).text,/No running/);
  assert.match((await send("/status "+id,77)).text,/unavailable/);
  assert.match((await send("/pause "+id)).text,/Pause requested/);
  await press({...action,messageId:revised.messageId});
  await press(action,42,77);
  assert.equal(store.inspect(owner,id).data.actions[0]!.status,"pending");

  const proc=spawn(process.execPath,[...cmd,id,"--telegram","--watch"],options);
  watcher=proc;
  let output="",errors="";
  proc.stdout.on("data",chunk=>{output+=chunk;});
  proc.stderr.on("data",chunk=>{errors+=chunk;});
  const closed=new Promise<number|null>(resolve=>proc.once("close",resolve));
  await until(()=>output.includes("Awaiting approval") || proc.exitCode!==null);
  assert.match(output,/in_progress/,errors);
  await Promise.all([press(action),press(action)]);
  await until(()=>output.includes("paused"));
  assert.equal(store.inspect(owner,id).status,"paused");
  assert.equal(fs.existsSync(file),false);
  await send("/resume "+id,77);
  assert.equal(store.inspect(owner,id).status,"paused");
  await send("/resume "+id);
  await until(()=>messages.some(m=>m.text.startsWith("Planner finished: completed")));
  assert.match(messages.find(m=>m.text.startsWith("Planner finished: completed"))!.text,/Verified 5 bytes/);
  assert.equal(await closed,0,errors);
  assert.equal(fs.readFileSync(file,"utf8"),"ready");
  assert.equal(runs,1);
  assert.match(output,/completed.*1\/1 steps complete/);
  assert.match(output,/file_create demo.txt \| Verified 5 bytes/);
  const status=(await send("/status "+id)).text;
  assert.ok(output.includes(status));
  assert.ok((await send("/history")).text.includes(id));
  assert.match((await send("/diff "+id+" demo.txt")).text,/\+ready/);
  const diff=cli(id,"--telegram","--diff","demo.txt");
  assert.equal(diff.status,0,diff.stderr);
  assert.match(diff.stdout,/\+ready/);
  const local=cli(id);
  assert.equal(local.status,1);
  assert.match(local.stderr,/Task unavailable/);
  assert.ok(!local.stdout.includes("demo.txt"));
  const replaced=await send("/run Create another file");
  fs.renameSync(root,path.join(home,"old project"));
  fs.mkdirSync(root);
  await press(replaced);
  await until(()=>messages.some(m=>m.text.includes("Selected workspace changed")));
  assert.equal(runs,1);
  assert.deepEqual(fs.readdirSync(root),[]);
  assert.match((await send("/workspace clear")).text,/No workspace/);
});
