import Fastify from "fastify";
import cors from "@fastify/cors";
import { healthRoutes } from "./routes/health.js";
import { missionRoutes } from "./routes/missions.js";
import { initDatabase, type DatabaseContext } from "./db/client.js";
import { MissionManager } from "./mission/manager.js";

const PORT = Number(process.env.PORT ?? 3001);
const HOST = process.env.HOST ?? "0.0.0.0";

export interface ServerInstance {
  server: ReturnType<typeof Fastify>;
  dbCtx: DatabaseContext;
  missionManager: MissionManager;
}

export async function buildServer(options?: { dbPath?: string }): Promise<ServerInstance> {
  const dbCtx = initDatabase(options?.dbPath);
  const missionManager = new MissionManager(dbCtx);

  const server = Fastify({
    logger: true,
  });

  await server.register(cors, {
    origin: true,
    methods: ["GET", "POST", "PUT", "DELETE", "OPTIONS"],
  });

  await server.register(healthRoutes);
  await server.register(missionRoutes, { missionManager });

  return { server, dbCtx, missionManager };
}

async function start() {
  const { server } = await buildServer();
  try {
    const address = await server.listen({ port: PORT, host: HOST });
    console.log(`[CHIEF Core] Backend server running at ${address}`);
  } catch (err) {
    server.log.error(err);
    process.exit(1);
  }
}

// Auto-start when executed as entry point
const isDirectRun =
  process.argv[1]?.endsWith("src/index.ts") ||
  process.argv[1]?.endsWith("dist/index.js");

if (isDirectRun) {
  void start();
}
