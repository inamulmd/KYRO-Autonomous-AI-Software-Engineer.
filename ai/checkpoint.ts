import fs from "node:fs";
import path from "node:path";
import { homedir } from "node:os";
import { randomUUID } from "node:crypto";
import type { ActionLog } from "../modes/agent/types.js";
import type { RouteEvent } from "./model-gateway.js";
import { redact } from "./providers.js";

// A non-executable record for review. Only the live runtime can resume a pending turn.
export interface PauseRecord {
  taskId: string;
  workspace: string;
  step: number;
  steps: number;
  requests: number;
  reportedTokens: number;
  profile?: string | undefined;
  costMicros?:number;
  turns: number;
  tools: number;
  reason: string;
  retryAt?: number | undefined;
  history: readonly RouteEvent[];
  actions: Pick<ActionLog,"id"|"type"|"status"|"userApproved"|"path"|"evidence">[];
}

export function writePauseRecord(record: PauseRecord, directory = path.join(homedir(), ".kyro", "checkpoints")) {
  fs.mkdirSync(directory,{recursive:true,mode:0o700});
  const file = path.join(directory, randomUUID()+".json");
  const payload = JSON.stringify({...record, recordedAt:new Date().toISOString()},
    (_key, v) => typeof v === "string" ? redact(v) : v, 2);
  fs.writeFileSync(file, payload, {flag:"wx",mode:0o600,flush:true});
  return file;
}
