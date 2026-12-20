import type { ModelMessage } from "ai";
import { ModelFailure } from "./model-errors.js";

// A byte-based upper estimate reserves space for tool schemas and the system message.
// Keep assistant/tool pairs intact. The full record stays in TaskRun.
export function fitMessages(messages: ModelMessage[], available: number): ModelMessage[] {
  const copy = structuredClone(messages);
  const fits = () => Buffer.byteLength(JSON.stringify(copy)) <= available;
  if (fits()) return copy;
  for (let i = 1; i < copy.length; i++) {
    const item = copy[i]!;
    if (item.role === "assistant" && Array.isArray(item.content)) {
      for (const part of item.content) {
        if (part.type !== "tool-call" || !part.input || typeof part.input !== "object") continue;
        if ("content" in part.input && typeof part.input.content === "string" && part.input.content.length > 256) {
          part.input.content = "[File contents omitted. Read the verified file if needed.]";
        }
      }
    }
    if (item.role === "tool") {
      for (const part of item.content) {
        if (part.type !== "tool-result" || part.output.type !== "text") continue;
        const value = part.output.value;
        if (value.length < 512) continue;
        if (["create_file","modify_file","delete_file","create_folder","execute_shell"].includes(part.toolName)) {
          const result = JSON.parse(value);
          if (result.shell) {
            const {command, exitCode} = result.shell;
            result.shell = {command, exitCode, outputOmitted:true};
          }
          part.output.value = JSON.stringify(result);
        } else {
          part.output.value = value.slice(0,256) + "\n[Truncated. Re-read if needed.]";
        }
      }
    }
    if (fits()) return copy;
  }
  throw new ModelFailure("context");
}
