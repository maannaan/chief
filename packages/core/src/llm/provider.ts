import type { z } from "zod";

export interface LlmUsageMetrics {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
}

export type LlmChatRole = "system" | "user" | "assistant";

export interface LlmChatMessage {
  role: LlmChatRole;
  content: string;
}

export interface LlmChatRequest {
  systemPrompt?: string;
  messages: LlmChatMessage[];
  temperature?: number;
  maxTokens?: number;
  timeoutMs?: number;
}

export interface LlmChatResponse {
  content: string;
  usage: LlmUsageMetrics;
  finishReason: "stop" | "length" | "content_filter" | "error";
}

export interface LlmStructuredRequest<T> extends LlmChatRequest {
  schema: z.ZodType<T>;
  schemaName: string;
  schemaDescription?: string;
}

export interface LlmStructuredResponse<T> {
  data: T;
  usage: LlmUsageMetrics;
  rawContent: string;
}

// ---------------------------------------------------------------------------
// Error Hierarchy
// ---------------------------------------------------------------------------

export class LlmProviderError extends Error {
  constructor(
    message: string,
    public readonly providerId: string,
    public readonly statusCode?: number,
    public readonly isRetryable: boolean = false
  ) {
    super(message);
    this.name = "LlmProviderError";
  }
}

export class LlmTimeoutError extends LlmProviderError {
  constructor(providerId: string, timeoutMs: number) {
    super(
      `LLM provider '${providerId}' timed out after ${timeoutMs}ms.`,
      providerId,
      408,
      true
    );
    this.name = "LlmTimeoutError";
  }
}

export class LlmAuthenticationError extends LlmProviderError {
  constructor(providerId: string, message = "Authentication failed. Check API credentials.") {
    super(`LLM provider '${providerId}' auth error: ${message}`, providerId, 401, false);
    this.name = "LlmAuthenticationError";
  }
}

export class LlmRateLimitError extends LlmProviderError {
  constructor(providerId: string, message = "Rate limit exceeded (HTTP 429).") {
    super(`LLM provider '${providerId}' rate limit: ${message}`, providerId, 429, true);
    this.name = "LlmRateLimitError";
  }
}

export class LlmInvalidResponseError extends LlmProviderError {
  constructor(
    providerId: string,
    message: string,
    public readonly rawContent?: string
  ) {
    super(
      `LLM provider '${providerId}' returned invalid response: ${message}`,
      providerId,
      undefined,
      false
    );
    this.name = "LlmInvalidResponseError";
  }
}

export class LlmProviderUnavailableError extends LlmProviderError {
  constructor(providerId: string, message = "Provider service unavailable.") {
    super(`LLM provider '${providerId}' unavailable: ${message}`, providerId, 503, true);
    this.name = "LlmProviderUnavailableError";
  }
}

// ---------------------------------------------------------------------------
// Provider Interface
// ---------------------------------------------------------------------------

export interface LlmProviderConfig {
  providerId: string;
  modelId: string;
  apiKey?: string;
  baseUrl?: string;
  timeoutMs?: number;
  maxRetries?: number;
}

export interface LlmProvider {
  readonly providerId: string;
  readonly modelId: string;
  chat(request: LlmChatRequest, signal?: AbortSignal): Promise<LlmChatResponse>;
  generateStructured<T>(
    request: LlmStructuredRequest<T>,
    signal?: AbortSignal
  ): Promise<LlmStructuredResponse<T>>;
}
