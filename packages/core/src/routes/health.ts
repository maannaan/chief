import type { FastifyPluginAsync } from "fastify";
import type { HealthStatusResponse } from "@chief/types";

const serverStartTime = Date.now();

export const healthRoutes: FastifyPluginAsync = async (fastify) => {
  fastify.get<{ Reply: HealthStatusResponse }>("/api/health", async () => {
    return {
      status: "ok",
      version: "0.1.0",
      uptimeSeconds: Math.floor((Date.now() - serverStartTime) / 1000),
      timestamp: new Date().toISOString(),
    };
  });
};
