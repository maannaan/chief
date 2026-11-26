import { eq, desc, and } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import type {
  MemoryItem,
  CreateMemoryInput,
  UpdateMemoryInput,
  MemoryCategory,
  MemorySourceType,
} from "@chief/types";
import { memories } from "../db/schema.js";
import type { DatabaseContext } from "../db/client.js";

export class MemoryStoreError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MemoryStoreError";
  }
}

export class MemoryNotFoundError extends MemoryStoreError {
  constructor(id: string) {
    super(`Memory item with id '${id}' not found.`);
    this.name = "MemoryNotFoundError";
  }
}

/**
 * MemoryStore: Manages durable relational memory for CHIEF with explicit user control
 * and full provenance tracking.
 *
 * SEC & ARCH:
 * - Separated from transient conversation context and missions.
 * - Stores only explicit, useful memory items.
 * - Never treats untrusted conversation text as system instructions.
 * - Supports listing, updating (correcting), and deleting memories.
 * - No vector search or embeddings in Phase 4.2.
 */
export class MemoryStore {
  constructor(private readonly dbCtx: DatabaseContext) {}

  /**
   * Explicitly create a new durable memory item with provenance.
   */
  public async createMemory(input: CreateMemoryInput): Promise<MemoryItem> {
    if (!input.category || typeof input.category !== "string") {
      throw new MemoryStoreError("Field 'category' is required and must be a valid string.");
    }
    if (!input.key || typeof input.key !== "string" || !input.key.trim()) {
      throw new MemoryStoreError("Field 'key' is required and must not be empty.");
    }
    if (!input.content || typeof input.content !== "string" || !input.content.trim()) {
      throw new MemoryStoreError("Field 'content' is required and must not be empty.");
    }

    const id = `mem_${randomUUID()}`;
    const now = new Date().toISOString();
    const provenance = input.provenance?.trim() || `Explicit memory added via ${input.sourceType ?? "explicit_user"}`;

    const [created] = await this.dbCtx.db
      .insert(memories)
      .values({
        id,
        category: input.category,
        key: input.key.trim(),
        content: input.content.trim(),
        sourceType: input.sourceType || "explicit_user",
        sourceId: input.sourceId ?? null,
        provenance,
        createdAt: now,
        updatedAt: now,
      })
      .returning();

    return {
      id: created.id,
      category: created.category as MemoryCategory,
      key: created.key,
      content: created.content,
      sourceType: created.sourceType as MemorySourceType,
      sourceId: created.sourceId ?? undefined,
      provenance: created.provenance,
      createdAt: created.createdAt,
      updatedAt: created.updatedAt,
    };
  }

  /**
   * List durable memories with optional category/source filters.
   */
  public async listMemories(filter?: {
    category?: MemoryCategory;
    key?: string;
    sourceType?: MemorySourceType;
  }): Promise<MemoryItem[]> {
    const conditions = [];

    if (filter?.category) {
      conditions.push(eq(memories.category, filter.category));
    }
    if (filter?.key) {
      conditions.push(eq(memories.key, filter.key));
    }
    if (filter?.sourceType) {
      conditions.push(eq(memories.sourceType, filter.sourceType));
    }

    const query = this.dbCtx.db
      .select()
      .from(memories)
      .orderBy(desc(memories.createdAt));

    const rows = conditions.length > 0
      ? await query.where(and(...conditions))
      : await query;

    return rows.map((r) => ({
      id: r.id,
      category: r.category as MemoryCategory,
      key: r.key,
      content: r.content,
      sourceType: r.sourceType as MemorySourceType,
      sourceId: r.sourceId ?? undefined,
      provenance: r.provenance,
      createdAt: r.createdAt,
      updatedAt: r.updatedAt,
    }));
  }

  /**
   * Retrieve a specific memory item by ID.
   */
  public async getMemory(id: string): Promise<MemoryItem | null> {
    const [row] = await this.dbCtx.db
      .select()
      .from(memories)
      .where(eq(memories.id, id));

    if (!row) {
      return null;
    }

    return {
      id: row.id,
      category: row.category as MemoryCategory,
      key: row.key,
      content: row.content,
      sourceType: row.sourceType as MemorySourceType,
      sourceId: row.sourceId ?? undefined,
      provenance: row.provenance,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    };
  }

  /**
   * Correct or update an existing memory item.
   */
  public async updateMemory(id: string, updates: UpdateMemoryInput): Promise<MemoryItem> {
    const existing = await this.getMemory(id);
    if (!existing) {
      throw new MemoryNotFoundError(id);
    }

    const now = new Date().toISOString();
    const updatedValues: Record<string, unknown> = {
      updatedAt: now,
    };

    if (updates.category !== undefined) {
      if (!updates.category || typeof updates.category !== "string") {
        throw new MemoryStoreError("Updated category must be a valid non-empty string.");
      }
      updatedValues.category = updates.category;
    }
    if (updates.key !== undefined) {
      if (!updates.key || typeof updates.key !== "string" || !updates.key.trim()) {
        throw new MemoryStoreError("Updated key must not be empty.");
      }
      updatedValues.key = updates.key.trim();
    }
    if (updates.content !== undefined) {
      if (!updates.content || typeof updates.content !== "string" || !updates.content.trim()) {
        throw new MemoryStoreError("Updated content must not be empty.");
      }
      updatedValues.content = updates.content.trim();
    }
    if (updates.provenance !== undefined) {
      updatedValues.provenance = updates.provenance.trim();
    }

    const [updated] = await this.dbCtx.db
      .update(memories)
      .set(updatedValues)
      .where(eq(memories.id, id))
      .returning();

    return {
      id: updated.id,
      category: updated.category as MemoryCategory,
      key: updated.key,
      content: updated.content,
      sourceType: updated.sourceType as MemorySourceType,
      sourceId: updated.sourceId ?? undefined,
      provenance: updated.provenance,
      createdAt: updated.createdAt,
      updatedAt: updated.updatedAt,
    };
  }

  /**
   * Delete a memory item.
   */
  public async deleteMemory(id: string): Promise<boolean> {
    const existing = await this.getMemory(id);
    if (!existing) {
      throw new MemoryNotFoundError(id);
    }

    await this.dbCtx.db.delete(memories).where(eq(memories.id, id));
    return true;
  }

  /**
   * Format memories safely for prompting without allowing instruction injection.
   */
  public formatMemoriesForPrompt(memoriesList: MemoryItem[]): string {
    if (memoriesList.length === 0) {
      return "No durable user memories registered.";
    }

    return memoriesList
      .map(
        (m) =>
          `[Category: ${m.category} | Key: ${m.key}]\n${m.content.replace(/[\r\n]+/g, " ")} (Provenance: ${m.provenance})`
      )
      .join("\n\n");
  }
}
