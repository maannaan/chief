import type { z } from "zod";
import {
  type LlmProvider,
  type LlmStructuredRequest,
  type LlmStructuredResponse,
  type LlmUsageMetrics,
  LlmInvalidResponseError,
} from "./provider.js";

/**
 * Extracts JSON content from raw model response, stripping markdown code blocks if present.
 */
export function extractJsonFromText(rawText: string): unknown {
  const trimmed = rawText.trim();

  // Try direct parse first
  try {
    return JSON.parse(trimmed);
  } catch {
    // Continue to markdown block extraction
  }

  // Look for ```json ... ``` or ``` ... ``` code blocks
  const codeBlockRegex = /```(?:json)?\s*([\s\S]*?)\s*```/i;
  const match = codeBlockRegex.exec(trimmed);
  if (match?.[1]) {
    try {
      return JSON.parse(match[1].trim());
    } catch {
      // Continue to regex object/array extraction
    }
  }

  // Look for outermost { ... } or [ ... ]
  const firstBrace = trimmed.indexOf("{");
  const lastBrace = trimmed.lastIndexOf("}");
  if (firstBrace !== -1 && lastBrace > firstBrace) {
    try {
      return JSON.parse(trimmed.slice(firstBrace, lastBrace + 1));
    } catch {
      // Fall through
    }
  }

  throw new Error("No valid JSON structure found in text.");
}

/**
 * Validates raw model output against a Zod schema.
 */
export function validateStructuredOutput<T>(
  schema: z.ZodType<T>,
  rawText: string
): { success: true; data: T } | { success: false; error: string } {
  let parsedJson: unknown;
  try {
    parsedJson = extractJsonFromText(rawText);
  } catch (err) {
    return {
      success: false,
      error: `JSON parse failure: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  const result = schema.safeParse(parsedJson);
  if (result.success) {
    return { success: true, data: result.data };
  }

  const formattedIssues = result.error.issues
    .map((issue) => `[Path: ${issue.path.join(".") || "root"}] ${issue.message}`)
    .join("; ");

  return {
    success: false,
    error: `Schema validation failed: ${formattedIssues}`,
  };
}

/**
 * Executes a structured output request with at most ONE repair retry.
 * NEVER repeats any side-effecting operations.
 */
export async function generateStructuredWithRepair<T>(
  provider: LlmProvider,
  request: LlmStructuredRequest<T>,
  signal?: AbortSignal
): Promise<LlmStructuredResponse<T>> {
  const systemPrompt =
    (request.systemPrompt ? `${request.systemPrompt}\n\n` : "") +
    `You must respond with valid JSON strictly adhering to schema '${request.schemaName}'. ` +
    (request.schemaDescription ? `Schema context: ${request.schemaDescription}. ` : "") +
    "Do not include commentary or markdown explanations outside the JSON.";

  // First Attempt
  const firstResponse = await provider.chat(
    {
      ...request,
      systemPrompt,
    },
    signal
  );

  const totalUsage: LlmUsageMetrics = { ...firstResponse.usage };
  const firstValidation = validateStructuredOutput(request.schema, firstResponse.content);

  if (firstValidation.success) {
    return {
      data: firstValidation.data,
      usage: totalUsage,
      rawContent: firstResponse.content,
    };
  }

  // At most ONE repair attempt (Phase 4.1 Requirement B.8)
  const repairMessages = [
    ...request.messages,
    { role: "assistant" as const, content: firstResponse.content },
    {
      role: "user" as const,
      content:
        `Your previous response failed validation: ${firstValidation.error}\n\n` +
        `Please correct the JSON output so that it conforms strictly to schema '${request.schemaName}'. ` +
        "Output ONLY the corrected raw JSON.",
    },
  ];

  const repairResponse = await provider.chat(
    {
      ...request,
      systemPrompt,
      messages: repairMessages,
    },
    signal
  );

  totalUsage.inputTokens += repairResponse.usage.inputTokens;
  totalUsage.outputTokens += repairResponse.usage.outputTokens;
  totalUsage.totalTokens += repairResponse.usage.totalTokens;

  const repairValidation = validateStructuredOutput(request.schema, repairResponse.content);

  if (repairValidation.success) {
    return {
      data: repairValidation.data,
      usage: totalUsage,
      rawContent: repairResponse.content,
    };
  }

  // Exhausted single repair attempt: Fail cleanly
  throw new LlmInvalidResponseError(
    provider.providerId,
    `Structured output validation failed after 1 repair attempt: ${repairValidation.error}`,
    repairResponse.content
  );
}
