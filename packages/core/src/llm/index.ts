export * from "./provider.js";
export * from "./schema.js";
export * from "./mock.js";
export * from "./anthropic.js";

import { type LlmProvider, type LlmProviderConfig, LlmProviderError } from "./provider.js";
import { MockLlmProvider } from "./mock.js";
import { AnthropicLlmProvider, type AnthropicProviderOptions } from "./anthropic.js";

/**
 * Creates an LLM provider based on configuration or environment settings.
 * In production (NODE_ENV === 'production'):
 * - Mock provider is strictly prohibited and rejected.
 * - Defaults to real provider ('anthropic'), failing fast if credentials or model configuration are missing.
 * In development / test:
 * - Allows explicit or convenient mock provider for offline and deterministic test workflows.
 */
export function createLlmProvider(
  config?: Partial<LlmProviderConfig> & AnthropicProviderOptions
): LlmProvider {
  const isProduction = process.env.NODE_ENV === "production";
  const explicitProvider = config?.providerId ?? process.env.CHIEF_LLM_PROVIDER;

  let providerId: string;

  if (explicitProvider) {
    if (isProduction && explicitProvider === "mock") {
      throw new LlmProviderError(
        "Mock LLM provider is strictly prohibited in production mode.",
        "mock",
        500,
        false
      );
    }
    providerId = explicitProvider;
  } else if (isProduction) {
    // Production defaults to the real provider and never silently uses mock
    providerId = "anthropic";
  } else {
    // Development/test: use anthropic if model is configured, otherwise fallback to mock
    providerId = process.env.CHIEF_LLM_MODEL || config?.modelId ? "anthropic" : "mock";
  }

  if (providerId === "mock") {
    return new MockLlmProvider({ modelId: config?.modelId });
  }

  if (providerId === "anthropic") {
    return new AnthropicLlmProvider(config);
  }

  throw new LlmProviderError(
    `Unsupported LLM provider '${providerId}'. Supported providers are: 'anthropic', 'mock'.`,
    providerId,
    400,
    false
  );
}
