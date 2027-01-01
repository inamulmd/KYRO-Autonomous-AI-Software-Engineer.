import path from "node:path";

export type ActionType =
  | "file_create"
  | "file_modify"
  | "file_delete"
  | "folder_create"
  | "folder_delete"
  | "code_analysis"
  | "tool_execute";

export type ActionStatus =
  | "pending"
  | "executed"
  | "approved"
  | "running"
  | "failed"
  | "cancelled"
  | "expired"
  | "rejected";

export interface ActionLog {
  stepId?: string;
  effectHash?: string;
  contentHash?: string;
  taskId: string;
  workspace: string;
  id: string;
  timestamp: Date;
  type: ActionType;
  path: string;
  details: {
    before?: string;
    after?: string;
    toolName?: string;
    toolResult?: string;
    error?: string;
    command?: string;
    toolCallId?: string;
  };
  status: ActionStatus;
  userApproved?: boolean;
  durationMs?: number;
  shell?: ShellResult;
  evidence?: string;
  error?: string;
}

export interface AgentConfig {
  codebasePath: string;
  maxFileSizeToRead: number;
  excludePatterns: string[];
  tools: {
    allowShellExecution: boolean;
    allowFileModification: boolean;
    allowFileCreation: boolean;
    allowFolderCreation: boolean;
  };
}

export const defaultAgentConfig = ( workspacePath: string = process.cwd(),): AgentConfig => ({
  codebasePath: path.resolve(workspacePath),
  maxFileSizeToRead: 1024 * 1024,
  excludePatterns: [
    "node_modules",
    ".kyro",
    ".git",
    "dist",
    "build",
    ".next",
    "*.log",
    ".env*",
  ],
  tools: {
    allowShellExecution: true,
    allowFileModification: true,
    allowFileCreation: true,
    allowFolderCreation: true,
  },
});

export function isMutationType(t: ActionType): boolean {
  return (
    t === "file_create" ||
    t === "file_modify" ||
    t === "file_delete" ||
    t === "folder_create" ||
    t === "folder_delete" ||
    t === "tool_execute"
  );
}

export interface ShellResult {
  command: string;
  stdout: string;
  stderr: string;
  exitCode: number | null;
  error?: string;
}
