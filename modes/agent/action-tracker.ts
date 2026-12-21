import { assertReviewable, fileAction } from "../git/review.js";
import { redact } from "../../ai/providers.js";
import { createHash, randomUUID } from "node:crypto";
import type { ActionLog, ActionStatus } from "./types.js";
import { isMutationType } from "./types.js";

const next: Partial<Record<ActionStatus, ActionStatus[]>> = {
  pending: ["approved", "rejected", "expired", "cancelled"],
  approved: ["running", "cancelled"],
  running: ["executed", "failed", "cancelled"],
};

export function contentDigest(data: string | Buffer) {
  return createHash("sha256").update(data).digest("hex");
}

export function actionDigest(action: ActionLog) {
  return action.effectHash ?? contentDigest(JSON.stringify([
    action.type, action.path, action.details.command, action.details.after,
  ]));
}

export class ActionTracker {
  stepId = "";
  onChange?: () => void;

  restore(action: ActionLog) {
    if (action.status !== "executed" || this.actions.has(action.id)) throw new Error("Invalid action history");
    this.actions.set(action.id, Object.freeze({...action, details:Object.freeze({...action.details})}));
  }

  private readonly actions = new Map<string, ActionLog>();

  constructor(private readonly taskId: string = randomUUID(), private readonly workspace = process.cwd()) {}

  log(entry: Omit<ActionLog, "id" | "timestamp" | "taskId" | "workspace">): ActionLog {
    if (entry.status !== (isMutationType(entry.type) ? "pending" : "executed")) {
      throw new Error("Invalid initial action status");
    }
    const details = { ...entry.details };
    if (fileAction(entry)) assertReviewable(entry.path,details.before,details.after);
    if (entry.type === "code_analysis" && details.after) details.after = redact(details.after);
    // Never request approval for an operation whose exact contents cannot be displayed.
    if ([entry.path, this.workspace, ...Object.values(details)].some(v => v && redact(v) !== v)) {
      throw new Error("Sensitive action blocked");
    }
    const action = Object.freeze({
      ...entry, stepId:this.stepId, taskId: this.taskId, workspace: this.workspace, id: randomUUID(), timestamp: new Date(),
      details: Object.freeze(details),
    });
    this.actions.set(action.id, action);
    this.onChange?.();
    return action;
  }

  getActions(): readonly ActionLog[] {
    return Array.from(this.actions.values());
  }

  getPendingMutations(): ActionLog[] {
    return this.getActions().filter(a => a.status === "pending");
  }

  updateStatus(id: string, status: ActionStatus,
    result: Partial<Pick<ActionLog, "evidence" | "error" | "durationMs" | "shell">> = {}
  ): ActionLog {
    const current = this.actions.get(id);
    if (!current || !next[current.status]?.includes(status)) {
      throw new Error("Invalid action transition to " + status);
    }
    const action = Object.freeze({
      ...current, ...result, status,
      userApproved: current.status === "pending" ? status === "approved" : current.userApproved === true,
    });
    this.actions.set(id, action);
    this.onChange?.();
    return action;
  }
}
