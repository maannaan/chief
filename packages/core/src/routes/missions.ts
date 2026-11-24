import type { FastifyPluginAsync } from "fastify";
import type { AgentRole, MissionStatus, TaskStatus } from "@chief/types";
import { MissionManager, InvalidStateTransitionError, EntityNotFoundError } from "../mission/manager.js";

interface MissionRoutesOptions {
  missionManager: MissionManager;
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

export const missionRoutes: FastifyPluginAsync<MissionRoutesOptions> = async (
  fastify,
  options
) => {
  const { missionManager } = options;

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

    const safeWrite = (data: string): boolean => {
      if (!reply.raw.destroyed && !reply.raw.writableEnded) {
        try {
          return reply.raw.write(data);
        } catch {
          return false;
        }
      }
      return false;
    };

    // Initial connection acknowledgment
    safeWrite(`: connected ${new Date().toISOString()}\n\n`);

    // 20-second keepalive heartbeat to prevent proxy and browser timeouts
    const heartbeatTimer = setInterval(() => {
      const ok = safeWrite(`: heartbeat ${new Date().toISOString()}\n\n`);
      if (!ok) {
        clearInterval(heartbeatTimer);
      }
    }, 20000);

    const unsubscribe = missionManager.subscribe((event) => {
      const ok = safeWrite(`data: ${JSON.stringify(event)}\n\n`);
      if (!ok) {
        clearInterval(heartbeatTimer);
      }
    });

    // Cleanup resources when client disconnects
    request.raw.on("close", () => {
      clearInterval(heartbeatTimer);
      unsubscribe();
    });
  });
};
