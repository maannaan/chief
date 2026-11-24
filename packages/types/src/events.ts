import type { MissionStatus, TaskStatus } from "./mission.js";

export type ChiefServerEvent =
  | {
      type: "mission_status";
      missionId: string;
      status: MissionStatus;
      timestamp: string;
    }
  | {
      type: "task_status";
      taskId: string;
      status: TaskStatus;
      timestamp: string;
    }
  | {
      type: "progress";
      taskId: string;
      summary: string;
      percentage?: number;
      timestamp: string;
    }
  | {
      type: "tool_activity";
      taskId: string;
      toolName: string;
      actionSummary: string;
      status: "started" | "finished" | "failed";
      timestamp: string;
    }
  | {
      type: "approval_required";
      approvalId: string;
      taskId: string;
      actionType: "file_write" | "command_exec" | "network_request";
      description: string;
      diffOrCommand: string;
      riskLevel: "LOW" | "MEDIUM" | "HIGH";
      timestamp: string;
    }
  | {
      type: "mission_completed";
      missionId: string;
      summary: string;
      artifacts: Array<{ id: string; name: string; path: string }>;
      timestamp: string;
    };
