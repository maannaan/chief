import {
  type LlmProvider,
  type LlmChatRequest,
  type LlmChatResponse,
  type LlmStructuredRequest,
  type LlmStructuredResponse,
  type LlmUsageMetrics,
  LlmProviderError,
  LlmAuthenticationError,
  LlmRateLimitError,
  LlmProviderUnavailableError,
  LlmTimeoutError,
} from "./provider.js";
import { generateStructuredWithRepair } from "./schema.js";

export type HttpFetcher = (url: string, init: RequestInit) => Promise<Response>;

export interface AnthropicProviderOptions {
  modelId?: string;
  apiKey?: string;
  baseUrl?: string;
  timeoutMs?: number;
  maxRetries?: number;
  fetcher?: HttpFetcher;
}

export class AnthropicLlmProvider implements LlmProvider {
  public readonly providerId = "anthropic";
  public readonly modelId: string;

  private apiKey?: string;
  private baseUrl: string;
  private timeoutMs: number;
  private maxRetries: number;
  private fetcher: HttpFetcher;

  constructor(options?: AnthropicProviderOptions) {
    // Dynamic environment configuration: Zero hardcoded model versions in core logic
    const configuredModel = options?.modelId ?? process.env.CHIEF_LLM_MODEL;
    if (!configuredModel || typeof configuredModel !== "string" || !configuredModel.trim()) {
      throw new LlmProviderError(
        "Missing required model configuration for Anthropic provider. Set CHIEF_LLM_MODEL environment variable or pass options.modelId explicitly.",
        this.providerId,
        400,
        false
      );
    }
    this.modelId = configuredModel.trim();

    this.apiKey = options?.apiKey ?? process.env.CHIEF_LLM_API_KEY;
    this.baseUrl = (
      options?.baseUrl ??
      process.env.CHIEF_LLM_BASE_URL ??
      "https://api.anthropic.com"
    ).replace(/\/$/, "");

    this.timeoutMs = options?.timeoutMs ?? Number(process.env.CHIEF_LLM_TIMEOUT_MS ?? 45000);
    this.maxRetries = options?.maxRetries ?? Number(process.env.CHIEF_LLM_MAX_RETRIES ?? 2);
    this.fetcher = options?.fetcher ?? (globalThis.fetch as HttpFetcher);
  }

  public async chat(request: LlmChatRequest, signal?: AbortSignal): Promise<LlmChatResponse> {
    const effectiveTimeoutMs = request.timeoutMs ?? this.timeoutMs;

    // Filter messages for Anthropic API: Separate system prompt from conversational turns
    const systemPrompt = request.systemPrompt;
    const anthropicMessages = request.messages
      .filter((m) => m.role === "user" || m.role === "assistant")
      .map((m) => ({
        role: m.role as "user" | "assistant",
        content: m.content,
      }));

    if (anthropicMessages.length === 0) {
      throw new LlmProviderError("Anthropic API requires at least one user or assistant message.", this.providerId, 400);
    }

    const payload = {
      model: this.modelId,
      max_tokens: request.maxTokens ?? 4096,
      temperature: request.temperature ?? 0.2,
      ...(systemPrompt ? { system: systemPrompt } : {}),
      messages: anthropicMessages,
    };

    const url = `${this.baseUrl}/v1/messages`;
    let lastError: Error | null = null;
    const attempts = this.maxRetries + 1;

    for (let attempt = 1; attempt <= attempts; attempt++) {
      if (signal?.aborted) {
        throw new LlmTimeoutError(this.providerId, effectiveTimeoutMs);
      }

      // Combine caller abort signal with timeout abort signal
      const timeoutController = new AbortController();
      const timer = setTimeout(() => timeoutController.abort(), effectiveTimeoutMs);

      const combinedAbort = () => timeoutController.abort();
      if (signal) {
        signal.addEventListener("abort", combinedAbort, { once: true });
      }

      try {
        const response = await this.fetcher(url, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-api-key": this.apiKey ?? "",
            "anthropic-version": "2023-06-01",
          },
          body: JSON.stringify(payload),
          signal: timeoutController.signal,
        });

        clearTimeout(timer);
        if (signal) {
          signal.removeEventListener("abort", combinedAbort);
        }

        if (response.ok) {
          const data = (await response.json()) as {
            content?: Array<{ type: string; text?: string }>;
            usage?: { input_tokens?: number; output_tokens?: number };
            stop_reason?: string;
          };

          const textBlock = data.content?.find((c) => c.type === "text");
          const content = textBlock?.text ?? "";
          const usage: LlmUsageMetrics = {
            inputTokens: data.usage?.input_tokens ?? 0,
            outputTokens: data.usage?.output_tokens ?? 0,
            totalTokens: (data.usage?.input_tokens ?? 0) + (data.usage?.output_tokens ?? 0),
          };

          return {
            content,
            usage,
            finishReason: (data.stop_reason as any) ?? "stop",
          };
        }

        // Handle error responses
        const errorText = await response.text();
        const status = response.status;

        if (status === 401 || status === 403) {
          throw new LlmAuthenticationError(this.providerId, `HTTP ${status}: ${errorText}`);
        }

        if (status === 429) {
          const rateErr = new LlmRateLimitError(this.providerId, `HTTP 429: ${errorText}`);
          if (attempt < attempts) {
            lastError = rateErr;
            await this.sleepBackoff(attempt);
            continue;
          }
          throw rateErr;
        }

        if (status >= 500) {
          const serverErr = new LlmProviderUnavailableError(this.providerId, `HTTP ${status}: ${errorText}`);
          if (attempt < attempts) {
            lastError = serverErr;
            await this.sleepBackoff(attempt);
            continue;
          }
          throw serverErr;
        }

        throw new LlmProviderError(`Anthropic API error (HTTP ${status}): ${errorText}`, this.providerId, status, false);
      } catch (err: unknown) {
        clearTimeout(timer);
        if (signal) {
          signal.removeEventListener("abort", combinedAbort);
        }

        if (err instanceof LlmProviderError && !err.isRetryable) {
          throw err;
        }

        if (timeoutController.signal.aborted || (err instanceof Error && err.name === "AbortError")) {
          throw new LlmTimeoutError(this.providerId, effectiveTimeoutMs);
        }

        lastError = err instanceof Error ? err : new Error(String(err));
        if (attempt < attempts) {
          await this.sleepBackoff(attempt);
          continue;
        }
      }
    }

    throw lastError ?? new LlmProviderError("Unknown error occurred during Anthropic request.", this.providerId);
  }

  public async generateStructured<T>(
    request: LlmStructuredRequest<T>,
    signal?: AbortSignal
  ): Promise<LlmStructuredResponse<T>> {
    return generateStructuredWithRepair<T>(this, request, signal);
  }

  private async sleepBackoff(attempt: number): Promise<void> {
    const baseDelay = 500;
    const delay = baseDelay * Math.pow(2, attempt - 1) + Math.random() * 100;
    await new Promise((resolve) => setTimeout(resolve, delay));
  }
}
