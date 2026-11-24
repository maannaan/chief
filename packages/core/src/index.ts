import Fastify from "fastify";
import cors from "@fastify/cors";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { healthRoutes } from "./routes/health.js";
import { missionRoutes } from "./routes/missions.js";
import { securityRoutes } from "./routes/security.js";
import { initDatabase, type DatabaseContext } from "./db/client.js";
import { MissionManager } from "./mission/manager.js";
import { WorkspaceRegistry } from "./security/jail.js";
import { ExecutionEngine } from "./execution/engine.js";

// SEC-02: Default host must be strictly 127.0.0.1 (not 0.0.0.0)
const PORT = Number(process.env.PORT ?? 3001);
const HOST = process.env.HOST ?? "127.0.0.1";

export const ALLOWED_FRONTEND_ORIGINS = new Set([
  "http://localhost:5173",
  "http://127.0.0.1:5173",
]);

export interface ServerInstance {
  server: ReturnType<typeof Fastify>;
  dbCtx: DatabaseContext;
  missionManager: MissionManager;
  workspaceRegistry: WorkspaceRegistry;
  executionEngine: ExecutionEngine;
  authToken: string;
}

export async function buildServer(options?: {
  dbPath?: string;
  workspaceRoots?: string[];
  authToken?: string;
}): Promise<ServerInstance> {
  const dbCtx = initDatabase(options?.dbPath);
  const missionManager = new MissionManager(dbCtx);

  const workspaceRegistry = new WorkspaceRegistry(
    options?.workspaceRoots ?? [process.cwd()]
  );
  const executionEngine = new ExecutionEngine(missionManager, workspaceRegistry);

  // SEC-02: Cryptographic local API token bootstrap
  const authToken =
    options?.authToken ??
    process.env.CHIEF_AUTH_TOKEN ??
    crypto.randomBytes(32).toString("hex");

  // Write session token to local data directory with restrictive permissions
  try {
    const dataDir = path.resolve(process.cwd(), "data");
    if (!fs.existsSync(dataDir)) {
      fs.mkdirSync(dataDir, { recursive: true });
    }
    const tokenFile = path.join(dataDir, ".chief_auth_token");
    fs.writeFileSync(tokenFile, authToken, { mode: 0o600 });
  } catch {
    // Ignore in-memory or read-only test environments
  }

  const server = Fastify({
    logger: true,
  });

  // SEC-02: Host Header Validation (DNS Rebinding Protection)
  server.addHook("onRequest", async (request, reply) => {
    const hostHeader = request.headers.host;
    if (!hostHeader) {
      return reply.status(400).send({
        error: "BadRequest",
        message: "Missing Host header.",
      });
    }

    const hostName = hostHeader.split(":")[0];
    const allowedHosts = new Set(["localhost", "127.0.0.1"]);
    if (!allowedHosts.has(hostName)) {
      return reply.status(403).send({
        error: "Forbidden",
        message: `Forbidden Host header '${hostHeader}'. DNS rebinding protection active.`,
      });
    }
  });

  // SEC-02: Strict CORS policy (never wildcard or origin: true)
  await server.register(cors, {
    origin: (origin, cb) => {
      // Allow requests with no origin (local tools, server-to-server) or exact matches
      if (!origin || ALLOWED_FRONTEND_ORIGINS.has(origin)) {
        cb(null, true);
      } else {
        cb(null, false);
      }
    },
    methods: ["GET", "POST", "PUT", "DELETE", "OPTIONS"],
    allowedHeaders: [
      "Content-Type",
      "Authorization",
      "X-Chief-Auth",
      "X-Chief-Client",
    ],
  });

  // SEC-02: Auth Token Bootstrap Endpoint
  server.get("/api/auth/token", async (request, reply) => {
    const origin = request.headers.origin;
    const secFetchSite = request.headers["sec-fetch-site"];

    // Block cross-site browser requests
    if (secFetchSite === "cross-site") {
      return reply.status(403).send({
        error: "Forbidden",
        message: "Cross-site token acquisition is prohibited.",
      });
    }

    if (origin && !ALLOWED_FRONTEND_ORIGINS.has(origin)) {
      return reply.status(403).send({
        error: "Forbidden",
        message: `Origin '${origin}' is not authorized to acquire session token.`,
      });
    }

    return reply.status(200).send({ token: authToken });
  });

  await server.register(healthRoutes);
  await server.register(missionRoutes, { missionManager });
  await server.register(securityRoutes, { executionEngine, authToken });

  return { server, dbCtx, missionManager, workspaceRegistry, executionEngine, authToken };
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
