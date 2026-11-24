import type { AgentRole } from "./mission.js";

export type RiskLevel = "LOW" | "MEDIUM" | "HIGH";

export type ApprovalStatus = "PENDING" | "APPROVED" | "REJECTED" | "EXPIRED" | "CONSUMED";

export type ApprovalDecision =
  | "AUTO_APPROVED"
  | "HUMAN_APPROVED"
  | "REJECTED"
  | "BLOCKED_POLICY";

export type ExecutionStatus = "SUCCESS" | "FAILED" | "BLOCKED" | "TIMEOUT";

export type ToolName =
  | "list_directory"
  | "read_file"
  | "search_files"
  | "write_file"
  | "execute_approved_command"
  | "inspect_diff"
  | "run_approved_verification";

export const ROLE_CAPABILITIES: Record<AgentRole, ToolName[]> = {
  researcher: ["list_directory", "read_file", "search_files"],
  engineer: [
    "list_directory",
    "read_file",
    "search_files",
    "write_file",
    "execute_approved_command",
  ],
  reviewer: [
    "list_directory",
    "read_file",
    "inspect_diff",
    "run_approved_verification",
  ],
};

export interface ApprovalRequest {
  id: string;
  taskId: string;
  actionType: "file_write" | "command_exec" | "network_request";
  description: string;
  payload: string;
  payloadHash: string;
  workspaceRoot: string;
  riskLevel: RiskLevel;
  status: ApprovalStatus;
  createdAt: string;
  expiresAt: string;
  respondedAt?: string;
}

export interface AuditLogEntry {
  id: string;
  missionId: string;
  taskId: string;
  agentRole: AgentRole;
  toolName: ToolName;
  operation: string;
  workspaceRoot: string;
  targetPathOrCommand: string;
  approvalId?: string;
  approvalDecision: ApprovalDecision;
  status: ExecutionStatus;
  blockReason?: string;
  exitCode?: number;
  outputSummary?: string;
  startedAt: string;
  completedAt: string;
  durationMs: number;
}
