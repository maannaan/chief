export interface HealthStatusResponse {
  status: "ok" | "degraded" | "down";
  version: string;
  uptimeSeconds: number;
  timestamp: string;
}
