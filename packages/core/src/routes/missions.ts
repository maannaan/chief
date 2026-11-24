import type { FastifyPluginAsync } from "fastify";
import type { AgentRole, MissionStatus, TaskStatus } from "@chief/types";
import { MissionManager, InvalidStateTransitionError, EntityNotFoundError } from "../mission/manager.js";

interface MissionRoutesOptions {
  missionManager: MissionManager;
}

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

    if (!objective || typeof objective !== "string" || !objective.trim()) {
      return reply.status(400).send({
        error: "BadRequest",
        message: "A non-empty 'objective' string is required.",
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
      throw err;
    }
  });

  // POST /api/missions/:id/status - Transition mission state
  fastify.post<{
    Params: { id: string };
    Body: { status: MissionStatus };
  }>("/api/missions/:id/status", async (request, reply) => {
    const { status } = request.body ?? {};

    if (!status) {
      return reply.status(400).send({
        error: "BadRequest",
        message: "Target 'status' is required.",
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

    if (!status) {
      return reply.status(400).send({
        error: "BadRequest",
        message: "Target 'status' is required.",
      });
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

  // GET /api/events - Server-Sent Events stream
  fastify.get("/api/events", async (request, reply) => {
    reply.raw.setHeader("Content-Type", "text/event-stream");
    reply.raw.setHeader("Cache-Control", "no-cache");
    reply.raw.setHeader("Connection", "keep-alive");
    reply.raw.flushHeaders();

    // Initial keepalive ping
    reply.raw.write(`: connected\n\n`);

    const unsubscribe = missionManager.subscribe((event) => {
      reply.raw.write(`data: ${JSON.stringify(event)}\n\n`);
    });

    request.raw.on("close", () => {
      unsubscribe();
    });
  });
};
