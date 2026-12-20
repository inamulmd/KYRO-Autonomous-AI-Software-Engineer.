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

program.parse();
