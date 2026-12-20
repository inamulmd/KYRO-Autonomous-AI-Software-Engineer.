import { confirm, intro, isCancel, outro, text } from "@clack/prompts";
import { askAI, type Message } from "../ai/chat.js";
import { TaskRun, limited } from "./agent/agent.js";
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

export async function startCLI() {
  intro("KYRO CLI");

  const mode = await text({
    message: "Choose your mode (chat/agent/planner)",
    placeholder: "planner",
  });

  if (mode === "planner") {
    const goal = await text({
      message: "What goal should the Planner complete?",
      placeholder: "Create a TypeScript calculator project",
    });

    if (isCancel(goal) || typeof goal !== "string" || !goal.trim()) {
      outro("Planner cancelled.");
      return;
    }

    const planner = new Planner();

    try {
      const plan = await planner.createPlan(goal.trim());

      console.log("\nGenerated plan:");
      console.log(`Goal: ${plan.goal}`);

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

      const completedPlan = await withCancellation(signal =>
        planner.runPlan(plan.id, approveCLI, process.cwd(), { signal }));

      console.log("\nPlanner execution results:");

      for (const step of completedPlan.steps) {
        console.log(`${step.id}: ${step.status}`);

        if (step.result) console.log(step.result);
        if (step.error) {
          console.log(`Error: ${step.error}`);
        }
      }

      outro(`Planner finished with status: ${completedPlan.status}`);
    } catch (error) {
      console.error(
        "Planner failed:",
        error instanceof Error ? error.message : String(error),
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
      const result = await withCancellation(signal =>
        new TaskRun(prompt, process.cwd(), approveCLI, { signal }).step(prompt, prompt));
      console.log(result);
      outro("Agent session finished.");
    } catch (error) {
      outro(error instanceof Error ? error.message : "Agent failed");
    }
    return;
  }

  const messages: Message[] = [];

  while (true) {
    const input = await text({
      message: "You:",
      placeholder: "Type your message...",
    });

    if (typeof input !== "string") {
      break;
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
      const result = await askAI(messages);

      let response = "";
      for await (const chunk of result.textStream) {
        process.stdout.write(chunk);
        response += chunk;
      }
      if (!response) response = await result.text;

      messages.push({
        role: "assistant",
        content: response,
      });

      console.log("\n");
    } catch (error) {
      console.error("\nSomething went wrong:", error);
    }
  }

  outro("Goodbye from KYRO!");
}
