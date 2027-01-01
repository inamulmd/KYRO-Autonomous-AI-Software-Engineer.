import { Command } from "commander";
import "dotenv/config";

const program = new Command();

program
  .name("KYRO")
  .description("KYRO - AI Agent")
  .version("1.0.0");

program
  .command("wakeup")
  .description("Wake up KYRO")
  .action(async ()=>{
    const {runWakeup}=await import("./tui/wakeup.js");
    await runWakeup();
  });

program.command("tasks")
  .description("Review KYRO task history, progress and recorded checks")
  .argument("[id]","Task ID from the history list")
  .option("--telegram","Read the configured Telegram owner's private tasks")
  .option("--watch","Follow a running task until it stops")
  .option("--changes","List changed files for a finished task")
  .option("--diff <file>","Review one recorded file change")
  .action(async (id,options)=>{
    const {tasksCLI}=await import("./modes/task-view.js");
    await tasksCLI(id,options);
  });

program.command("extensions")
  .description("Discover skills and review or run a local MCP workflow")
  .argument("[action]","list, inspect, check or run","list")
  .argument("[name]","Registered workflow name")
  .option("--workspace <path>","Project directory",process.cwd())
  .action(async (action,name,options)=>{
    const {extensionsCLI}=await import("./modes/extensions/cli.js");
    await extensionsCLI(action,name,options.workspace);
  });

program.command("team")
  .description("Implement and independently verify one module from kyro.team.json")
  .argument("<workspace>","Absolute path to a trusted project outside KYRO")
  .option("--solo","Run the coder without reviewer probes")
  .option("--profile <name>","Free model profile")
  .action(async (workspace,options)=>{
    const {teamCLI}=await import("./modes/team/cli.js");
    await teamCLI(workspace,options);
  });

program.command("queue")
  .description("Schedule Agent tasks or control a worker. Use add, list, show, pause, resume, cancel or work.")
  .argument("[action]","Queue action","list")
  .argument("[value]","Quoted goal for add, or job ID")
  .option("--workspace <path>","Existing absolute project directory")
  .option("--profile <name>","Free task profile")
  .option("--priority <number>","0 to 9, highest first")
  .option("--at <time>","Earliest dispatch time in UTC ending in Z")
  .option("--drain","Exit work when no running or immediately available jobs remain")
  .action(async (action,value,fields)=>{
    const {queueCLI}=await import("./modes/queue/commands.js");
    await queueCLI(action,value,fields);
  });

await program.parseAsync();
