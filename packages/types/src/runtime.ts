import type { ChiefServerEvent } from "./events.js";

export interface AgentTaskExecutionRequest {
  taskId: string;
  missionId: string;
  instructions: string;
  targetFiles: string[];
}

export interface AgentExecutionPort {
  executeTask(
    request: AgentTaskExecutionRequest,
    onProgress: (event: ChiefServerEvent) => void,
    signal: AbortSignal
  ): Promise<{ success: boolean; resultSummary: string }>;
}
