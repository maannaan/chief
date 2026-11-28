import type { Mission, MissionDagResponse } from "@chief/types";
import { ChiefApiClient, ChiefApiError } from "./api/client";
import {
  MAX_RECENT_SSE_EVENTS,
  MAX_SSE_RECONNECT_ATTEMPTS,
  classifyAuthError,
  computeReconnectDelayMs,
  createInitialSessionState,
  getCredentialSessionKey,
  sessionReducer,
  shouldClearAuthenticatedData,
  sleepWithAbort,
} from "./state/session";
import {
  buildPlanApprovalPayload,
  classifyApprovalFailure,
  createLatestRequestGuard,
  groupTasksByTopologicalLevels,
  isPlannedMission,
  nextTrustConfirmationState,
  resolveDagForMission,
  resolveEffectiveMission,
} from "./state/missionControl";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) {
    throw new Error(`Assertion failed: ${message}`);
  }
}

function assertEqual<T>(actual: T, expected: T, message: string): void {
  if (actual !== expected) {
    throw new Error(
      `Assertion failed (${message}): expected ${String(expected)}, got ${String(actual)}`
    );
  }
}

async function runStage52Tests() {
  console.log("\n=======================================================");
  console.log("  CHIEF Milestone 4 — Phase 4.4 Stage 5.2 Frontend Tests");
  console.log("  Session State, SSE Backoff, DAG & Approval Controls");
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

  await runTest("sessionReducer transitions static bootstrap, IdP mode, 401 expiry, and 403 allowlist denial", () => {
    let state = createInitialSessionState();
    assertEqual(state.authStatus, "bootstrapping", "initial bootstrapping state");

    // 1. Static bootstrap populates in-memory credentials
    state = sessionReducer(state, {
      type: "BOOTSTRAP_SUCCESS",
      payload: { authMode: "static", token: "static-tok-32" },
    });
    assertEqual(state.authMode, "static", "static mode");
    assertEqual(state.authStatus, "authenticated", "static authenticated");
    assertEqual(state.credentials?.token, "static-tok-32", "in-memory token set");

    // 2. HTTP 401 clears in-memory credentials and stops SSE
    const err401 = classifyAuthError(new ChiefApiError(401, "Unauthorized", "Token expired"));
    assertEqual(err401.kind, "unauthorized_401", "401 classified");
    state = sessionReducer(state, { type: "AUTH_EXPIRED_401", message: err401.message });
    assertEqual(state.authStatus, "expired_401", "expired_401 status");
    assertEqual(state.credentials, null, "401 must clear credentials");
    assertEqual(state.sseStatus, "stopped", "401 must stop SSE");

    // 3. IdP bootstrap awaits operator Bearer token and handles 403 without clearing token
    state = sessionReducer(state, {
      type: "BOOTSTRAP_SUCCESS",
      payload: {
        authMode: "idp",
        tokenBootstrapAvailable: false,
        message: "Static bootstrap disabled in IdP mode.",
      },
    });
    assertEqual(state.authMode, "idp", "idp mode");
    assertEqual(state.authStatus, "awaiting_idp_token", "awaiting_idp_token");
    assertEqual(state.credentials, null, "no credentials in IdP before paste");

    state = sessionReducer(state, { type: "SET_IDP_TOKEN", token: "  eyJ.test.jwt  " });
    assertEqual(state.authStatus, "authenticated", "authenticated after IdP token");
    assertEqual(state.credentials?.mode, "idp", "idp credential mode");
    assertEqual(state.credentials?.token, "eyJ.test.jwt", "trimmed IdP token");

    const err403 = classifyAuthError(new ChiefApiError(403, "Forbidden", "SubjectNotAuthorized"));
    assertEqual(err403.kind, "forbidden_403", "403 classified");
    state = sessionReducer(state, { type: "AUTH_FORBIDDEN_403", message: err403.message });
    assertEqual(state.authStatus, "forbidden_403", "forbidden_403 status");
    assertEqual(state.sseStatus, "stopped", "403 must stop SSE");
    assertEqual(state.credentials?.token, "eyJ.test.jwt", "403 preserves token visibility for explicit clear");

    state = sessionReducer(state, { type: "CLEAR_CREDENTIALS", message: "Cleared" });
    assertEqual(state.authStatus, "awaiting_idp_token", "clear returns IdP mode to awaiting token");
    assertEqual(state.credentials, null, "cleared token removed from memory");
  });

  await runTest("SSE backoff caps cleanly and recent events ring buffer stays bounded", () => {
    assertEqual(computeReconnectDelayMs(0), 1000, "attempt 0 -> 1s");
    assertEqual(computeReconnectDelayMs(1), 2000, "attempt 1 -> 2s");
    assertEqual(computeReconnectDelayMs(2), 4000, "attempt 2 -> 4s");
    assertEqual(computeReconnectDelayMs(10), 15000, "attempt 10 capped at 15s");
    assert(MAX_SSE_RECONNECT_ATTEMPTS >= 3, "bounded max attempts configured");

    let state = createInitialSessionState();
    for (let i = 0; i < MAX_RECENT_SSE_EVENTS + 5; i++) {
      state = sessionReducer(state, {
        type: "SSE_EVENT",
        event: {
          type: "mission_status",
          missionId: `m_${i}`,
          status: "PLANNING",
          timestamp: `2026-11-28T00:00:${String(i).padStart(2, "0")}Z`,
        },
      });
    }
    assertEqual(state.recentEvents.length, MAX_RECENT_SSE_EVENTS, "recentEvents bounded");
    assertEqual(
      state.recentEvents[0].type === "mission_status" ? state.recentEvents[0].missionId : "",
      `m_${MAX_RECENT_SSE_EVENTS + 4}`,
      "newest event retained at head"
    );
  });

  await runTest("DAG topological grouping, planned-mission classification, and approval payload rules", () => {
    const draftEmpty: Mission = {
      id: "m_draft",
      title: "Draft",
      objective: "Obj",
      status: "DRAFT",
      tasks: [],
      createdAt: "2026-11-28T00:00:00Z",
    };
    assertEqual(isPlannedMission(draftEmpty), false, "empty DRAFT is not planned");

    const planned: Mission = {
      ...draftEmpty,
      id: "m_plan",
      status: "PLANNING",
      summary: "Planned summary",
      tasks: [],
    };
    assertEqual(isPlannedMission(planned), true, "PLANNING mission is planned");

    const dag: MissionDagResponse = {
      missionId: "m_plan",
      status: "PLANNING",
      planHash: "a".repeat(64),
      nodeCount: 3,
      edgeCount: 2,
      topologicalLevels: [["t1"], ["t2", "t3"]],
      edges: [
        { from: "t1", to: "t2" },
        { from: "t1", to: "t3" },
      ],
      tasks: [
        {
          id: "t3",
          title: "Review",
          description: "Review",
          agentRole: "reviewer",
          dependencies: ["t1"],
          expectedOutput: "Verified",
        },
        {
          id: "t1",
          title: "Research",
          description: "Research",
          agentRole: "researcher",
          dependencies: [],
          expectedOutput: "Notes",
        },
        {
          id: "t2",
          title: "Build",
          description: "Build",
          agentRole: "engineer",
          dependencies: ["t1"],
          expectedOutput: "Patch",
        },
      ],
    };

    const grouped = groupTasksByTopologicalLevels(dag);
    assertEqual(grouped.length, 2, "2 topological levels");
    assertEqual(grouped[0].tasks[0].id, "t1", "level 0 has t1");
    assertEqual(grouped[1].tasks[0].id, "t2", "level 1 first t2");
    assertEqual(grouped[1].tasks[1].id, "t3", "level 1 second t3");

    const payload = buildPlanApprovalPayload({
      workspaceRoot: "  /repo/project  ",
      executionScope: "read_only",
      expectedPlanHash: dag.planHash,
    });
    assertEqual(payload.workspaceRoot, "/repo/project", "trimmed workspaceRoot");
    assertEqual(payload.executionScope, "read_only", "read_only scope");
    assertEqual(payload.expectedPlanHash, "a".repeat(64), "expectedPlanHash included");
    assert(!("approvedBy" in payload), "must never include approvedBy");

    let missingHashErr: unknown;
    try {
      buildPlanApprovalPayload({
        workspaceRoot: "/repo",
        executionScope: "read_only",
        expectedPlanHash: null,
      });
    } catch (e) {
      missingHashErr = e;
    }
    assert(missingHashErr instanceof Error, "rejects approval without expectedPlanHash");
  });

  await runTest("classifyApprovalFailure separates approved workspaceRoot errors from verification trust errors", () => {
    const rootErr = classifyApprovalFailure(
      new ChiefApiError(
        400,
        "SecurityError",
        "[SecurityBoundaryError] Security violation: Workspace '/tmp/x' is not an approved workspace root."
      )
    );
    assert(rootErr.workspaceRootError !== null, "workspaceRoots error categorized");
    assertEqual(rootErr.verificationTrustError, null, "not categorized as trust error");

    const trustErr = classifyApprovalFailure(
      new ChiefApiError(
        400,
        "SecurityError",
        "[SecurityBoundaryError] Security violation: Workspace '/repo' is not trusted for verification execution. Explicit trust must be granted."
      )
    );
    assert(trustErr.verificationTrustError !== null, "verification trust error categorized");
    assertEqual(trustErr.workspaceRootError, null, "not categorized as workspaceRoots error");

    const hashErr = classifyApprovalFailure(
      new ChiefApiError(
        400,
        "SecurityError",
        "Plan hash mismatch: Expected 'abc' but persisted plan hash is 'def'."
      )
    );
    assert(hashErr.planHashError !== null, "plan hash mismatch categorized");
  });

  await runTest("ChiefApiClient handles Stage 5.2 planHash, DAG, trust, approval, and conversation mission responses", async () => {
    const calls: Array<{ url: string; method: string; body?: string }> = [];
    const expectedHash = "f".repeat(64);

    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      const body = typeof init?.body === "string" ? init.body : undefined;
      calls.push({ url, method: init?.method ?? "GET", body });

      if (url === "/api/missions/plan") {
        return new Response(
          JSON.stringify({
            mission: {
              id: "m_new",
              title: "New Plan",
              objective: "Inspect files",
              status: "PLANNING",
              tasks: [],
              createdAt: "2026-11-28T00:00:00Z",
            },
            plan: { title: "New Plan", objective: "Inspect files", summary: "S", tasks: [] },
            dag: { nodeCount: 1, edgeCount: 0, topologicalLevels: [["t1"]], edges: [] },
            planHash: expectedHash,
          }),
          { status: 201, headers: { "Content-Type": "application/json" } }
        );
      }

      if (url === "/api/missions/m_new/dag") {
        return new Response(
          JSON.stringify({
            missionId: "m_new",
            status: "PLANNING",
            planHash: expectedHash,
            nodeCount: 1,
            edgeCount: 0,
            topologicalLevels: [["t1"]],
            edges: [],
            tasks: [
              {
                id: "t1",
                title: "Inspect",
                description: "Inspect",
                agentRole: "researcher",
                dependencies: [],
                expectedOutput: "Report",
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }

      if (url === "/api/workspaces/trust" && init?.method === "POST") {
        return new Response(
          JSON.stringify({
            status: "TRUSTED",
            canonicalPath: "/repo",
            trustedAt: "2026-11-28T00:00:00Z",
            grantedBy: "human_user",
            warning: "Non-sandbox execution warning",
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }

      if (url === "/api/missions/m_new/approve") {
        return new Response(
          JSON.stringify({
            id: "m_new",
            title: "New Plan",
            objective: "Inspect files",
            status: "PLANNING",
            planHash: expectedHash,
            approvedBy: "idp:alice",
            approvedAt: "2026-11-28T00:01:00Z",
            executionScope: "read_only",
            workspaceRoot: "/repo",
            tasks: [],
            createdAt: "2026-11-28T00:00:00Z",
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }

      if (url === "/api/conversations/c1/messages") {
        return new Response(
          JSON.stringify({
            userMessage: { id: "u1", conversationId: "c1", role: "user", content: "Plan X", createdAt: "2026-11-28T00:00:00Z" },
            assistantMessage: { id: "a1", conversationId: "c1", role: "assistant", content: "Planned", createdAt: "2026-11-28T00:00:01Z" },
            intent: { category: "MISSION_OBJECTIVE", userFacingResponse: "Planned", confidence: 0.9 },
            mission: { id: "m_chat", title: "Chat Plan", objective: "Plan X", status: "PLANNING", tasks: [], createdAt: "2026-11-28T00:00:01Z" },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }

      return new Response(JSON.stringify({ error: "NotFound", message: "Unexpected route" }), { status: 404 });
    };

    const client = new ChiefApiClient({
      fetchFn: mockFetch,
      initialAuth: { mode: "idp", token: "eyJ.alice" },
    });

    const planned = await client.planMission({ objective: "Inspect files" });
    assertEqual(planned.planHash, expectedHash, "planMission returns planHash");
    assertEqual(planned.mission.planHash, undefined, "mission.planHash remains unset before approve");

    const dag = await client.getMissionDag("m_new");
    assertEqual(dag.planHash, expectedHash, "getMissionDag returns matching planHash");

    const trustRes = await client.grantWorkspaceTrust({ workspacePath: "/repo", confirmed: true });
    assertEqual(trustRes.status, "TRUSTED", "workspace trust granted");

    const approved = await client.approveMission("m_new", {
      workspaceRoot: "/repo",
      executionScope: "read_only",
      expectedPlanHash: dag.planHash ?? undefined,
    });
    assertEqual(approved.approvedBy, "idp:alice", "server-bound approvedBy returned");
    assertEqual(approved.planHash, expectedHash, "approved planHash persisted");

    const approveCallBody = JSON.parse(calls.find((c) => c.url === "/api/missions/m_new/approve")?.body ?? "{}");
    assertEqual(approveCallBody.expectedPlanHash, expectedHash, "expectedPlanHash sent in approve request");

    const msgRes = await client.sendMessage("c1", "Plan X");
    assertEqual(msgRes.mission?.id, "m_chat", "SendMessageResponse types expose optional planned mission");
  });

  await runTest("Out-of-order DAG guard, hash ownership, and fallback mission resolution stay consistent", () => {
    const mA: Mission = {
      id: "m_a",
      title: "Mission A",
      objective: "Obj A",
      status: "PLANNING",
      tasks: [],
      createdAt: "2026-11-28T00:00:00Z",
    };
    const mB: Mission = {
      id: "m_b",
      title: "Mission B",
      objective: "Obj B",
      status: "PLANNING",
      tasks: [],
      createdAt: "2026-11-28T00:01:00Z",
    };

    // Fallback mission consistency
    assertEqual(resolveEffectiveMission([], "m_a"), null, "empty list resolves to null");
    assertEqual(resolveEffectiveMission([mA, mB], null)?.id, "m_a", "null selection defaults to first mission");
    assertEqual(resolveEffectiveMission([mA, mB], "stale_missing")?.id, "m_a", "missing ID normalizes to first mission");
    assertEqual(resolveEffectiveMission([mA, mB], "m_b")?.id, "m_b", "valid selection preserved");

    // Hash/DAG ownership check rejects mismatched mission DAG
    const dagA: MissionDagResponse = {
      missionId: "m_a",
      status: "PLANNING",
      planHash: "1".repeat(64),
      nodeCount: 0,
      edgeCount: 0,
      topologicalLevels: [],
      edges: [],
      tasks: [],
    };
    assert(resolveDagForMission(mA, dagA) !== null, "matching DAG accepted for Mission A");
    assertEqual(resolveDagForMission(mB, dagA), null, "Mission A DAG must never render or submit for Mission B");

    // Out-of-order async guard rejects stale Mission A response after switching to Mission B
    const guard = createLatestRequestGuard();
    const seqA = guard.next();
    const seqB = guard.next();
    assertEqual(guard.isCurrent(seqB), true, "latest request seqB is current");
    assertEqual(guard.isCurrent(seqA), false, "superseded request seqA is ignored");
    guard.invalidate();
    assertEqual(guard.isCurrent(seqB), false, "invalidation cancels in-flight response acceptance");
  });

  await runTest("Malformed SSE frame emits warning without switching active stream to reconnecting", () => {
    let state = createInitialSessionState();
    state = sessionReducer(state, {
      type: "BOOTSTRAP_SUCCESS",
      payload: { authMode: "static", token: "tok-32" },
    });
    state = sessionReducer(state, { type: "SSE_OPEN" });
    assertEqual(state.sseStatus, "connected", "SSE connected");

    state = sessionReducer(state, {
      type: "SSE_FRAME_WARNING",
      warning: "Malformed SSE frame ignored: Unexpected token",
    });
    assertEqual(state.sseStatus, "connected", "malformed frame must keep sseStatus connected");
    assertEqual(state.sseError, null, "malformed frame must not overwrite sseError");
    assert(state.sseWarning?.includes("Malformed SSE frame"), "sseWarning populated");

    state = sessionReducer(state, { type: "SSE_OPEN" });
    assertEqual(state.sseWarning, null, "SSE_OPEN clears prior frame warning");
  });

  await runTest("Credential session keys & auth-clearing guard detect token clear, 401 expiry, and IdP token replacement", () => {
    assertEqual(getCredentialSessionKey(null), null, "null credentials -> null key");
    const aliceKey = getCredentialSessionKey({ mode: "idp", token: "eyJ.alice" });
    const bobKey = getCredentialSessionKey({ mode: "idp", token: "eyJ.bob" });
    assert(aliceKey !== bobKey, "different IdP tokens produce distinct session keys");

    assertEqual(shouldClearAuthenticatedData("expired_401", aliceKey, null), true, "401 expiry clears UI data");
    assertEqual(shouldClearAuthenticatedData("awaiting_idp_token", aliceKey, null), true, "token clear clears UI data");
    assertEqual(shouldClearAuthenticatedData("forbidden_403", aliceKey, aliceKey), true, "403 halts and clears UI data");
    assertEqual(shouldClearAuthenticatedData("authenticated", aliceKey, bobKey), true, "token swap clears previous identity UI data before load");
    assertEqual(shouldClearAuthenticatedData("authenticated", aliceKey, aliceKey), false, "same authenticated key retains UI data");
  });

  await runTest("Failed workspace trust grant preserves explicit confirmation checkbox while success resets it", () => {
    assertEqual(nextTrustConfirmationState(true, false), true, "failed grant must preserve checked confirmation");
    assertEqual(nextTrustConfirmationState(true, true), false, "successful grant resets confirmation checkbox");
    assertEqual(nextTrustConfirmationState(false, false), false, "unchecked remains unchecked on failure");
  });

  await runTest("sleepWithAbort clears scheduled timer on abort and removes abort listener on completion", async () => {
    // 1. Normal completion removes abort listener without invoking clearTimeout
    let activeTimers = 0;
    const ac1 = new AbortController();
    let listenerAdded = 0;
    let listenerRemoved = 0;
    const origAdd = ac1.signal.addEventListener.bind(ac1.signal);
    const origRemove = ac1.signal.removeEventListener.bind(ac1.signal);
    ac1.signal.addEventListener = ((...args: Parameters<AbortSignal["addEventListener"]>) => {
      listenerAdded++;
      return origAdd(...args);
    }) as AbortSignal["addEventListener"];
    ac1.signal.removeEventListener = ((...args: Parameters<AbortSignal["removeEventListener"]>) => {
      listenerRemoved++;
      return origRemove(...args);
    }) as AbortSignal["removeEventListener"];

    await sleepWithAbort(
      5,
      ac1.signal,
      ((cb: () => void, ms?: number) => {
        activeTimers++;
        return setTimeout(() => {
          activeTimers--;
          cb();
        }, ms);
      }) as typeof setTimeout,
      ((id: ReturnType<typeof setTimeout>) => {
        activeTimers--;
        clearTimeout(id);
      }) as typeof clearTimeout
    );
    assertEqual(activeTimers, 0, "timer completed cleanly");
    assertEqual(listenerAdded, 1, "one abort listener registered");
    assertEqual(listenerRemoved, 1, "abort listener removed on normal timer completion");

    // 2. Abort clears timer immediately and resolves cleanly
    const ac2 = new AbortController();
    let clearedCount = 0;
    const sleepPromise = sleepWithAbort(
      60_000,
      ac2.signal,
      ((cb: () => void, ms?: number) => setTimeout(cb, ms)) as typeof setTimeout,
      ((id: ReturnType<typeof setTimeout>) => {
        clearedCount++;
        clearTimeout(id);
      }) as typeof clearTimeout
    );
    ac2.abort();
    await sleepPromise;
    assertEqual(clearedCount, 1, "scheduled reconnect timer cleared immediately on abort");
  });

  console.log(`\n=======================================================`);
  console.log(`  PHASE 4.4 STAGE 5.2 TESTS: ${passed}/${total} PASSED`);
  console.log(`=======================================================\n`);
}

runStage52Tests().catch((err) => {
  console.error("Stage 5.2 test suite failed:", err);
  process.exit(1);
});
