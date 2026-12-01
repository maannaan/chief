import type {
  AgentRole,
  DagMetadata,
  ExecutionScope,
  Mission,
  MissionPlan,
  MissionStatus,
  PlannedTask,
} from "./mission.js";

export type AuthMode = "static" | "idp";

export type AuthBootstrapResponse =
  | {
      authMode: "static";
      token: string;
    }
  | {
      authMode: "idp";
      tokenBootstrapAvailable: false;
      message: string;
    };

export interface VerificationTrustProof {
  canonicalWorkspace: string;
  issuedAt: string;
  token: string;
}

export interface MissionApprovalPayload {
  workspaceRoot: string;
  executionScope: ExecutionScope;
  trustProof?: VerificationTrustProof;
  expectedPlanHash?: string;
}

export interface MissionExecutePayload {
  workspaceRoot?: string;
  taskActions?: Record<string, { tool: ToolName; params: Record<string, unknown> }>;
}

export interface MissionDagResponse extends DagMetadata {
  missionId: string;
  status: MissionStatus;
  planHash: string | null;
  tasks: PlannedTask[];
}

export interface MissionPlanResponse {
  mission: Mission;
  plan: MissionPlan;
  dag: DagMetadata;
  planHash: string | null;
}

export interface WorkspaceTrustGrantRequest {
  workspacePath: string;
  grantedBy?: string;
  confirmed: boolean;
}

export interface WorkspaceTrustRevokeRequest {
  workspacePath: string;
  reason?: string;
}

export interface TrustedWorkspaceEntry {
  canonicalPath: string;
  trustedAt: string;
  grantedBy: string;
}

export interface WorkspaceTrustGrantResponse extends TrustedWorkspaceEntry {
  status: "TRUSTED";
  warning: string;
}

export interface WorkspaceTrustRevokeResponse {
  status: "REVOKED";
  canonicalPath: string;
  revokedAt: string;
  reason: string;
}

export interface WorkspaceTrustListResponse {
  workspaces: TrustedWorkspaceEntry[];
}

export interface WorkspaceTrustCheckResponse {
  workspacePath: string;
  trusted: boolean;
}

export type RiskLevel = "LOW" | "MEDIUM" | "HIGH";

export type ApprovalStatus = "PENDING" | "APPROVED" | "REJECTED" | "EXPIRED" | "CONSUMED";

export type ApprovalDecision =
  | "AUTO_APPROVED"
  | "HUMAN_APPROVED"
  | "REJECTED"
  | "BLOCKED_POLICY"
  | "OPERATOR_ACTION";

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
