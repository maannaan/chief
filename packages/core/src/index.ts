import Fastify from "fastify";
import cors from "@fastify/cors";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { AuthBootstrapResponse } from "@chief/types";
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
import {
  validateStartupConfiguration,
  checkIdentityAntiSpoofing,
  resolveOperatorIdentity,
  type IdpTokenVerifier,
  type VerifiedIdpClaims,
  ConfigurationError,
  InvalidSubjectError,
  InvalidTokenError,
  InvalidTokenClaimsError,
  SubjectNotAuthorizedError,
} from "./security/identity.js";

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
  hmacSecret: string;
  idpVerifier?: IdpTokenVerifier;
  authMode: "static" | "idp";
}

export interface BuildServerOptions {
  dbPath?: string;
  workspaceRoots?: string[];
  authToken?: string;
  llmProvider?: LlmProvider;
  idpVerifier?: IdpTokenVerifier;
  dataDir?: string;
}

export async function buildServer(options?: BuildServerOptions): Promise<ServerInstance> {
  // Phase 4.4 Stage 4: Fail-closed startup configuration validation
  const validatedConfig = await validateStartupConfiguration({
    idpVerifier: options?.idpVerifier,
    dataDir: options?.dataDir,
    authToken: options?.authToken,
  });

  const { authMode, hmacSecret, idpVerifier, staticAuthToken } = validatedConfig;
  const authToken = staticAuthToken;

  const dbCtx = initDatabase(options?.dbPath);
  const missionManager = new MissionManager(dbCtx);

  const workspaceRegistry = new WorkspaceRegistry(
    options?.workspaceRoots ?? [process.cwd()],
    dbCtx
  );
  const llmProvider = options?.llmProvider ?? createLlmProvider();
  const hasConfiguredExecutionLlm = Boolean(
    options?.llmProvider ||
      process.env.NODE_ENV === "production" ||
      process.env.CHIEF_LLM_PROVIDER ||
      process.env.CHIEF_LLM_MODEL
  );
  const executionEngine = new ExecutionEngine(
    missionManager,
    workspaceRegistry,
    hasConfiguredExecutionLlm ? llmProvider : undefined
  );
  const memoryStore = new MemoryStore(dbCtx);
  const conversationManager = new ConversationManager(dbCtx);
  const intentAnalyzer = new IntentAnalyzer(llmProvider, memoryStore);
  const missionPlanner = new MissionPlanner(llmProvider);

  // Write session token to local data directory with restrictive permissions
  try {
    const dataDir = options?.dataDir ?? path.resolve(process.cwd(), "data");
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

  // SEC-02 & Phase 4.4: Universal Authentication and Identity Propagation on all protected routes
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

    // 1. Identity Anti-Spoofing: reject caller-supplied identity headers or body fields
    try {
      checkIdentityAntiSpoofing(request);
    } catch (err: any) {
      return reply.status(400).send({
        error: "BadRequest",
        message: err.message,
      });
    }

    // 2. Origin validation (CSRF protection)
    const origin = request.headers.origin;
    if (origin && !ALLOWED_FRONTEND_ORIGINS.has(origin)) {
      return reply.status(403).send({
        error: "Forbidden",
        message: `CORS / CSRF protection: Origin '${origin}' is not authorized.`,
      });
    }

    // 3. Extract authentication token
    const authHeader = request.headers["x-chief-auth"] ?? request.headers.authorization;
    if (!authHeader) {
      return reply.status(401).send({
        error: "Unauthorized",
        message: "Authentication required. Missing 'X-Chief-Auth' or 'Authorization' header.",
      });
    }

    const rawToken =
      typeof authHeader === "string" && authHeader.startsWith("Bearer ")
        ? authHeader.slice(7).trim()
        : String(authHeader).trim();

    if (!rawToken) {
      return reply.status(401).send({
        error: "Unauthorized",
        message: "Authentication required. Empty token.",
      });
    }

    // 4. Authenticate & Bind Operator Identity based on mode
    if (authMode === "idp") {
      if (!idpVerifier) {
        return reply.status(500).send({
          error: "InternalError",
          message: "IdP verifier is not configured.",
        });
      }

      let verifiedClaims: VerifiedIdpClaims;
      try {
        verifiedClaims = await idpVerifier.verifyToken(rawToken);
      } catch (err: any) {
        if (err instanceof InvalidSubjectError || err instanceof InvalidTokenError || err instanceof InvalidTokenClaimsError) {
          return reply.status(401).send({ error: "Unauthorized", message: err.message });
        }
        return reply.status(401).send({
          error: "Unauthorized",
          message: `Token verification failed: ${err.message}`,
        });
      }

      try {
        const operatorIdentity = resolveOperatorIdentity(request, rawToken, hmacSecret, {
          verifiedClaims,
        });
        (request as any).sessionClaims = verifiedClaims;
        (request as any).operatorIdentity = operatorIdentity;
      } catch (err: any) {
        if (err instanceof InvalidSubjectError) {
          return reply.status(401).send({ error: "Unauthorized", message: err.message });
        }
        if (err instanceof SubjectNotAuthorizedError) {
          return reply.status(403).send({ error: "Forbidden", message: err.message });
        }
        return reply.status(403).send({ error: "Forbidden", message: err.message });
      }
    } else {
      // Static Mode
      if (rawToken !== authToken) {
        return reply.status(401).send({
          error: "Unauthorized",
          message: "Invalid authentication credentials.",
        });
      }

      try {
        const operatorIdentity = resolveOperatorIdentity(request, rawToken, hmacSecret);
        (request as any).operatorIdentity = operatorIdentity;
      } catch (err: any) {
        if (err instanceof ConfigurationError) {
          return reply.status(500).send({ error: "ConfigurationError", message: err.message });
        }
        return reply.status(403).send({ error: "Forbidden", message: err.message });
      }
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

    if (authMode === "idp") {
      const idpPayload: AuthBootstrapResponse = {
        authMode: "idp",
        tokenBootstrapAvailable: false,
        message: "Static token bootstrap is disabled in IdP mode. Supply an IdP Bearer token via Authorization.",
      };
      return reply.status(200).send(idpPayload);
    }

    const staticPayload: AuthBootstrapResponse = {
      authMode: "static",
      token: authToken,
    };
    return reply.status(200).send(staticPayload);
  });

  await server.register(healthRoutes, { dbCtx });
  await server.register(missionRoutes, {
    missionManager,
    missionPlanner,
    workspaceRegistry,
    executionEngine,
    authToken,
    hmacSecret,
    idpVerifier,
  });
  await server.register(securityRoutes, {
    executionEngine,
    authToken,
    hmacSecret,
    idpVerifier,
  });
  await server.register(conversationRoutes, {
    conversationManager,
    intentAnalyzer,
    missionPlanner,
    missionManager,
  });
  await server.register(memoryRoutes, { memoryStore });

  // Reconcile any interrupted executions from prior crash/shutdown
  await executionEngine.scanAndReconcileInterruptedExecutions();

  let dbClosed = false;
  const closeDbOnce = () => {
    if (dbClosed) return;
    dbClosed = true;
    try {
      dbCtx.close();
    } catch {
      // Ignore if database is already closed
    }
  };

  let shutdownResult: { abortedCount: number; timedOut: boolean } | null = null;
  server.addHook("preClose", async () => {
    shutdownResult = await executionEngine.shutdown(5000);
  });

  let shutdownCompleted = false;
  server.addHook("onClose", async () => {
    if (shutdownCompleted) return;
    shutdownCompleted = true;
    const res = shutdownResult ?? (await executionEngine.shutdown(5000));
    if (!res.timedOut) {
      closeDbOnce();
    } else {
      server.log.warn(
        { abortedCount: res.abortedCount },
        "Shutdown timeout expired while executions are still settling; deferring SQLite close until drain."
      );
      void executionEngine.whenDrained().finally(() => {
        closeDbOnce();
      });
    }
  });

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
    hmacSecret,
    idpVerifier,
    authMode,
  };
}

async function start() {
  const { server } = await buildServer();

  let shutdownPromise: Promise<void> | null = null;
  const handleSignal = (signal: string) => {
    if (shutdownPromise) return;
    server.log.info({ signal }, "Received shutdown signal; closing server gracefully...");
    shutdownPromise = (async () => {
      try {
        await server.close();
      } catch (err) {
        server.log.error(err, "Error during graceful shutdown");
        process.exitCode = 1;
      }
    })();
  };

  process.once("SIGINT", () => handleSignal("SIGINT"));
  process.once("SIGTERM", () => handleSignal("SIGTERM"));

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
export * from "./execution/artifacts.js";
export * from "./execution/scheduler.js";
export * from "./execution/specialist.js";
export * from "./execution/engine.js";
export * from "./security/identity.js";
