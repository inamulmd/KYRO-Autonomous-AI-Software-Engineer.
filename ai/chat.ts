import { profileFor } from "./compatibility.js";
import { ToolHistory } from "./tool-history.js";
import { generateText, streamText, tool, type ModelMessage } from "ai";
import { z } from "zod";
import { resolveModel } from "./client.js";
import { ModelFailure } from "./model-errors.js";
import { modelGateway, RoutingSession } from "./model-gateway.js";
import { redact } from "./providers.js";
import { calculator } from "../tools/calculator.js";

export type Message = {
  role: "user" | "assistant";
  content: string;
};

const tools = {
  calculator: tool({
    description: "Calculate a mathematical expression.",
    inputSchema: z.object({ expression: z.string().describe("An expression such as 25 * 40") }),
    execute: async ({ expression }) => calculator(expression),
  }),
};

export async function askAI(
  messages: Message[], routing = new RoutingSession(modelGateway()), write?: (line: string) => void,
) {
  const signal = AbortSignal.timeout(120_000);
  const history: ModelMessage[] = [...messages];
  const toolHistory=new ToolHistory();
  // Route each calculator follow-up separately so each request consumes budget.
  for (let step = 0; step < 5; step++) {
    const turn = await routing.request({
      purpose: "chat", signal,
      minimumContext: Buffer.byteLength(JSON.stringify(history)) + 1024,
    }, async attempt => {
      const request = {
        model: await resolveModel(attempt,toolHistory), abortSignal: attempt.signal,
        maxOutputTokens: attempt.model.maxOutput, maxRetries: 0,
        system: "You are KYRO. Give concise, useful answers. Use the calculator for arithmetic.",
        messages: history, tools,
      };
      const result=profileFor(attempt.model.provider).completeTools ?
        await generateText({...request,include:{responseBody:attempt.model.provider==="gemini"}}) :
        streamText({...request,onError:()=>{}});
      // A credential can be split across deltas. Redact complete lines before display.
      let buffer = "";
      if ("fullStream" in result) for await (const part of result.fullStream) {
        attempt.signal.throwIfAborted();
        if (part.type === "error") throw part.error;
        if (part.type === "abort") throw new ModelFailure("timeout");
        if (part.type !== "text-delta" || !write) continue;
        buffer += part.text;
        const end = buffer.lastIndexOf("\n") + 1;
        if (end) {
          write(redact(buffer.slice(0,end)));
          buffer = buffer.slice(end);
        }
      }
      attempt.usage(await result.totalUsage);
      const reason = await result.finishReason;
      if ((reason === "tool-calls" || reason==="stop") && (await result.toolResults).length) {
        toolHistory.remember(attempt,"fullStream" in result?undefined:result.response.body,await result.toolCalls);
        return { followUp: (await result.response).messages };
      }
      const answer = await result.text;
      if (reason !== "stop" || !answer.trim()) throw new ModelFailure("invalid-output");
      attempt.signal.throwIfAborted();
      if (!("fullStream" in result))buffer=answer;
      if (buffer) write?.(redact(buffer));
      return { answer: redact(answer) };
    });
    if (turn.answer !== undefined) return turn.answer;
    history.push(...turn.followUp);
  }
  throw new Error("Calculator turn limit reached");
}
