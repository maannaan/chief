import type { DagMetadata, Mission, MissionPlan } from "./mission.js";

export type IntentCategory =
  | "CONVERSATION"
  | "CLARIFICATION_REQUIRED"
  | "MISSION_OBJECTIVE"
  | "CONTROL_COMMAND";

export interface IntentAnalysisResult {
  category: IntentCategory;
  userFacingResponse: string;
  objective?: string;
  suggestedTitle?: string;
  command?: string;
  confidence: number;
  clarificationPrompt?: string;
  planningContext?: Record<string, unknown>;
}

export type MessageRole = "user" | "assistant" | "system";

export interface Message {
  id: string;
  conversationId: string;
  role: MessageRole;
  content: string;
  intentCategory?: IntentCategory;
  intentData?: IntentAnalysisResult;
  createdAt: string;
}

export interface Conversation {
  id: string;
  title: string;
  createdAt: string;
  updatedAt: string;
}

export interface ConversationWithMessages extends Conversation {
  messages: Message[];
}

export interface SendMessageRequest {
  content: string;
}

export interface SendMessageResponse {
  userMessage: Message;
  assistantMessage: Message;
  intent: IntentAnalysisResult;
  mission?: Mission;
  plan?: MissionPlan;
  dag?: DagMetadata;
}
