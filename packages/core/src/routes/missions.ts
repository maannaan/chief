import type { FastifyPluginAsync, FastifyRequest, FastifyReply } from "fastify";
import type {
  AgentRole,
  Mission,
  MissionStatus,
  TaskStatus,
  ExecutionScope,
  TaskRetryRequest,
  MissionReopenRequest,
  ToolName,
} from "@chief/types";
import {
  MissionManager,
  InvalidStateTransitionError,
  EntityNotFoundError,
} from "../mission/manager.js";
import { MissionPlanner } from "../planning/planner.js";
import { validateAndOrderDag, PlanValidationError } from "../planning/dag.js";
import { computePlanHash } from "../execution/plan-hash.js";
import {
  SecurityBoundaryError,
  type WorkspaceRegistry,
  type VerificationTrustProof,
} from "../security/jail.js";
import {
  resolveOperatorIdentity,
  loadOrCreateHmacSecret,
  ConfigurationError,
  InvalidSubjectError,
  InvalidTokenError,
  SubjectNotAuthorizedError,
  type IdpTokenVerifier,
  type ResolvedOperatorIdentity,
} from "../security/identity.js";
import type { ExecutionEngine, ConflictError } from "../execution/engine.js";

interface MissionRoutesOptions {
  missionManager: MissionManager;
  missionPlanner?: MissionPlanner;
  workspaceRegistry?: WorkspaceRegistry;
  executionEngine?: ExecutionEngine;
  authToken?: string;
  hmacSecret?: string;
  idpVerifier?: IdpTokenVerifier;
}

const ALLOWED_MISSION_STATUSES: MissionStatus[] = [
  "DRAFT",
  "PLANNING",
  "EXECUTING",
  "WAITING_APPROVAL",
  "COMPLETED",
  "FAILED",
];

const ALLOWED_TASK_STATUSES: TaskStatus[] = [
  "PENDING",
  "IN_PROGRESS",
  "WAITING_APPROVAL",
  "VERIFYING",
  "DONE",
  "FAILED",
];

const ALLOWED_AGENT_ROLES: AgentRole[] = ["researcher", "engineer", "reviewer"];

/**
 * Resolves operator identity from preHandler context or enforces standalone route auth parity.
 */
async function resolveRouteOperatorIdentity(
  request: FastifyRequest,
  reply: FastifyReply,
  options: MissionRoutesOptions
): Promise<ResolvedOperatorIdentity | null> {
  const prebound = (request as any).operatorIdentity as ResolvedOperatorIdentity | undefined;
  if (prebound) {
    return prebound;
  }

  const authHeader = request.headers["x-chief-auth"] ?? request.headers.authorization;
  if (!authHeader) {
    await reply.status(401).send({
      error: "Unauthorized",
      message: "Authentication required. Missing 'X-Chief-Auth' or 'Authorization' header.",
    });
    return null;
  }

  const rawToken =
    typeof authHeader === "string" && authHeader.startsWith("Bearer ")
      ? authHeader.slice(7).trim()
      : String(authHeader).trim();

  if (!rawToken) {
    await reply.status(401).send({
      error: "Unauthorized",
      message: "Authentication required. Empty token.",
    });
    return null;
  }

  const isIdpMode = process.env.CHIEF_AUTH_MODE === "idp";
  if (!isIdpMode) {
    if (!options.authToken || rawToken !== options.authToken) {
      await reply.status(401).send({
        error: "Unauthorized",
        message: "Invalid authentication credentials.",
      });
      return null;
    }
  }

  try {
    const hmacSecret = options.hmacSecret ?? loadOrCreateHmacSecret();
    return resolveOperatorIdentity(request, rawToken, hmacSecret);
  } catch (err: any) {
    if (err instanceof InvalidSubjectError || err instanceof InvalidTokenError || err?.message?.includes("HTTP 401")) {
      await reply.status(401).send({ error: "Unauthorized", message: err.message });
      return null;
    }
    if (err instanceof SubjectNotAuthorizedError || err?.message?.includes("HTTP 403")) {
      await reply.status(403).send({ error: "Forbidden", message: err.message });
      return null;
    }
    if (err instanceof ConfigurationError) {
      await reply.status(500).send({ error: "ConfigurationError", message: err.message });
      return null;
    }
    await reply.status(400).send({ error: "BadRequest", message: err.message });
    return null;
  }
}

function tryComputePlanHash(mission: Mission): string | null {
  try {
    return computePlanHash(mission);
  } catch (err) {
    if (err instanceof PlanValidationError) {
      return null;
    }
    throw err;
  }
}

export const missionRoutes: FastifyPluginAsync<MissionRoutesOptions> = async (
  fastify,
  options
) => {
  const { missionManager, missionPlanner } = options;
  const activeSseStreams = new Set<() => void>();

  const closeAllSseStreams = async () => {
    for (const closeStream of [...activeSseStreams]) {
      closeStream();
    }
    activeSseStreams.clear();
  };

  fastify.addHook("preClose", closeAllSseStreams);
  fastify.addHook("onClose", closeAllSseStreams);

  // POST /api/missions/plan - Generate a plan for an objective and persist in PLANNING status
  fastify.post<{
    Body: { objective?: string; title?: string };
  }>("/api/missions/plan", async (request, reply) => {
    if (!missionPlanner) {
      return reply.status(503).send({
        error: "ServiceUnavailable",
        message: "Mission planner is not configured.",
      });
    }

    const { objective, title } = request.body ?? {};

    if (!objective || typeof objective !== "string" || !objective.trim()) {
      return reply.status(400).send({
        error: "BadRequest",
        message: "Field 'objective' is required and must not be empty.",
      });
    }

    if (objective.trim().length > 5000) {
      return reply.status(400).send({
        error: "BadRequest",
        message: "Field 'objective' cannot exceed 5000 characters.",
      });
    }

    if (title !== undefined) {
      if (typeof title !== "string" || !title.trim()) {
        return reply.status(400).send({
          error: "BadRequest",
          message: "Field 'title' must be a non-empty string when provided.",
        });
      }
      if (title.trim().length > 255) {
        return reply.status(400).send({
          error: "BadRequest",
          message: "Field 'title' cannot exceed 255 characters.",
        });
      }
    }

    try {
      const planResult = await missionPlanner.planObjective({
        objective: objective.trim(),
        title: title?.trim(),
      });

      const mission = await missionManager.createMissionWithPlan(planResult);
      const planHash = tryComputePlanHash(mission);

      return reply.status(201).send({
        mission,
        plan: planResult,
        dag: planResult.dag,
        planHash,
      });
    } catch (err) {
      if (err instanceof PlanValidationError) {
        return reply.status(400).send({
          error: "PlanValidationError",
          message: err.message,
        });
      }
      const message = err instanceof Error ? err.message : "Planning failed";
      return reply.status(500).send({
        error: "PlanningError",
        message,
      });
    }
  });

  // GET /api/missions/:id/dag - Retrieve DAG representation and topological ordering for a mission
  fastify.get<{
    Params: { id: string };
  }>("/api/missions/:id/dag", async (request, reply) => {
    const mission = await missionManager.getMission(request.params.id);
    if (!mission) {
      return reply.status(404).send({
        error: "NotFound",
        message: `Mission with id '${request.params.id}' was not found.`,
      });
    }

    if (mission.tasks.length === 0) {
      return reply.status(200).send({
        missionId: mission.id,
        status: mission.status,
        planHash: null,
        nodeCount: 0,
        edgeCount: 0,
        topologicalLevels: [],
        edges: [],
        tasks: [],
      });
    }

    const plannedTasks = mission.tasks.map((t) => ({
      id: t.id,
      title: t.title,
      description: t.description,
      agentRole: t.agentRole,
      dependencies: t.dependencies ?? [],
      expectedOutput: t.expectedOutput ?? "",
    }));

    try {
      const dagValidation = validateAndOrderDag(plannedTasks);
      const planHash = tryComputePlanHash(mission);
      return reply.status(200).send({
        missionId: mission.id,
        status: mission.status,
        planHash,
        ...dagValidation.dag,
        tasks: dagValidation.orderedTasks,
      });
    } catch (err) {
      return reply.status(500).send({
        error: "DagComputationError",
        message: err instanceof Error ? err.message : "Failed to compute DAG",
      });
    }
  });

  // POST /api/missions - Create a new mission
  fastify.post<{
    Body: { title?: string; objective?: string };
  }>("/api/missions", async (request, reply) => {
    const { title, objective } = request.body ?? {};

    if (!title || typeof title !== "string" || !title.trim()) {
      return reply.status(400).send({
        error: "BadRequest",
        message: "A non-empty 'title' string is required.",
      });
    }

    if (title.trim().length > 255) {
      return reply.status(400).send({
        error: "BadRequest",
        message: "Field 'title' cannot exceed 255 characters.",
      });
    }

    if (!objective || typeof objective !== "string" || !objective.trim()) {
      return reply.status(400).send({
        error: "BadRequest",
        message: "A non-empty 'objective' string is required.",
      });
    }

    if (objective.trim().length > 5000) {
      return reply.status(400).send({
        error: "BadRequest",
        message: "Field 'objective' cannot exceed 5000 characters.",
      });
    }

    const mission = await missionManager.createMission({
      title: title.trim(),
      objective: objective.trim(),
    });

    return reply.status(201).send(mission);
  });

  // GET /api/missions - List all missions
  fastify.get("/api/missions", async () => {
    return missionManager.listMissions();
  });

  // GET /api/missions/:id - Get mission by ID
  fastify.get<{
    Params: { id: string };
  }>("/api/missions/:id", async (request, reply) => {
    const mission = await missionManager.getMission(request.params.id);
    if (!mission) {
      return reply.status(404).send({
        error: "NotFound",
        message: `Mission with id '${request.params.id}' was not found.`,
      });
    }
    return mission;
  });

  // POST /api/missions/:id/tasks - Append tasks to a mission
  fastify.post<{
    Params: { id: string };
    Body: {
      tasks?: Array<{
        title: string;
        description: string;
        agentRole: AgentRole;
      }>;
    };
  }>("/api/missions/:id/tasks", async (request, reply) => {
    const { tasks: tasksInput } = request.body ?? {};

    if (!Array.isArray(tasksInput) || tasksInput.length === 0) {
      return reply.status(400).send({
        error: "BadRequest",
        message: "Expected a non-empty array of 'tasks'.",
      });
    }

    if (tasksInput.length > 50) {
      return reply.status(400).send({
        error: "BadRequest",
        message: "Cannot add more than 50 tasks in a single request.",
      });
    }

    // Comprehensive validation of each task object in the batch
    for (let i = 0; i < tasksInput.length; i++) {
      const t = tasksInput[i];
      if (!t || typeof t !== "object") {
        return reply.status(400).send({
          error: "BadRequest",
          message: `Task #${i + 1} must be a valid JSON object.`,
        });
      }
      if (!t.title || typeof t.title !== "string" || !t.title.trim()) {
        return reply.status(400).send({
          error: "BadRequest",
          message: `Task #${i + 1} is missing a non-empty 'title'.`,
        });
      }
      if (t.title.trim().length > 255) {
        return reply.status(400).send({
          error: "BadRequest",
          message: `Task #${i + 1} 'title' cannot exceed 255 characters.`,
        });
      }
      if (!t.description || typeof t.description !== "string" || !t.description.trim()) {
        return reply.status(400).send({
          error: "BadRequest",
          message: `Task #${i + 1} is missing a non-empty 'description'.`,
        });
      }
      if (t.description.trim().length > 5000) {
        return reply.status(400).send({
          error: "BadRequest",
          message: `Task #${i + 1} 'description' cannot exceed 5000 characters.`,
        });
      }
      if (!ALLOWED_AGENT_ROLES.includes(t.agentRole)) {
        return reply.status(400).send({
          error: "BadRequest",
          message: `Task #${i + 1} has invalid agentRole '${t.agentRole}'. Allowed: ${ALLOWED_AGENT_ROLES.join(", ")}.`,
        });
      }
    }

    try {
      const createdTasks = await missionManager.addTasks(
        request.params.id,
        tasksInput
      );
      return reply.status(201).send(createdTasks);
    } catch (err) {
      if (err instanceof EntityNotFoundError) {
        return reply.status(404).send({ error: "NotFound", message: err.message });
      }
      if (err && typeof err === "object" && ((err as any).name === "ConflictError" || (err as any).name === "LeaseIntegrityError")) {
        return reply.status(409).send({ error: (err as any).name === "LeaseIntegrityError" ? "LeaseIntegrityError" : "Conflict", message: (err as any).message });
      }
      if (err instanceof InvalidStateTransitionError) {
        return reply.status(400).send({ error: "InvalidStateTransition", message: err.message });
      }
      if (err instanceof Error) {
        return reply.status(400).send({ error: "BadRequest", message: err.message });
      }
      throw err;
    }
  });

  // POST /api/missions/:id/status - Transition mission state
  fastify.post<{
    Params: { id: string };
    Body: { status: MissionStatus };
  }>("/api/missions/:id/status", async (request, reply) => {
    const { status } = request.body ?? {};

    if (!status || !ALLOWED_MISSION_STATUSES.includes(status)) {
      return reply.status(400).send({
        error: "BadRequest",
        message: `Valid target 'status' is required. Allowed: ${ALLOWED_MISSION_STATUSES.join(", ")}.`,
      });
    }

    try {
      const updated = await missionManager.transitionMissionStatus(
        request.params.id,
        status
      );
      return reply.status(200).send(updated);
    } catch (err) {
      if (err instanceof EntityNotFoundError) {
        return reply.status(404).send({ error: "NotFound", message: err.message });
      }
      if (err instanceof InvalidStateTransitionError) {
        return reply.status(400).send({
          error: "InvalidStateTransition",
          message: err.message,
        });
      }
      throw err;
    }
  });

  // POST /api/tasks/:id/status - Transition task state
  fastify.post<{
    Params: { id: string };
    Body: { status: TaskStatus; outputSummary?: string };
  }>("/api/tasks/:id/status", async (request, reply) => {
    const { status, outputSummary } = request.body ?? {};

    if (!status || !ALLOWED_TASK_STATUSES.includes(status)) {
      return reply.status(400).send({
        error: "BadRequest",
        message: `Valid target 'status' is required. Allowed: ${ALLOWED_TASK_STATUSES.join(", ")}.`,
      });
    }

    if (outputSummary !== undefined) {
      if (typeof outputSummary !== "string") {
        return reply.status(400).send({
          error: "BadRequest",
          message: "'outputSummary' must be a string.",
        });
      }
      if (outputSummary.length > 10000) {
        return reply.status(400).send({
          error: "BadRequest",
          message: "'outputSummary' cannot exceed 10000 characters.",
        });
      }
    }

    try {
      const updated = await missionManager.transitionTaskStatus(
        request.params.id,
        status,
        outputSummary
      );
      return reply.status(200).send(updated);
    } catch (err) {
      if (err instanceof EntityNotFoundError) {
        return reply.status(404).send({ error: "NotFound", message: err.message });
      }
      if (err instanceof InvalidStateTransitionError) {
        return reply.status(400).send({
          error: "InvalidStateTransition",
          message: err.message,
        });
      }
      throw err;
    }
  });

  // GET /api/events - Server-Sent Events stream with heartbeat and disconnect guards
  fastify.get("/api/events", async (request, reply) => {
    reply.raw.setHeader("Content-Type", "text/event-stream");
    reply.raw.setHeader("Cache-Control", "no-cache");
    reply.raw.setHeader("Connection", "keep-alive");
    reply.raw.flushHeaders();

    let cleanedUp = false;
    let heartbeatTimer: NodeJS.Timeout | undefined;
    let unsubscribe: () => void = () => {};

    const cleanup = () => {
      if (cleanedUp) return;
      cleanedUp = true;
      if (heartbeatTimer) {
        clearInterval(heartbeatTimer);
        heartbeatTimer = undefined;
      }
      unsubscribe();
      activeSseStreams.delete(closeAndCleanup);
    };

    const closeAndCleanup = () => {
      cleanup();
      if (!reply.raw.destroyed && !reply.raw.writableEnded) {
        try {
          reply.raw.end();
        } catch {
          // Ignore stream end errors during shutdown
        }
      }
    };

    const safeWrite = (data: string): boolean => {
      if (cleanedUp || reply.raw.destroyed || reply.raw.writableEnded) {
        cleanup();
        return false;
      }
      try {
        const ok = reply.raw.write(data);
        if (!ok) {
          cleanup();
        }
        return ok;
      } catch {
        cleanup();
        return false;
      }
    };

    activeSseStreams.add(closeAndCleanup);
    request.raw.on("close", cleanup);
    reply.raw.on("close", cleanup);
    reply.raw.on("error", cleanup);

    // 20-second keepalive heartbeat to prevent proxy and browser timeouts
    heartbeatTimer = setInterval(() => {
      safeWrite(`: heartbeat ${new Date().toISOString()}\n\n`);
    }, 20000);
    if (typeof heartbeatTimer.unref === "function") {
      heartbeatTimer.unref();
    }

    unsubscribe = missionManager.subscribe((event) => {
      safeWrite(`data: ${JSON.stringify(event)}\n\n`);
    });

    // Initial connection acknowledgment (if this fails, cleanup runs immediately)
    safeWrite(`: connected ${new Date().toISOString()}\n\n`);
  });

  // POST /api/missions/:id/approve - Explicit human approval of mission plan
  fastify.post<{
    Params: { id: string };
    Body: {
      workspaceRoot?: string;
      executionScope?: ExecutionScope;
      trustProof?: VerificationTrustProof;
      expectedPlanHash?: string;
    };
  }>("/api/missions/:id/approve", async (request, reply) => {
    const { id: missionId } = request.params;
    const { workspaceRoot, executionScope, trustProof, expectedPlanHash } = request.body ?? {};

    // 1. Resolve Operator Identity (enforces static-token auth parity when registered standalone)
    const operatorIdentity = await resolveRouteOperatorIdentity(request, reply, options);
    if (!operatorIdentity) {
      return;
    }

    // 3. Validate required request fields
    if (!workspaceRoot || typeof workspaceRoot !== "string" || !workspaceRoot.trim()) {
      return reply.status(400).send({
        error: "BadRequest",
        message: "Field 'workspaceRoot' is required and must not be empty.",
      });
    }

    if (!executionScope || typeof executionScope !== "string") {
      return reply.status(400).send({
        error: "BadRequest",
        message: "Field 'executionScope' is required.",
      });
    }

    // Resolve workspaceRegistry from options
    const registry = options.workspaceRegistry;
    if (!registry) {
      return reply.status(500).send({
        error: "InternalError",
        message: "Workspace registry is not configured on mission routes.",
      });
    }

    try {
      const approvedMission = await missionManager.approveMissionPlan({
        missionId,
        workspaceRoot,
        executionScope,
        approvedBy: operatorIdentity.approvedBy,
        credentialSessionRef: operatorIdentity.credentialSessionRef,
        workspaceRegistry: registry,
        trustProof,
        expectedPlanHash,
      });

      return reply.status(200).send(approvedMission);
    } catch (err) {
      if (err instanceof EntityNotFoundError) {
        return reply.status(404).send({ error: "NotFound", message: err.message });
      }
      if (err && typeof err === "object" && ((err as any).name === "ConflictError" || (err as any).name === "LeaseIntegrityError")) {
        return reply.status(409).send({ error: (err as any).name === "LeaseIntegrityError" ? "LeaseIntegrityError" : "Conflict", message: (err as any).message });
      }
      if (err instanceof InvalidStateTransitionError) {
        return reply.status(400).send({ error: "InvalidStateTransition", message: err.message });
      }
      if (err instanceof SecurityBoundaryError) {
        return reply.status(400).send({ error: "SecurityError", message: err.message });
      }
      if (err instanceof PlanValidationError) {
        return reply.status(400).send({ error: "PlanValidationError", message: err.message });
      }
      const message = err instanceof Error ? err.message : "Approval failed";
      return reply.status(400).send({ error: "ApprovalError", message });
    }
  });

  // POST /api/missions/:id/execute - Execute a human-approved mission plan
  fastify.post<{
    Params: { id: string };
    Body: {
      workspaceRoot?: string;
      taskActions?: Record<string, { tool: ToolName; params: Record<string, unknown> }>;
    };
  }>("/api/missions/:id/execute", async (request, reply) => {
    const operatorIdentity = await resolveRouteOperatorIdentity(request, reply, options);
    if (!operatorIdentity) {
      return;
    }

    const executionEngine = options.executionEngine;
    if (!executionEngine) {
      return reply.status(503).send({
        error: "ServiceUnavailable",
        message: "Execution engine is not configured on mission routes.",
      });
    }

    try {
      const executed = await executionEngine.executeMission({
        missionId: request.params.id,
        workspaceRoot: request.body?.workspaceRoot,
        operatorSubject: operatorIdentity.approvedBy,
        credentialSessionRef: operatorIdentity.credentialSessionRef,
        taskActions: request.body?.taskActions,
      });
      return reply.status(200).send(executed);
    } catch (err) {
      if (err instanceof EntityNotFoundError) {
        return reply.status(404).send({ error: "NotFound", message: err.message });
      }
      if (err && typeof err === "object" && ((err as any).name === "ConflictError" || (err as any).name === "LeaseIntegrityError")) {
        return reply.status(409).send({ error: (err as any).name === "LeaseIntegrityError" ? "LeaseIntegrityError" : "Conflict", message: (err as any).message });
      }
      if (err instanceof InvalidStateTransitionError) {
        return reply.status(400).send({ error: "InvalidStateTransition", message: err.message });
      }
      if (err instanceof SecurityBoundaryError) {
        if (err.message.includes("Audit evidence")) {
          return reply.status(403).send({ error: "AuditEvidenceMissing", message: err.message });
        }
        return reply.status(400).send({ error: "SecurityError", message: err.message });
      }
      if (err instanceof PlanValidationError) {
        return reply.status(400).send({ error: "PlanValidationError", message: err.message });
      }
      const message = err instanceof Error ? err.message : "Execution failed";
      return reply.status(400).send({ error: "ExecutionError", message });
    }
  });

  // POST /api/missions/:id/cancel - Cancel in-flight mission execution
  fastify.post<{
    Params: { id: string };
  }>("/api/missions/:id/cancel", async (request, reply) => {
    const operatorIdentity = await resolveRouteOperatorIdentity(request, reply, options);
    if (!operatorIdentity) {
      return;
    }

    const executionEngine = options.executionEngine;
    if (!executionEngine) {
      return reply.status(503).send({
        error: "ServiceUnavailable",
        message: "Execution engine is not configured on mission routes.",
      });
    }

    try {
      const cancelled = await executionEngine.cancelMission(
        request.params.id,
        operatorIdentity.approvedBy
      );
      return reply.status(200).send(cancelled);
    } catch (err) {
      if (err instanceof EntityNotFoundError) {
        return reply.status(404).send({ error: "NotFound", message: err.message });
      }
      if (err && typeof err === "object" && ((err as any).name === "ConflictError" || (err as any).name === "LeaseIntegrityError")) {
        return reply.status(409).send({ error: (err as any).name === "LeaseIntegrityError" ? "LeaseIntegrityError" : "Conflict", message: (err as any).message });
      }
      if (err instanceof InvalidStateTransitionError) {
        return reply.status(400).send({ error: "InvalidStateTransition", message: err.message });
      }
      const message = err instanceof Error ? err.message : "Cancellation failed";
      return reply.status(400).send({ error: "CancellationError", message });
    }
  });

  // POST /api/missions/:id/reopen - Explicitly reopen a cancelled mission into PLANNING
  fastify.post<{
    Params: { id: string };
    Body: MissionReopenRequest;
  }>("/api/missions/:id/reopen", async (request, reply) => {
    const operatorIdentity = await resolveRouteOperatorIdentity(request, reply, options);
    if (!operatorIdentity) {
      return;
    }

    try {
      const reopened = options.executionEngine
        ? await options.executionEngine.reopenMission(
            request.params.id,
            request.body ?? { confirmed: false },
            operatorIdentity.approvedBy
          )
        : await missionManager.reopenMission(
            request.params.id,
            request.body ?? { confirmed: false },
            operatorIdentity.approvedBy
          );
      return reply.status(200).send(reopened);
    } catch (err) {
      if (err instanceof EntityNotFoundError) {
        return reply.status(404).send({ error: "NotFound", message: err.message });
      }
      if (err && typeof err === "object" && ((err as any).name === "ConflictError" || (err as any).name === "LeaseIntegrityError")) {
        return reply.status(409).send({ error: (err as any).name === "LeaseIntegrityError" ? "LeaseIntegrityError" : "Conflict", message: (err as any).message });
      }
      if (err instanceof InvalidStateTransitionError) {
        return reply.status(400).send({ error: "InvalidStateTransition", message: err.message });
      }
      if (err instanceof SecurityBoundaryError) {
        return reply.status(400).send({ error: "SecurityError", message: err.message });
      }
      const message = err instanceof Error ? err.message : "Reopen failed";
      return reply.status(400).send({ error: "ReopenError", message });
    }
  });

  // POST /api/tasks/:id/retry - Retry a failed task with uncertain outcome acknowledgment
  fastify.post<{
    Params: { id: string };
    Body: TaskRetryRequest;
  }>("/api/tasks/:id/retry", async (request, reply) => {
    const operatorIdentity = await resolveRouteOperatorIdentity(request, reply, options);
    if (!operatorIdentity) {
      return;
    }

    const executionEngine = options.executionEngine;
    if (!executionEngine) {
      return reply.status(503).send({
        error: "ServiceUnavailable",
        message: "Execution engine is not configured on mission routes.",
      });
    }

    try {
      const retried = await executionEngine.retryTask(
        request.params.id,
        request.body ?? { confirmed: false },
        operatorIdentity.approvedBy
      );
      return reply.status(200).send(retried);
    } catch (err) {
      if (err instanceof EntityNotFoundError) {
        return reply.status(404).send({ error: "NotFound", message: err.message });
      }
      if (err && typeof err === "object" && ((err as any).name === "ConflictError" || (err as any).name === "LeaseIntegrityError")) {
        return reply.status(409).send({ error: (err as any).name === "LeaseIntegrityError" ? "LeaseIntegrityError" : "Conflict", message: (err as any).message });
      }
      if (err instanceof InvalidStateTransitionError) {
        return reply.status(400).send({ error: "InvalidStateTransition", message: err.message });
      }
      if (err instanceof SecurityBoundaryError) {
        return reply.status(400).send({ error: "SecurityError", message: err.message });
      }
      const message = err instanceof Error ? err.message : "Retry failed";
      return reply.status(400).send({ error: "RetryError", message });
    }
  });

  // GET /api/missions/:id/artifacts - List structured artifacts for a mission
  fastify.get<{
    Params: { id: string };
    Querystring: { includeSuperseded?: string };
  }>("/api/missions/:id/artifacts", async (request, reply) => {
    const executionEngine = options.executionEngine;
    if (!executionEngine) {
      return reply.status(503).send({
        error: "ServiceUnavailable",
        message: "Execution engine is not configured on mission routes.",
      });
    }

    const mission = await missionManager.getMission(request.params.id);
    if (!mission) {
      return reply.status(404).send({
        error: "NotFound",
        message: `Mission '${request.params.id}' was not found.`,
      });
    }

    const includeSuperseded = request.query.includeSuperseded === "true";
    const artifacts = executionEngine
      .getArtifactStore()
      .listMissionArtifacts(request.params.id, { includeSuperseded });
    return reply.status(200).send({
      missionId: request.params.id,
      artifacts,
    });
  });
};
