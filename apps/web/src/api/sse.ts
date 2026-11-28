import type { AuthMode, ChiefServerEvent } from "@chief/types";

export interface ChiefAuthCredentials {
  mode: AuthMode;
  token: string;
}

export class ChiefApiError extends Error {
  public readonly status: number;
  public readonly error: string;
  public readonly details?: unknown;

  constructor(status: number, error: string, message: string, details?: unknown) {
    super(message);
    this.name = "ChiefApiError";
    this.status = status;
    this.error = error;
    this.details = details;
  }
}

/**
 * Builds request headers strictly from in-memory credentials.
 * Never appends credentials to URLs and never attaches caller-spoofable identity headers.
 */
export function buildAuthHeaders(
  auth: ChiefAuthCredentials | null,
  extra?: Record<string, string>
): Record<string, string> {
  const headers: Record<string, string> = { ...(extra ?? {}) };
  if (auth && auth.token.trim()) {
    const trimmed = auth.token.trim();
    if (auth.mode === "idp") {
      headers["Authorization"] = `Bearer ${trimmed}`;
    } else {
      headers["X-Chief-Auth"] = trimmed;
    }
  }
  return headers;
}

export interface SseSubscriptionHandlers {
  onEvent: (event: ChiefServerEvent) => void;
  onOpen?: () => void;
  onError?: (err: Error) => void;
}

export interface SubscribeChiefEventsOptions {
  url: string;
  auth: ChiefAuthCredentials | null;
  fetchFn?: typeof fetch;
  signal?: AbortSignal;
  handlers: SseSubscriptionHandlers;
}

/**
 * Parses complete SSE frames from a buffered chunk, returning parsed data payloads and the remaining tail.
 */
export function extractSseFrames(buffer: string): { frames: string[]; remainder: string } {
  const normalized = buffer.replace(/\r\n/g, "\n");
  const frames: string[] = [];
  let searchFrom = 0;

  while (true) {
    const boundaryIdx = normalized.indexOf("\n\n", searchFrom);
    if (boundaryIdx === -1) {
      break;
    }
    const rawBlock = normalized.slice(searchFrom, boundaryIdx);
    searchFrom = boundaryIdx + 2;

    const dataLines: string[] = [];
    for (const line of rawBlock.split("\n")) {
      if (!line || line.startsWith(":")) {
        // Ignore empty lines and SSE comment/heartbeat frames
        continue;
      }
      if (line.startsWith("data:")) {
        const value = line.startsWith("data: ") ? line.slice(6) : line.slice(5);
        dataLines.push(value);
      }
    }

    if (dataLines.length > 0) {
      frames.push(dataLines.join("\n"));
    }
  }

  return {
    frames,
    remainder: normalized.slice(searchFrom),
  };
}

function isAbortError(err: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) {
    return true;
  }
  return Boolean(
    err && typeof err === "object" && (err as { name?: string }).name === "AbortError"
  );
}

/**
 * Subscribes to `/api/events` over authenticated `fetch()` + `ReadableStream`.
 * Credentials are transmitted strictly in headers (never query parameters).
 */
export async function subscribeChiefEvents(
  options: SubscribeChiefEventsOptions
): Promise<void> {
  if (options.signal?.aborted) {
    return;
  }

  const fetchImpl = options.fetchFn ?? fetch;
  const headers = buildAuthHeaders(options.auth, {
    Accept: "text/event-stream",
    "Cache-Control": "no-cache",
  });

  let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
  let streamEnded = false;
  let cancelledByAbort = false;

  const onAbort = () => {
    cancelledByAbort = true;
    if (reader) {
      void reader.cancel().catch(() => {
        // Ignore stream cancellation errors on abort
      });
    }
  };

  options.signal?.addEventListener("abort", onAbort, { once: true });

  try {
    const response = await fetchImpl(options.url, {
      method: "GET",
      headers,
      signal: options.signal,
    });

    if (options.signal?.aborted) {
      return;
    }

    if (!response.ok) {
      let errName = response.statusText || "SseConnectionError";
      let errMessage = `SSE request failed with HTTP ${response.status}`;
      let parsedBody: unknown;
      try {
        const text = await response.text();
        if (text) {
          parsedBody = JSON.parse(text);
          if (parsedBody && typeof parsedBody === "object") {
            const bodyObj = parsedBody as Record<string, unknown>;
            if (typeof bodyObj.error === "string") errName = bodyObj.error;
            if (typeof bodyObj.message === "string") errMessage = bodyObj.message;
          }
        }
      } catch (bodyErr) {
        if (isAbortError(bodyErr, options.signal)) {
          return;
        }
        // Ignore non-JSON error body
      }
      throw new ChiefApiError(response.status, errName, errMessage, parsedBody);
    }

    if (!response.body) {
      throw new ChiefApiError(500, "StreamUnavailable", "Response body stream is missing.");
    }

    options.handlers.onOpen?.();

    reader = response.body.getReader();
    const decoder = new TextDecoder("utf-8");
    let buffer = "";

    const dispatchFrames = (frames: string[]) => {
      for (const payload of frames) {
        if (options.signal?.aborted) {
          return;
        }
        let parsed: ChiefServerEvent;
        try {
          parsed = JSON.parse(payload) as ChiefServerEvent;
        } catch (parseErr) {
          options.handlers.onError?.(
            parseErr instanceof Error ? parseErr : new Error(String(parseErr))
          );
          continue;
        }
        options.handlers.onEvent(parsed);
      }
    };

    while (true) {
      if (options.signal?.aborted) {
        return;
      }
      const { value, done } = await reader.read();
      if (options.signal?.aborted) {
        return;
      }
      if (done) {
        streamEnded = true;
        break;
      }
      buffer += decoder.decode(value, { stream: true });
      const { frames, remainder } = extractSseFrames(buffer);
      buffer = remainder;
      dispatchFrames(frames);
    }

    // Flush trailing buffered decoder state and any final frame without a trailing blank line
    buffer += decoder.decode();
    if (buffer.trim()) {
      const { frames } = extractSseFrames(buffer + "\n\n");
      dispatchFrames(frames);
    }
  } catch (err) {
    if (isAbortError(err, options.signal)) {
      return;
    }
    throw err;
  } finally {
    options.signal?.removeEventListener("abort", onAbort);
    if (reader) {
      if (!streamEnded && !cancelledByAbort) {
        try {
          await reader.cancel();
        } catch {
          // Ignore stream cancellation errors during cleanup
        }
      }
      try {
        reader.releaseLock();
      } catch {
        // Ignore lock release errors if stream already closed
      }
    }
  }
}

