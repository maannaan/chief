export type MemoryCategory =
  | "preference"
  | "project_fact"
  | "user_instruction"
  | "convention";

export type MemorySourceType =
  | "explicit_user"
  | "conversation_context"
  | "system";

export interface MemoryItem {
  id: string;
  category: MemoryCategory;
  key: string;
  content: string;
  sourceType: MemorySourceType;
  sourceId?: string;
  provenance: string;
  createdAt: string;
  updatedAt: string;
}

export interface CreateMemoryInput {
  category: MemoryCategory;
  key: string;
  content: string;
  sourceType: MemorySourceType;
  sourceId?: string;
  provenance?: string;
}

export interface UpdateMemoryInput {
  category?: MemoryCategory;
  key?: string;
  content?: string;
  provenance?: string;
}
