import type { ChiefServerEvent } from "@chief/types";
import { ChiefApiClient, ChiefApiError } from "./api/client";
import { extractSseFrames, subscribeChiefEvents } from "./api/sse";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) {
    throw new Error(`Assertion failed: ${message}`);
  }
}

function assertEqual<T>(actual: T, expected: T, message: string): void {
  if (actual !== expected) {
    throw new Error(`Assertion failed (${message}): expected ${String(expected)}, got ${String(actual)}`);
  }
}

interface RecordedCall {
  url: string;
  method: string;
  headers: Record<string, string>;
  body?: string;
}

function normalizeHeaders(input: HeadersInit | undefined): Record<string, string> {
  const result: Record<string, string> = {};
  if (!input) return result;
  const h = new Headers(input);
  h.forEach((value, key) => {
    result[key.toLowerCase()] = value;
  });
  return result;
}

async function runStage51Tests() {
  console.log("\n=======================================================");
  console.log("  CHIEF Milestone 4 — Phase 4.4 Stage 5.1 Frontend Tests");
  console.log("  Auth Bootstrap Contracts, API Client & Authenticated SSE");
  console.log("=======================================================\n");

  let passed = 0;
  let total = 0;

  async function runTest(name: string, fn: () => Promise<void> | void) {
    total++;
    const label = `[TEST ${total}] ${name}... `;
    try {
      await fn();
      console.log(`${label}PASSED`);
      passed++;
    } catch (err) {
      console.log(`${label}FAILED`);
      console.error(err);
      throw err;
    }
  }

  await runTest("bootstrapAuth handles both static token and explicit IdP disabled status", async () => {
    const staticFetch: typeof fetch = async () =>
      new Response(JSON.stringify({ authMode: "static", token: "static-token-32-chars-xxxxxxxxxxxx" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });

    const staticClient = new ChiefApiClient({ fetchFn: staticFetch });
    const staticRes = await staticClient.bootstrapAuth();
    assertEqual(staticRes.authMode, "static", "static authMode");
    if (staticRes.authMode === "static") {
      assertEqual(staticRes.token, "static-token-32-chars-xxxxxxxxxxxx", "static token");
    }

    const idpFetch: typeof fetch = async () =>
      new Response(
        JSON.stringify({
          authMode: "idp",
          tokenBootstrapAvailable: false,
          message: "Static token bootstrap is disabled in IdP mode.",
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );

    const idpClient = new ChiefApiClient({ fetchFn: idpFetch });
    const idpRes = await idpClient.bootstrapAuth();
    assertEqual(idpRes.authMode, "idp", "idp authMode");
    if (idpRes.authMode === "idp") {
      assertEqual(idpRes.tokenBootstrapAvailable, false, "idp tokenBootstrapAvailable");
    }
  });

  await runTest("Static and IdP auth send credentials strictly via headers without spoofing fields", async () => {
    const calls: RecordedCall[] = [];
    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      calls.push({
        url,
        method: init?.method ?? "GET",
        headers: normalizeHeaders(init?.headers),
        body: typeof init?.body === "string" ? init.body : undefined,
      });
      return new Response(JSON.stringify({ id: "mission_1", status: "PLANNING", tasks: [] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    };

    const client = new ChiefApiClient({
      baseUrl: "http://127.0.0.1:3001",
      fetchFn: mockFetch,
    });

    // 1. Static mode uses X-Chief-Auth
    client.setAuth({ mode: "static", token: "my-static-token" });
    await client.approveMission("mission_1", {
      workspaceRoot: "/repo",
      executionScope: "read_only",
      expectedPlanHash: "abc123",
    });

    assertEqual(calls[0].headers["x-chief-auth"], "my-static-token", "static X-Chief-Auth header");
    assertEqual(calls[0].headers["authorization"], undefined, "static mode omits Authorization");
    assert(!calls[0].url.includes("token="), "URL must not carry token query params");
    assert(!calls[0].headers["x-chief-operator"], "must never send X-Chief-Operator");
    assert(!calls[0].headers["x-user-id"], "must never send X-User-Id");
    const approveBody = JSON.parse(calls[0].body ?? "{}");
    assert(!("approvedBy" in approveBody) && !("approved_by" in approveBody), "must never send approvedBy in body");

    // 2. IdP mode uses Authorization: Bearer
    client.setAuth({ mode: "idp", token: "eyJ.jwt.sig" });
    await client.executeMission("mission_1", { workspaceRoot: "/repo" });
    assertEqual(calls[1].headers["authorization"], "Bearer eyJ.jwt.sig", "IdP Bearer header");
    assertEqual(calls[1].headers["x-chief-auth"], undefined, "IdP mode omits X-Chief-Auth");
    assert(!calls[1].url.includes("token="), "URL must not carry token query params");
  });

  await runTest("API errors propagate as ChiefApiError with HTTP status, error code, and message", async () => {
    const errFetch: typeof fetch = async () =>
      new Response(
        JSON.stringify({
          error: "Forbidden",
          message: "HTTP 403 SubjectNotAuthorized: Operator not in allowlist.",
        }),
        { status: 403, headers: { "Content-Type": "application/json" } }
      );

    const client = new ChiefApiClient({
      fetchFn: errFetch,
      initialAuth: { mode: "idp", token: "eyJ.jwt.sig" },
    });

    let caught: unknown;
    try {
      await client.listMissions();
    } catch (err) {
      caught = err;
    }

    assert(caught instanceof ChiefApiError, "Expected ChiefApiError");
    assertEqual(caught.status, 403, "HTTP 403 status");
    assertEqual(caught.error, "Forbidden", "error code");
    assert(caught.message.includes("SubjectNotAuthorized"), "server message preserved");
  });

  await runTest("extractSseFrames handles split chunks, CRLF, heartbeats, and multi-line data frames", () => {
    const chunk1 = ": connected 2026-11-28T00:00:00Z\r\n\r\n: heartbeat\n\ndata: {\"type\":\"mission_status\",";
    const res1 = extractSseFrames(chunk1);
    assertEqual(res1.frames.length, 0, "incomplete frame must wait in remainder");

    const chunk2 = res1.remainder + "\"missionId\":\"m1\",\"status\":\"EXECUTING\",\"timestamp\":\"2026-11-28T00:00:01Z\"}\n\n";
    const res2 = extractSseFrames(chunk2);
    assertEqual(res2.frames.length, 1, "completed frame extracted");
    assertEqual(res2.remainder, "", "remainder cleared");
    const parsed = JSON.parse(res2.frames[0]) as ChiefServerEvent;
    assertEqual(parsed.type, "mission_status", "event type");
    if (parsed.type === "mission_status") {
      assertEqual(parsed.status, "EXECUTING", "mission status");
    }
  });

  await runTest("subscribeChiefEvents sends auth in headers only, streams events, and aborts cleanly", async () => {
    const encoder = new TextEncoder();
    const recordedUrls: string[] = [];
    const recordedHeaders: Record<string, string>[] = [];

    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode(": connected 2026-11-28T00:00:00Z\n\n"));
        controller.enqueue(
          encoder.encode(
            'data: {"type":"mission_status","missionId":"m_1","status":"EXECUTING","timestamp":"2026-11-28T00:00:01Z"}\n\n'
          )
        );
        controller.enqueue(encoder.encode(": heartbeat 2026-11-28T00:00:20Z\n\n"));
        controller.enqueue(
          encoder.encode(
            'data: {"type":"task_status","taskId":"t_1","status":"DONE","timestamp":"2026-11-28T00:00:25Z"}\n\n'
          )
        );
        controller.close();
      },
    });

    const sseFetch: typeof fetch = async (input, init) => {
      recordedUrls.push(typeof input === "string" ? input : input.toString());
      recordedHeaders.push(normalizeHeaders(init?.headers));
      return new Response(stream, {
        status: 200,
        headers: { "Content-Type": "text/event-stream" },
      });
    };

    const client = new ChiefApiClient({
      baseUrl: "http://127.0.0.1:3001",
      fetchFn: sseFetch,
      initialAuth: { mode: "idp", token: "eyJ.sse.jwt" },
    });

    let opened = false;
    const events: ChiefServerEvent[] = [];
    await client.subscribeEvents({
      onOpen: () => {
        opened = true;
      },
      onEvent: (ev) => {
        events.push(ev);
      },
    });

    assert(opened, "onOpen invoked");
    assertEqual(recordedUrls[0], "http://127.0.0.1:3001/api/events", "no token query parameters in SSE URL");
    assertEqual(recordedHeaders[0]["authorization"], "Bearer eyJ.sse.jwt", "Bearer token sent in Authorization header");
    assertEqual(recordedHeaders[0]["accept"], "text/event-stream", "Accept header set");
    assertEqual(events.length, 2, "2 non-heartbeat events parsed");
    assertEqual(events[0].type, "mission_status", "first event mission_status");
    assertEqual(events[1].type, "task_status", "second event task_status");

    const unauthFetch: typeof fetch = async () =>
      new Response(JSON.stringify({ error: "Unauthorized", message: "Missing token" }), {
        status: 401,
        headers: { "Content-Type": "application/json" },
      });

    let sseErr: unknown;
    try {
      await subscribeChiefEvents({
        url: "http://127.0.0.1:3001/api/events",
        auth: null,
        fetchFn: unauthFetch,
        handlers: { onEvent: () => {} },
      });
    } catch (err) {
      sseErr = err;
    }
    assert(sseErr instanceof ChiefApiError && sseErr.status === 401, "401 SSE response throws ChiefApiError");
  });

  await runTest("subscribeChiefEvents resolves cleanly when aborted while fetch is pending", async () => {
    const abortController = new AbortController();
    const hangingFetch: typeof fetch = (_input, init) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          const abortErr = new Error("Aborted");
          abortErr.name = "AbortError";
          reject(abortErr);
        });
      });

    const pending = subscribeChiefEvents({
      url: "http://127.0.0.1:3001/api/events",
      auth: { mode: "static", token: "static-tok" },
      fetchFn: hangingFetch,
      signal: abortController.signal,
      handlers: { onEvent: () => {} },
    });

    abortController.abort();
    await pending;

    // Non-abort fetch failures must still propagate
    const failingFetch: typeof fetch = async () => {
      throw new TypeError("Network unreachable");
    };
    let netErr: unknown;
    try {
      await subscribeChiefEvents({
        url: "http://127.0.0.1:3001/api/events",
        auth: null,
        fetchFn: failingFetch,
        handlers: { onEvent: () => {} },
      });
    } catch (err) {
      netErr = err;
    }
    assert(netErr instanceof TypeError && netErr.message === "Network unreachable", "non-abort error propagates");
  });

  await runTest("subscribeChiefEvents handles abort during reader.read() and cancels reader", async () => {
    const encoder = new TextEncoder();
    const abortController = new AbortController();
    let cancelled = false;
    let firstReadIssued = false;

    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (!firstReadIssued) {
          firstReadIssued = true;
          controller.enqueue(
            encoder.encode(
              'data: {"type":"mission_status","missionId":"m_abort","status":"EXECUTING","timestamp":"2026-11-28T00:00:01Z"}\n\n'
            )
          );
          return;
        }
        // Leave second read pending until abort cancels the reader
      },
      cancel() {
        cancelled = true;
      },
    });

    const sseFetch: typeof fetch = async () =>
      new Response(stream, {
        status: 200,
        headers: { "Content-Type": "text/event-stream" },
      });

    const received: ChiefServerEvent[] = [];
    const subPromise = subscribeChiefEvents({
      url: "http://127.0.0.1:3001/api/events",
      auth: { mode: "static", token: "static-tok" },
      fetchFn: sseFetch,
      signal: abortController.signal,
      handlers: {
        onEvent: (ev) => {
          received.push(ev);
        },
      },
    });

    // Wait until the first event is processed and the second read is blocked
    await new Promise((r) => setTimeout(r, 20));
    abortController.abort();
    await subPromise;

    assertEqual(received.length, 1, "first event delivered before mid-stream abort");
    assert(cancelled, "stream reader must be cancelled when aborted mid-stream");
  });

  await runTest("subscribeChiefEvents routes malformed SSE JSON to onError without aborting stream", async () => {
    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode("data: {not-valid-json\n\n"));
        controller.enqueue(
          encoder.encode(
            'data: {"type":"task_status","taskId":"t_after_bad","status":"DONE","timestamp":"2026-11-28T00:00:02Z"}\n\n'
          )
        );
        controller.close();
      },
    });

    const errors: Error[] = [];
    const events: ChiefServerEvent[] = [];

    await subscribeChiefEvents({
      url: "http://127.0.0.1:3001/api/events",
      auth: { mode: "static", token: "static-tok" },
      fetchFn: async () => new Response(stream, { status: 200 }),
      handlers: {
        onEvent: (ev) => events.push(ev),
        onError: (err) => errors.push(err),
      },
    });

    assertEqual(errors.length, 1, "malformed SSE frame triggers onError");
    assertEqual(events.length, 1, "subsequent valid SSE frame still delivered");
    assertEqual(events[0].type, "task_status", "valid event preserved after parse error");
  });

  await runTest("subscribeChiefEvents flushes trailing SSE frame at EOF without final blank-line delimiter", async () => {
    const encoder = new TextEncoder();
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(
          encoder.encode(
            'data: {"type":"mission_completed","missionId":"m_eof","summary":"Done","artifacts":[],"timestamp":"2026-11-28T00:00:03Z"}'
          )
        );
        controller.close();
      },
      cancel() {
        cancelled = true;
      },
    });

    const events: ChiefServerEvent[] = [];
    await subscribeChiefEvents({
      url: "http://127.0.0.1:3001/api/events",
      auth: { mode: "static", token: "static-tok" },
      fetchFn: async () => new Response(stream, { status: 200 }),
      handlers: {
        onEvent: (ev) => events.push(ev),
      },
    });

    assertEqual(events.length, 1, "trailing EOF frame flushed without \\n\\n delimiter");
    assertEqual(events[0].type, "mission_completed", "EOF event type preserved");
    assert(!cancelled, "normal EOF must not invoke reader.cancel()");
  });

  await runTest("subscribeChiefEvents cancels reader on early exit/callback failure and swallows cancel errors", async () => {
    const encoder = new TextEncoder();
    let cancelCalled = false;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(
          encoder.encode(
            'data: {"type":"mission_status","missionId":"m_throw","status":"EXECUTING","timestamp":"2026-11-28T00:00:04Z"}\n\n'
          )
        );
      },
      cancel() {
        cancelCalled = true;
        return Promise.reject(new Error("stream cancel cleanup failed"));
      },
    });

    let caught: unknown;
    try {
      await subscribeChiefEvents({
        url: "http://127.0.0.1:3001/api/events",
        auth: { mode: "static", token: "static-tok" },
        fetchFn: async () => new Response(stream, { status: 200 }),
        handlers: {
          onEvent: () => {
            throw new Error("handler boom");
          },
        },
      });
    } catch (err) {
      caught = err;
    }

    assert(cancelCalled, "reader.cancel() invoked on callback error");
    assert(caught instanceof Error && caught.message === "handler boom", "original callback error preserved over cleanup failure");
  });

  console.log(`\n=======================================================`);
  console.log(`  PHASE 4.4 STAGE 5.1 TESTS: ${passed}/${total} PASSED`);
  console.log(`=======================================================\n`);
}

runStage51Tests().catch((err) => {
  console.error("Stage 5.1 test suite failed:", err);
  process.exit(1);
});

