export type RiskLevel = "LOW" | "MEDIUM" | "HIGH";

export type ApprovalStatus = "PENDING" | "APPROVED" | "REJECTED";

export interface ApprovalRequest {
  id: string;
  taskId: string;
  actionType: "file_write" | "command_exec" | "network_request";
  description: string;
  payload: string;
  riskLevel: RiskLevel;
  status: ApprovalStatus;
  createdAt: string;
  respondedAt?: string;
}
