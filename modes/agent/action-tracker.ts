import { randomUUID } from "node:crypto";
import type { ActionLog, ActionStatus } from "./types.js";
import { isMutationType } from "./types.js";

const next: Partial<Record<ActionStatus, ActionStatus[]>> = {
  pending: ["approved", "rejected", "expired", "cancelled"],
  approved: ["running", "cancelled"],
  running: ["executed", "failed", "cancelled"],
};

export class ActionTracker {
  private readonly actions = new Map<string, ActionLog>();

  constructor(private readonly taskId: string = randomUUID(), private readonly workspace = process.cwd()) {}

  log(entry: Omit<ActionLog, "id" | "timestamp" | "taskId" | "workspace">): ActionLog {
    if (entry.status !== (isMutationType(entry.type) ? "pending" : "executed")) {
      throw new Error("Invalid initial action status");
    }
    const action = Object.freeze({
      ...entry, taskId: this.taskId, workspace: this.workspace, id: randomUUID(), timestamp: new Date(),
      details: Object.freeze({ ...entry.details }),
    });
    this.actions.set(action.id, action);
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
    return action;
  }
}
