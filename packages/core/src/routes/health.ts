import type { FastifyPluginAsync } from "fastify";
import type { HealthStatusResponse } from "@chief/types";
import type { DatabaseContext } from "../db/client.js";

const serverStartTime = Date.now();

export interface HealthRoutesOptions {
  dbCtx?: DatabaseContext;
}

export const healthRoutes: FastifyPluginAsync<HealthRoutesOptions> = async (
  fastify,
  options
) => {
  const { dbCtx } = options;

  fastify.get<{ Reply: HealthStatusResponse }>("/api/health", async (_request, reply) => {
    const base = {
      version: "0.1.0",
      uptimeSeconds: Math.floor((Date.now() - serverStartTime) / 1000),
      timestamp: new Date().toISOString(),
    };

    if (dbCtx) {
      try {
        dbCtx.sqlite.prepare("SELECT 1;").get();
      } catch {
        return reply.status(503).send({
          status: "down",
          ...base,
        });
      }
    }

    return {
      status: "ok",
      ...base,
    };
  });
};
