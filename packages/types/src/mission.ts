export type MissionStatus =
  | "DRAFT"
  | "PLANNING"
  | "EXECUTING"
  | "WAITING_APPROVAL"
  | "COMPLETED"
  | "FAILED";

export type TaskStatus =
  | "PENDING"
  | "IN_PROGRESS"
  | "WAITING_APPROVAL"
  | "VERIFYING"
  | "DONE"
  | "FAILED";

export type AgentRole = "researcher" | "engineer" | "reviewer";

export type ExecutionScope =
  | "read_only"
  | "workspace_write"
  | "verification_only"
  | "full_execution";

export interface Task {
  id: string;
  missionId: string;
  title: string;
  description: string;
  agentRole: AgentRole;
  status: TaskStatus;
  sequenceOrder: number;
  dependencies?: string[];
  expectedOutput?: string;
  outputSummary?: string;
  errorMessage?: string | null;
  retryCount?: number;
  currentTool?: string | null;
  currentApprovalId?: string | null;
  createdAt: string;
  completedAt?: string;
}

export interface Mission {
  id: string;
  title: string;
  objective: string;
  summary?: string;
  status: MissionStatus;
  tasks: Task[];
  failureReason?: string | null;
  cancelledAt?: string | null;
  workspaceRoot?: string | null;
  planHash?: string | null;
  approvedAt?: string | null;
  approvedBy?: string | null;
  executionScope?: ExecutionScope | null;
  approvalAuditId?: string | null;
  executionLeaseOwner?: string | null;
  executionLeaseToken?: number;
  executionLeaseExpiresAt?: string | null;
  executionHeartbeatAt?: string | null;
  createdAt: string;
  completedAt?: string;
}

export interface PlannedTask {
  id: string;
  title: string;
  description: string;
  agentRole: AgentRole;
  dependencies: string[];
  expectedOutput: string;
}

export interface MissionPlan {
  title: string;
  objective: string;
  summary: string;
  tasks: PlannedTask[];
}

export interface DagMetadata {
  nodeCount: number;
  edgeCount: number;
  topologicalLevels: string[][];
  edges: Array<{ from: string; to: string }>;
}

export interface CanonicalTaskPayload {
  id: string;
  sequenceOrder: number;
  agentRole: AgentRole;
  title: string;
  description: string;
  dependencies: string[];
  expectedOutput: string;
}

export interface CanonicalPlanPayload {
  version: 1;
  title: string;
  objective: string;
  summary: string;
  tasks: CanonicalTaskPayload[];
}

export interface UncertainOutcomePayload {
  code: "UNCERTAIN_OUTCOME";
  reason: string;
  interruptedAt: string;
  sideEffectType: string;
  requiresManualReconciliation: boolean;
  toolName?: string;
  targetPathOrCommand?: string;
}

export interface MissionApprovalRequest {
  workspaceRoot: string;
  executionScope?: ExecutionScope;
}

export interface TaskRetryRequest {
  confirmed: boolean;
  acknowledgedTaskId?: string;
  acknowledgedUncertainSideEffects?: boolean;
}

export interface ExecutionLease {
  workerId: string;
  fencingToken: number;
  expiresAt: string;
  transitionedFrom?: MissionStatus;
}

