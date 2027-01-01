import { select } from "@clack/prompts";

export async function runWakeup () {
  console.log("\n🚀 KYRO is waking up...\n");

  const mode = await select({
    message: "Which mode do you want to use?",
    options: [
      {
        value: "cli",
        label: "CLI",
      },
      {
        value: "telegram",
        label: "Telegram",
      },
      {
        value: "exit",
        label: "Exit",
      },
    ],
  });

  if (mode === "cli") {
    const {startCLI}=await import("../modes/cli.js");
    await startCLI();
  }

  if (mode === "telegram") {
    const {startTelegramBot}=await import("../modes/telegram.js");
    await startTelegramBot();
  }

  if (mode === "exit") {
    console.log("Goodbye!");
  }
}
