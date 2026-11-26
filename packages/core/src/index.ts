import Fastify from "fastify";
import cors from "@fastify/cors";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { healthRoutes } from "./routes/health.js";
import { missionRoutes } from "./routes/missions.js";
import { securityRoutes, verifyAuthAndOrigin } from "./routes/security.js";
import { conversationRoutes } from "./routes/conversations.js";
import { memoryRoutes } from "./routes/memories.js";
import { initDatabase, type DatabaseContext } from "./db/client.js";
import { MissionManager } from "./mission/manager.js";
import { WorkspaceRegistry } from "./security/jail.js";
import { ExecutionEngine } from "./execution/engine.js";
import { ConversationManager } from "./conversation/manager.js";
import { MemoryStore } from "./memory/store.js";
import { IntentAnalyzer } from "./conversation/intent.js";
import { createLlmProvider, type LlmProvider } from "./llm/index.js";
import { MissionPlanner } from "./planning/index.js";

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
  missionPlanner: MissionPlanner;
  workspaceRegistry: WorkspaceRegistry;
  executionEngine: ExecutionEngine;
  conversationManager: ConversationManager;
  memoryStore: MemoryStore;
  intentAnalyzer: IntentAnalyzer;
  llmProvider: LlmProvider;
  authToken: string;
}

export async function buildServer(options?: {
  dbPath?: string;
  workspaceRoots?: string[];
  authToken?: string;
  llmProvider?: LlmProvider;
}): Promise<ServerInstance> {
  const dbCtx = initDatabase(options?.dbPath);
  const missionManager = new MissionManager(dbCtx);

  const workspaceRegistry = new WorkspaceRegistry(
    options?.workspaceRoots ?? [process.cwd()],
    dbCtx
  );
  const executionEngine = new ExecutionEngine(missionManager, workspaceRegistry);
  const memoryStore = new MemoryStore(dbCtx);
  const conversationManager = new ConversationManager(dbCtx);
  const llmProvider = options?.llmProvider ?? createLlmProvider();
  const intentAnalyzer = new IntentAnalyzer(llmProvider, memoryStore);
  const missionPlanner = new MissionPlanner(llmProvider);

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

  // SEC-02 & Phase 4.1: Universal Authentication on all non-health, non-bootstrap routes
  server.addHook("preHandler", async (request, reply) => {
    // Exempt CORS preflight requests
    if (request.method === "OPTIONS") {
      return;
    }

    const pathUrl = request.url.split("?")[0];
    // Exempt health check and token bootstrap endpoints
    if (pathUrl === "/api/health" || pathUrl === "/api/auth/token") {
      return;
    }

    // Enforce authentication & Origin validation across every route
    const isValid = verifyAuthAndOrigin(request, reply, authToken);
    if (!isValid) {
      return reply;
    }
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
  await server.register(missionRoutes, {
    missionManager,
    missionPlanner,
    workspaceRegistry,
    executionEngine,
    authToken,
  });
  await server.register(securityRoutes, { executionEngine, authToken });
  await server.register(conversationRoutes, {
    conversationManager,
    intentAnalyzer,
    missionPlanner,
    missionManager,
  });
  await server.register(memoryRoutes, { memoryStore });

  // Reconcile any interrupted executions from prior crash/shutdown
  await executionEngine.scanAndReconcileInterruptedExecutions();

  return {
    server,
    dbCtx,
    missionManager,
    missionPlanner,
    workspaceRegistry,
    executionEngine,
    conversationManager,
    memoryStore,
    intentAnalyzer,
    llmProvider,
    authToken,
  };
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

export * from "./conversation/index.js";
export * from "./memory/index.js";
export * from "./llm/index.js";
export * from "./planning/index.js";
export * from "./execution/plan-hash.js";
export * from "./execution/scheduler.js";
export * from "./execution/engine.js";
export * from "./security/identity.js";

