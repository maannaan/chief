import type { FastifyPluginAsync } from "fastify";
import type { MemoryStore } from "../memory/store.js";
import { MemoryNotFoundError } from "../memory/store.js";
import type { MemoryCategory, MemorySourceType } from "@chief/types";

interface MemoryRoutesOptions {
  memoryStore: MemoryStore;
}

const VALID_CATEGORIES = new Set(["preference", "project_fact", "user_instruction", "convention"]);
const VALID_SOURCE_TYPES = new Set(["explicit_user", "conversation_context", "system"]);

export const memoryRoutes: FastifyPluginAsync<MemoryRoutesOptions> = async (
  fastify,
  options
) => {
  const { memoryStore } = options;

  // GET /api/memories - List memories with optional filters
  fastify.get<{
    Querystring: { category?: string; key?: string; sourceType?: string };
  }>("/api/memories", async (request, reply) => {
    const { category, key, sourceType } = request.query;

    const filter: {
      category?: MemoryCategory;
      key?: string;
      sourceType?: MemorySourceType;
    } = {};

    if (category) {
      if (!VALID_CATEGORIES.has(category)) {
        return reply.status(400).send({
          error: "BadRequest",
          message: `Invalid category '${category}'. Valid: ${Array.from(VALID_CATEGORIES).join(", ")}.`,
        });
      }
      filter.category = category as MemoryCategory;
    }

    if (key) {
      filter.key = key;
    }

    if (sourceType) {
      if (!VALID_SOURCE_TYPES.has(sourceType)) {
        return reply.status(400).send({
          error: "BadRequest",
          message: `Invalid sourceType '${sourceType}'. Valid: ${Array.from(VALID_SOURCE_TYPES).join(", ")}.`,
        });
      }
      filter.sourceType = sourceType as MemorySourceType;
    }

    const memories = await memoryStore.listMemories(filter);
    return reply.status(200).send(memories);
  });

  // POST /api/memories - Explicitly create a memory item
  fastify.post<{
    Body: {
      category?: string;
      key?: string;
      content?: string;
      sourceType?: string;
      sourceId?: string;
      provenance?: string;
    };
  }>("/api/memories", async (request, reply) => {
    const { category, key, content, sourceType = "explicit_user", sourceId, provenance } =
      request.body ?? {};

    if (!category || !VALID_CATEGORIES.has(category)) {
      return reply.status(400).send({
        error: "BadRequest",
        message: `Field 'category' is required and must be one of: ${Array.from(VALID_CATEGORIES).join(", ")}.`,
      });
    }

    if (!key || typeof key !== "string" || !key.trim()) {
      return reply.status(400).send({
        error: "BadRequest",
        message: "Field 'key' is required and must not be empty.",
      });
    }

    if (!content || typeof content !== "string" || !content.trim()) {
      return reply.status(400).send({
        error: "BadRequest",
        message: "Field 'content' is required and must not be empty.",
      });
    }

    if (sourceType && !VALID_SOURCE_TYPES.has(sourceType)) {
      return reply.status(400).send({
        error: "BadRequest",
        message: `Field 'sourceType' must be one of: ${Array.from(VALID_SOURCE_TYPES).join(", ")}.`,
      });
    }

    const memory = await memoryStore.createMemory({
      category: category as MemoryCategory,
      key: key.trim(),
      content: content.trim(),
      sourceType: sourceType as MemorySourceType,
      sourceId: sourceId?.trim(),
      provenance: provenance?.trim(),
    });

    return reply.status(201).send(memory);
  });

  // GET /api/memories/:id - Get specific memory item
  fastify.get<{
    Params: { id: string };
  }>("/api/memories/:id", async (request, reply) => {
    const { id } = request.params;
    const memory = await memoryStore.getMemory(id);

    if (!memory) {
      return reply.status(404).send({
        error: "NotFound",
        message: `Memory item with id '${id}' not found.`,
      });
    }

    return reply.status(200).send(memory);
  });

  // PUT /api/memories/:id - Update or correct a memory item
  fastify.put<{
    Params: { id: string };
    Body: {
      category?: string;
      key?: string;
      content?: string;
      provenance?: string;
    };
  }>("/api/memories/:id", async (request, reply) => {
    const { id } = request.params;
    const { category, key, content, provenance } = request.body ?? {};

    if (category !== undefined && !VALID_CATEGORIES.has(category)) {
      return reply.status(400).send({
        error: "BadRequest",
        message: `Field 'category' must be one of: ${Array.from(VALID_CATEGORIES).join(", ")}.`,
      });
    }

    if (key !== undefined && (typeof key !== "string" || !key.trim())) {
      return reply.status(400).send({
        error: "BadRequest",
        message: "Field 'key' must not be empty when provided.",
      });
    }

    if (content !== undefined && (typeof content !== "string" || !content.trim())) {
      return reply.status(400).send({
        error: "BadRequest",
        message: "Field 'content' must not be empty when provided.",
      });
    }

    try {
      const updated = await memoryStore.updateMemory(id, {
        category: category as MemoryCategory | undefined,
        key: key?.trim(),
        content: content?.trim(),
        provenance: provenance?.trim(),
      });
      return reply.status(200).send(updated);
    } catch (err) {
      if (err instanceof MemoryNotFoundError) {
        return reply.status(404).send({
          error: "NotFound",
          message: err.message,
        });
      }
      throw err;
    }
  });

  // DELETE /api/memories/:id - Delete a memory item
  fastify.delete<{
    Params: { id: string };
  }>("/api/memories/:id", async (request, reply) => {
    const { id } = request.params;

    try {
      await memoryStore.deleteMemory(id);
      return reply.status(200).send({ status: "DELETED", id });
    } catch (err) {
      if (err instanceof MemoryNotFoundError) {
        return reply.status(404).send({
          error: "NotFound",
          message: err.message,
        });
      }
      throw err;
    }
  });
};
