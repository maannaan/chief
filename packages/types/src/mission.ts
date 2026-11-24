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

export interface Task {
  id: string;
  missionId: string;
  title: string;
  description: string;
  agentRole: AgentRole;
  status: TaskStatus;
  sequenceOrder: number;
  outputSummary?: string;
  createdAt: string;
  completedAt?: string;
}

export interface Mission {
  id: string;
  title: string;
  objective: string;
  status: MissionStatus;
  tasks: Task[];
  createdAt: string;
  completedAt?: string;
}
