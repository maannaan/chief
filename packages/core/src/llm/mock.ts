import {
  type LlmProvider,
  type LlmChatRequest,
  type LlmChatResponse,
  type LlmStructuredRequest,
  type LlmStructuredResponse,
  type LlmUsageMetrics,
  LlmProviderError,
} from "./provider.js";
import { generateStructuredWithRepair } from "./schema.js";

export interface MockResponseItem {
  content?: string;
  usage?: Partial<LlmUsageMetrics>;
  finishReason?: "stop" | "length" | "content_filter" | "error";
  error?: Error;
  delayMs?: number;
}

export class MockLlmProvider implements LlmProvider {
  public readonly providerId = "mock";
  public readonly modelId: string;

  private responseQueue: MockResponseItem[] = [];
  private recordedCalls: LlmChatRequest[] = [];

  constructor(options?: { modelId?: string }) {
    this.modelId = options?.modelId ?? "mock-model";
  }

  /**
   * Queue a pre-scripted chat response.
   */
  public queueResponse(
    content: string,
    usage?: Partial<LlmUsageMetrics>,
    finishReason: "stop" | "length" | "content_filter" | "error" = "stop"
  ): this {
    this.responseQueue.push({ content, usage, finishReason });
    return this;
  }

  /**
   * Queue a simulated error (e.g. timeout, rate limit, authentication).
   */
  public queueError(error: Error, delayMs?: number): this {
    this.responseQueue.push({ error, delayMs });
    return this;
  }

  /**
   * Inspect all recorded calls for assertions.
   */
  public getRecordedCalls(): LlmChatRequest[] {
    return [...this.recordedCalls];
  }

  /**
   * Clear recorded calls and queued responses.
   */
  public clear(): void {
    this.responseQueue = [];
    this.recordedCalls = [];
  }

  public async chat(request: LlmChatRequest, signal?: AbortSignal): Promise<LlmChatResponse> {
    this.recordedCalls.push({ ...request });

    if (signal?.aborted) {
      throw new LlmProviderError("Request aborted by caller.", this.providerId, 408, true);
    }

    const next = this.responseQueue.shift();

    if (!next) {
      // Default deterministic fallback if queue is empty
      return {
        content: `Mock response for: ${request.messages[request.messages.length - 1]?.content ?? "empty"}`,
        usage: { inputTokens: 10, outputTokens: 20, totalTokens: 30 },
        finishReason: "stop",
      };
    }

    if (next.delayMs) {
      await new Promise((resolve, reject) => {
        const timer = setTimeout(resolve, next.delayMs);
        if (signal) {
          signal.addEventListener("abort", () => {
            clearTimeout(timer);
            reject(new LlmProviderError("Request timed out or aborted.", this.providerId, 408, true));
          });
        }
      });
    }

    if (next.error) {
      throw next.error;
    }

    return {
      content: next.content ?? "",
      usage: {
        inputTokens: next.usage?.inputTokens ?? 15,
        outputTokens: next.usage?.outputTokens ?? 25,
        totalTokens: next.usage?.totalTokens ?? 40,
      },
      finishReason: next.finishReason ?? "stop",
    };
  }

  public async generateStructured<T>(
    request: LlmStructuredRequest<T>,
    signal?: AbortSignal
  ): Promise<LlmStructuredResponse<T>> {
    return generateStructuredWithRepair<T>(this, request, signal);
  }
}
