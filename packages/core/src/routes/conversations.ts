import type { FastifyPluginAsync } from "fastify";
import type { ConversationManager } from "../conversation/manager.js";
import type { IntentAnalyzer } from "../conversation/intent.js";
import type { MissionPlanner } from "../planning/planner.js";
import type { MissionManager } from "../mission/manager.js";
import { ConversationNotFoundError } from "../conversation/manager.js";

interface ConversationRoutesOptions {
  conversationManager: ConversationManager;
  intentAnalyzer: IntentAnalyzer;
  missionPlanner?: MissionPlanner;
  missionManager?: MissionManager;
}

export const conversationRoutes: FastifyPluginAsync<ConversationRoutesOptions> = async (
  fastify,
  options
) => {
  const { conversationManager, intentAnalyzer, missionPlanner, missionManager } = options;

  // GET /api/conversations - List all conversations
  fastify.get("/api/conversations", async (_request, reply) => {
    const list = await conversationManager.listConversations();
    return reply.status(200).send(list);
  });

  // POST /api/conversations - Create a new conversation
  fastify.post<{
    Body: { title?: string };
  }>("/api/conversations", async (request, reply) => {
    const { title } = request.body ?? {};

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

    const conversation = await conversationManager.createConversation(title);
    return reply.status(201).send(conversation);
  });

  // GET /api/conversations/:id - Retrieve conversation with message history
  fastify.get<{
    Params: { id: string };
  }>("/api/conversations/:id", async (request, reply) => {
    const { id } = request.params;
    const conversation = await conversationManager.getConversation(id);

    if (!conversation) {
      return reply.status(404).send({
        error: "NotFound",
        message: `Conversation with id '${id}' not found.`,
      });
    }

    return reply.status(200).send(conversation);
  });

  // POST /api/conversations/:id/messages - Send message, perform intent triage, return assistant response
  fastify.post<{
    Params: { id: string };
    Body: { content?: string };
  }>("/api/conversations/:id/messages", async (request, reply) => {
    const { id } = request.params;
    const { content } = request.body ?? {};

    if (!content || typeof content !== "string" || !content.trim()) {
      return reply.status(400).send({
        error: "BadRequest",
        message: "Field 'content' is required and must not be empty.",
      });
    }

    const existingConversation = await conversationManager.getConversation(id);
    if (!existingConversation) {
      return reply.status(404).send({
        error: "NotFound",
        message: `Conversation with id '${id}' not found.`,
      });
    }

    // STEP 1: Persist the user message first (ensures user message is never lost on provider failure)
    const userMessage = await conversationManager.addMessage(id, "user", content.trim());

    // Prepare previous history for contextual awareness
    const history = existingConversation.messages.map((m) => ({
      role: m.role as "user" | "assistant",
      content: m.content,
    }));

    // STEP 2: Intent analysis via configured LLM provider
    try {
      const intentResult = await intentAnalyzer.analyzeIntent(content.trim(), history);

      let mission = undefined;
      let plan = undefined;
      let dag = undefined;

      // STEP 2.5: If classified as MISSION_OBJECTIVE, automatically generate and persist mission plan
      if (
        intentResult.category === "MISSION_OBJECTIVE" &&
        missionPlanner &&
        missionManager
      ) {
        try {
          const planResult = await missionPlanner.planObjective({
            objective: content.trim(),
            history,
            title: intentResult.suggestedTitle,
          });

          const createdMission = await missionManager.createMissionWithPlan(planResult);
          mission = createdMission;
          plan = planResult;
          dag = planResult.dag;

          intentResult.planningContext = {
            missionId: createdMission.id,
            missionTitle: createdMission.title,
            status: createdMission.status,
            taskCount: createdMission.tasks.length,
            plan: planResult,
            dag: planResult.dag,
          };

          intentResult.userFacingResponse =
            `${intentResult.userFacingResponse}\n\n` +
            `I have generated a structured execution plan for mission "${createdMission.title}" (${createdMission.tasks.length} tasks) in PLANNING status. All tasks remain pending for your review.\n\n` +
            `Summary: ${planResult.summary}`;
        } catch (planError) {
          const errMessage =
            planError instanceof Error ? planError.message : "Plan generation failed";
          intentResult.planningContext = {
            planningError: errMessage,
          };
          intentResult.userFacingResponse += `\n\n(Note: Automatic plan generation encountered an error: ${errMessage})`;
        }
      }

      // STEP 3: Persist assistant response with classified intent
      const assistantMessage = await conversationManager.addMessage(
        id,
        "assistant",
        intentResult.userFacingResponse,
        intentResult
      );

      return reply.status(200).send({
        userMessage,
        assistantMessage,
        intent: intentResult,
        mission,
        plan,
        dag,
      });
    } catch (providerError) {
      // Graceful provider failure handling: user message was safely stored in Step 1
      const errorMessage =
        providerError instanceof Error ? providerError.message : "LLM provider error";

      const fallbackAssistantMessage = await conversationManager.addMessage(
        id,
        "assistant",
        "I encountered an error communicating with the AI service. Your message was saved, but please try again shortly."
      );

      return reply.status(502).send({
        error: "LlmProviderError",
        message: `AI Provider failed: ${errorMessage}. The user message has been preserved.`,
        userMessage,
        assistantMessage: fallbackAssistantMessage,
      });
    }
  });

  // DELETE /api/conversations/:id - Delete conversation
  fastify.delete<{
    Params: { id: string };
  }>("/api/conversations/:id", async (request, reply) => {
    const { id } = request.params;

    try {
      await conversationManager.deleteConversation(id);
      return reply.status(200).send({ status: "DELETED", id });
    } catch (err) {
      if (err instanceof ConversationNotFoundError) {
        return reply.status(404).send({
          error: "NotFound",
          message: err.message,
        });
      }
      throw err;
    }
  });
};
