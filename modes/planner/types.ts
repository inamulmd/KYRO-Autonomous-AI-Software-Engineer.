import type { Specification } from "../spec/specification.js";
import type { RouteEvent } from "../../ai/model-gateway.js";
import type { ActionLog } from "../agent/types.js";

export type PlanStatus =
  | "pending"
  | "paused"
  | "in_progress"
  | "completed"
  | "failed"
  | "cancelled";

export type PlanStepStatus =
  | "pending"
  | "in_progress"
  | "completed"
  | "failed"
  | "skipped";

export interface PlanStep {
  id: string;
  description: string;
  status: PlanStepStatus;
  dependencies: string[];
  result?: string;
  error?: string;
}

export interface Plan {
  id: string;
  goal: string;
  status: PlanStatus;
  steps: PlanStep[];
  specification?: Specification;
  routingHistory?: readonly RouteEvent[];
  actions?: readonly ActionLog[];
  createdAt: Date;
  updatedAt: Date;
}
