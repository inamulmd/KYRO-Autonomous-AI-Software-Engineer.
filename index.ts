import { Command } from "commander";
import { runWakeup } from "./tui/wakeup.js";

const program = new Command();

program
  .name("KYRO")
  .description("KYRO - AI Agent")
  .version("1.0.0");

program
  .command("wakeup")
  .description("Wake up KYRO")
  .action(runWakeup);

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
