import { eq, desc, asc } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import type {
  Conversation,
  Message,
  ConversationWithMessages,
  MessageRole,
  IntentAnalysisResult,
  IntentCategory,
} from "@chief/types";
import { conversations, messages } from "../db/schema.js";
import type { DatabaseContext } from "../db/client.js";

export class ConversationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConversationError";
  }
}

export class ConversationNotFoundError extends ConversationError {
  constructor(id: string) {
    super(`Conversation with id '${id}' not found.`);
    this.name = "ConversationNotFoundError";
  }
}

/**
 * ConversationManager handles persistent conversations and messages in SQLite.
 */
export class ConversationManager {
  constructor(private readonly dbCtx: DatabaseContext) {}

  /**
   * Create a new conversation thread.
   */
  public async createConversation(title?: string): Promise<Conversation> {
    const id = `conv_${randomUUID()}`;
    const now = new Date().toISOString();
    const finalTitle = title?.trim() || "New Conversation";

    const [created] = await this.dbCtx.db
      .insert(conversations)
      .values({
        id,
        title: finalTitle,
        createdAt: now,
        updatedAt: now,
      })
      .returning();

    return {
      id: created.id,
      title: created.title,
      createdAt: created.createdAt,
      updatedAt: created.updatedAt,
    };
  }

  /**
   * List all conversations ordered by recent activity.
   */
  public async listConversations(): Promise<Conversation[]> {
    const rows = await this.dbCtx.db
      .select()
      .from(conversations)
      .orderBy(desc(conversations.updatedAt));

    return rows.map((r) => ({
      id: r.id,
      title: r.title,
      createdAt: r.createdAt,
      updatedAt: r.updatedAt,
    }));
  }

  /**
   * Retrieve a conversation along with all its ordered messages.
   */
  public async getConversation(id: string): Promise<ConversationWithMessages | null> {
    const [convRow] = await this.dbCtx.db
      .select()
      .from(conversations)
      .where(eq(conversations.id, id));

    if (!convRow) {
      return null;
    }

    const messageRows = await this.dbCtx.db
      .select()
      .from(messages)
      .where(eq(messages.conversationId, id))
      .orderBy(asc(messages.createdAt), asc(messages.id));

    const messageList: Message[] = messageRows.map((m) => {
      let intentData: IntentAnalysisResult | undefined;
      if (m.intentData) {
        try {
          intentData = JSON.parse(m.intentData) as IntentAnalysisResult;
        } catch {
          // Ignore parse errors on corrupted JSON
        }
      }

      return {
        id: m.id,
        conversationId: m.conversationId,
        role: m.role as MessageRole,
        content: m.content,
        intentCategory: m.intentCategory ? (m.intentCategory as IntentCategory) : undefined,
        intentData,
        createdAt: m.createdAt,
      };
    });

    return {
      id: convRow.id,
      title: convRow.title,
      createdAt: convRow.createdAt,
      updatedAt: convRow.updatedAt,
      messages: messageList,
    };
  }

  /**
   * Add a message to an existing conversation.
   * Throws ConversationNotFoundError if the conversation does not exist.
   */
  public async addMessage(
    conversationId: string,
    role: MessageRole,
    content: string,
    intent?: IntentAnalysisResult
  ): Promise<Message> {
    if (!content || typeof content !== "string" || !content.trim()) {
      throw new ConversationError("Message content cannot be empty.");
    }

    // Verify conversation existence
    const [conv] = await this.dbCtx.db
      .select({ id: conversations.id })
      .from(conversations)
      .where(eq(conversations.id, conversationId));

    if (!conv) {
      throw new ConversationNotFoundError(conversationId);
    }

    const id = `msg_${randomUUID()}`;
    const now = new Date().toISOString();

    const [created] = await this.dbCtx.db
      .insert(messages)
      .values({
        id,
        conversationId,
        role,
        content: content.trim(),
        intentCategory: intent?.category ?? null,
        intentData: intent ? JSON.stringify(intent) : null,
        createdAt: now,
      })
      .returning();

    // Update conversation updatedAt timestamp
    await this.dbCtx.db
      .update(conversations)
      .set({ updatedAt: now })
      .where(eq(conversations.id, conversationId));

    return {
      id: created.id,
      conversationId: created.conversationId,
      role: created.role as MessageRole,
      content: created.content,
      intentCategory: created.intentCategory ? (created.intentCategory as IntentCategory) : undefined,
      intentData: intent,
      createdAt: created.createdAt,
    };
  }

  /**
   * Update conversation title.
   */
  public async updateTitle(id: string, title: string): Promise<Conversation> {
    if (!title || typeof title !== "string" || !title.trim()) {
      throw new ConversationError("Title cannot be empty.");
    }

    const now = new Date().toISOString();
    const [updated] = await this.dbCtx.db
      .update(conversations)
      .set({ title: title.trim(), updatedAt: now })
      .where(eq(conversations.id, id))
      .returning();

    if (!updated) {
      throw new ConversationNotFoundError(id);
    }

    return {
      id: updated.id,
      title: updated.title,
      createdAt: updated.createdAt,
      updatedAt: updated.updatedAt,
    };
  }

  /**
   * Delete a conversation thread and all its cascade-related messages.
   */
  public async deleteConversation(id: string): Promise<boolean> {
    const [conv] = await this.dbCtx.db
      .select({ id: conversations.id })
      .from(conversations)
      .where(eq(conversations.id, id));

    if (!conv) {
      throw new ConversationNotFoundError(id);
    }

    await this.dbCtx.db.delete(conversations).where(eq(conversations.id, id));
    return true;
  }
}
