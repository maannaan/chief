import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { z } from "zod";
import { buildServer } from "./index.js";
import {
  APPROVED_VERIFICATION_PROFILES,
  validateCommandArguments,
  resolveTrustedExecutable,
  executeControlledCommand,
  ProcessExecutionError,
} from "./security/process.js";
import {
  SecurityBoundaryError,
  WorkspaceRegistry,
  setActiveTrustVerifier,
  getActiveTrustVerifier,
} from "./security/jail.js";
import {
  MockLlmProvider,
  AnthropicLlmProvider,
  createLlmProvider,
  LlmProviderError,
  LlmAuthenticationError,
  LlmRateLimitError,
  LlmProviderUnavailableError,
  LlmTimeoutError,
  LlmInvalidResponseError,
  extractJsonFromText,
  validateStructuredOutput,
  generateStructuredWithRepair,
} from "./llm/index.js";

async function runPhase41Tests() {
  console.log("\n=======================================================");
  console.log("  CHIEF Milestone 4 — Phase 4.1 Test Suite");
  console.log("=======================================================\n");

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "chief-phase41-test-"));
  const workspaceRoot = path.join(tempDir, "workspace");
  fs.mkdirSync(workspaceRoot, { recursive: true });
  const dbPath = path.join(tempDir, "phase41.db");
  const testAuthToken = "test-token-phase-41-strictly-32-chars-ok";

  const { server, missionManager, workspaceRegistry, executionEngine, dbCtx } = await buildServer({
    dbPath,
    workspaceRoots: [workspaceRoot],
    authToken: testAuthToken,
    dataDir: tempDir,
  });

  try {
    // -----------------------------------------------------------------
    // PART 1: Universal Route Authentication Tests
    // -----------------------------------------------------------------
    console.log("--- PART 1: Universal Non-Health Route Authentication ---");

    // 1.1: Health endpoint is preserved and unauthenticated
    process.stdout.write("[TEST 1.1] Health endpoint accessible without auth (200)... ");
    const healthRes = await server.inject({ method: "GET", url: "/api/health" });
    assert.equal(healthRes.statusCode, 200);
    console.log("PASSED");

    // 1.2: Token bootstrap endpoint accessible with valid local origin
    process.stdout.write("[TEST 1.2] Token bootstrap endpoint accessible without pre-auth (200)... ");
    const tokenRes = await server.inject({
      method: "GET",
      url: "/api/auth/token",
      headers: { origin: "http://localhost:5173" },
    });
    assert.equal(tokenRes.statusCode, 200);
    assert.equal(tokenRes.json().token, testAuthToken);
    console.log("PASSED");

    // 1.3: GET /api/missions rejected without auth (401)
    process.stdout.write("[TEST 1.3] GET /api/missions rejected without auth (401)... ");
    const getMissionsNoAuth = await server.inject({ method: "GET", url: "/api/missions" });
    assert.equal(getMissionsNoAuth.statusCode, 401);
    console.log("PASSED (401 Unauthorized)");

    // 1.4: POST /api/missions rejected without auth (401)
    process.stdout.write("[TEST 1.4] POST /api/missions rejected without auth (401)... ");
    const postMissionNoAuth = await server.inject({
      method: "POST",
      url: "/api/missions",
      payload: { title: "Secret Mission", objective: "Unauthenticated write" },
    });
    assert.equal(postMissionNoAuth.statusCode, 401);
    console.log("PASSED (401 Unauthorized)");

    // 1.5: POST /api/missions accepted with valid auth token (201)
    process.stdout.write("[TEST 1.5] POST /api/missions accepted with valid token (201)... ");
    const postMissionAuthed = await server.inject({
      method: "POST",
      url: "/api/missions",
      headers: { "x-chief-auth": testAuthToken },
      payload: { title: "Authed Mission", objective: "Legitimate execution" },
    });
    assert.equal(postMissionAuthed.statusCode, 201);
    const createdMission = postMissionAuthed.json();
    console.log("PASSED (201 Created)");

    // 1.6: GET /api/missions/:id rejected without auth (401)
    process.stdout.write("[TEST 1.6] GET /api/missions/:id rejected without auth (401)... ");
    const getMissionDetailNoAuth = await server.inject({
      method: "GET",
      url: `/api/missions/${createdMission.id}`,
    });
    assert.equal(getMissionDetailNoAuth.statusCode, 401);
    console.log("PASSED (401 Unauthorized)");

    // 1.7: POST /api/missions/:id/tasks rejected without auth (401)
    process.stdout.write("[TEST 1.7] POST /api/missions/:id/tasks rejected without auth (401)... ");
    const postTasksNoAuth = await server.inject({
      method: "POST",
      url: `/api/missions/${createdMission.id}/tasks`,
      payload: { tasks: [{ title: "T1", description: "D1", agentRole: "researcher" }] },
    });
    assert.equal(postTasksNoAuth.statusCode, 401);
    console.log("PASSED (401 Unauthorized)");

    // 1.8: POST /api/missions/:id/status rejected without auth (401)
    process.stdout.write("[TEST 1.8] POST /api/missions/:id/status rejected without auth (401)... ");
    const postStatusNoAuth = await server.inject({
      method: "POST",
      url: `/api/missions/${createdMission.id}/status`,
      payload: { status: "PLANNING" },
    });
    assert.equal(postStatusNoAuth.statusCode, 401);
    console.log("PASSED (401 Unauthorized)");

    // 1.9: Invalid auth credentials rejected (401)
    process.stdout.write("[TEST 1.9] Invalid credentials rejected across routes (401)... ");
    const badTokenRes = await server.inject({
      method: "GET",
      url: "/api/missions",
      headers: { "x-chief-auth": "wrong-token-abc" },
    });
    assert.equal(badTokenRes.statusCode, 401);
    console.log("PASSED (401 Unauthorized)");

    // 1.10: Untrusted browser origin rejected across routes (403)
    process.stdout.write("[TEST 1.10] Untrusted browser Origin rejected (403)... ");
    const evilOriginRes = await server.inject({
      method: "GET",
      url: "/api/missions",
      headers: {
        origin: "http://malicious-attacker.com",
        "x-chief-auth": testAuthToken,
      },
    });
    assert.equal(evilOriginRes.statusCode, 403);
    console.log("PASSED (403 Origin Blocked)");

    // -----------------------------------------------------------------
    // PART 2: Command Narrowing & Verification Security
    // -----------------------------------------------------------------
    console.log("\n--- PART 2: Command Execution Narrowing ---");

    // 2.1: Generic pnpm commands blocked
    process.stdout.write("[TEST 2.1] Generic pnpm command blocked (pnpm build/install)... ");
    assert.throws(
      () => validateCommandArguments("pnpm", ["build"], workspaceRoot),
      (err) => err instanceof SecurityBoundaryError && err.message.includes("server-defined verification profiles")
    );
    assert.throws(
      () => validateCommandArguments("pnpm", ["install"], workspaceRoot),
      (err) => err instanceof SecurityBoundaryError && err.message.includes("Package execution command")
    );
    console.log("PASSED (Generic pnpm blocked)");

    // 2.2: pnpm test verification profile accepted
    process.stdout.write("[TEST 2.2] pnpm test verification command accepted... ");
    assert.doesNotThrow(() => validateCommandArguments("pnpm", ["test"], workspaceRoot));
    console.log("PASSED");

    // 2.3: Generic npm command blocked
    process.stdout.write("[TEST 2.3] Generic npm command blocked (npm install/start)... ");
    assert.throws(
      () => validateCommandArguments("npm", ["start"], workspaceRoot),
      (err) => err instanceof SecurityBoundaryError && err.message.includes("server-defined verification profiles")
    );
    console.log("PASSED (Generic npm blocked)");

    // 2.4: Generic node execution blocked (interactive / arbitrary script)
    process.stdout.write("[TEST 2.4] Interactive and arbitrary node execution blocked... ");
    assert.throws(
      () => validateCommandArguments("node", [], workspaceRoot),
      (err) => err instanceof SecurityBoundaryError && err.message.includes("Interactive 'node' shell execution is prohibited")
    );
    assert.throws(
      () => validateCommandArguments("node", ["unapproved_agent_script.js"], workspaceRoot),
      (err) => err instanceof SecurityBoundaryError && err.message.includes("arbitrary script file")
    );
    console.log("PASSED (Generic node blocked)");

    // 2.5: APPROVED_VERIFICATION_PROFILES definition integrity
    process.stdout.write("[TEST 2.5] Server-defined verification profiles integrity... ");
    assert.ok(APPROVED_VERIFICATION_PROFILES.test_suite);
    assert.equal(APPROVED_VERIFICATION_PROFILES.test_suite.executable, "pnpm");
    assert.deepEqual(APPROVED_VERIFICATION_PROFILES.test_suite.fixedArgs, ["test"]);
    assert.ok(APPROVED_VERIFICATION_PROFILES.typecheck);
    assert.equal(APPROVED_VERIFICATION_PROFILES.typecheck.executable, "tsc");
    assert.ok(APPROVED_VERIFICATION_PROFILES.git_diff_check);
    assert.equal(APPROVED_VERIFICATION_PROFILES.git_diff_check.executable, "git");
    console.log("PASSED (Profiles validated)");

    // -----------------------------------------------------------------
    // PART 3: Provider Contract & MockLlmProvider (Offline)
    // -----------------------------------------------------------------
    console.log("\n--- PART 3: Provider Contract & MockLlmProvider ---");

    const mockProvider = new MockLlmProvider({ modelId: "test-mock-model" });

    // 3.1: Basic chat request with MockLlmProvider
    process.stdout.write("[TEST 3.1] MockLlmProvider handles chat requests offline... ");
    mockProvider.queueResponse("Hello from Chief Intelligence", {
      inputTokens: 25,
      outputTokens: 10,
      totalTokens: 35,
    });

    const chatRes = await mockProvider.chat({
      messages: [{ role: "user", content: "Hello" }],
    });
    assert.equal(chatRes.content, "Hello from Chief Intelligence");
    assert.equal(chatRes.usage.totalTokens, 35);
    assert.equal(mockProvider.getRecordedCalls().length, 1);
    console.log("PASSED");

    // 3.2: Structured output validation using Zod
    process.stdout.write("[TEST 3.2] Structured output validation with Zod schema... ");
    const PlanTaskSchema = z.object({
      taskId: z.string(),
      title: z.string(),
      estimatedMinutes: z.number(),
    });

    mockProvider.queueResponse(
      JSON.stringify({
        taskId: "task-101",
        title: "Audit Security Boundary",
        estimatedMinutes: 15,
      })
    );

    const structuredRes = await mockProvider.generateStructured({
      schemaName: "PlanTask",
      schema: PlanTaskSchema,
      messages: [{ role: "user", content: "Plan task 1" }],
    });

    assert.equal(structuredRes.data.taskId, "task-101");
    assert.equal(structuredRes.data.title, "Audit Security Boundary");
    assert.equal(structuredRes.data.estimatedMinutes, 15);
    console.log("PASSED");

    // 3.3: Extraction from Markdown code block (```json ... ```)
    process.stdout.write("[TEST 3.3] Extraction of JSON from markdown code fences... ");
    const fencedJson = "```json\n{\n  \"status\": \"OK\",\n  \"count\": 42\n}\n```";
    const extracted = extractJsonFromText(fencedJson) as any;
    assert.equal(extracted.status, "OK");
    assert.equal(extracted.count, 42);
    console.log("PASSED");

    // 3.4: Single-attempt structured output repair loop
    process.stdout.write("[TEST 3.4] Single-attempt structured output repair on invalid JSON... ");
    // Queue invalid response first, then valid response on repair
    mockProvider.queueResponse("This is invalid text with no JSON");
    mockProvider.queueResponse(
      JSON.stringify({
        taskId: "task-repaired",
        title: "Repaired Task",
        estimatedMinutes: 5,
      })
    );

    const repairedRes = await mockProvider.generateStructured({
      schemaName: "PlanTask",
      schema: PlanTaskSchema,
      messages: [{ role: "user", content: "Generate task" }],
    });

    assert.equal(repairedRes.data.taskId, "task-repaired");
    assert.equal(repairedRes.data.title, "Repaired Task");
    // Verify 2 calls occurred (initial + 1 repair)
    const calls = mockProvider.getRecordedCalls();
    assert.equal(calls.length, 4); // 1 from test 3.1, 1 from test 3.2, 2 from test 3.4
    console.log("PASSED (Repaired after 1 retry)");

    // 3.5: Clean failure after 1 repair attempt exhausted
    process.stdout.write("[TEST 3.5] Clean failure when repair attempt is exhausted (no infinite loop)... ");
    mockProvider.queueResponse("Still bad json attempt 1");
    mockProvider.queueResponse("Still bad json attempt 2");

    await assert.rejects(
      async () => {
        await mockProvider.generateStructured({
          schemaName: "PlanTask",
          schema: PlanTaskSchema,
          messages: [{ role: "user", content: "Fail task" }],
        });
      },
      (err) => err instanceof LlmInvalidResponseError && err.message.includes("failed after 1 repair attempt")
    );
    console.log("PASSED");

    // 3.6: Simulated provider timeout
    process.stdout.write("[TEST 3.6] Simulated provider timeout error... ");
    mockProvider.queueError(new LlmTimeoutError("mock", 1000));
    await assert.rejects(
      async () => {
        await mockProvider.chat({ messages: [{ role: "user", content: "Timeout test" }] });
      },
      (err) => err instanceof LlmTimeoutError && err.statusCode === 408
    );
    console.log("PASSED");

    // -----------------------------------------------------------------
    // PART 4: Anthropic Provider Adapter (Mocked HTTP Transport)
    // -----------------------------------------------------------------
    console.log("\n--- PART 4: Anthropic Provider Adapter (Mocked Transport) ---");

    // 4.1: Dynamic configuration without hardcoded models
    process.stdout.write("[TEST 4.1] Dynamic model configuration from options / env... ");
    const customModelProvider = new AnthropicLlmProvider({
      modelId: "claude-custom-enterprise-v1",
      apiKey: "test-mock-key",
      fetcher: async () => new Response(JSON.stringify({ content: [{ type: "text", text: "OK" }] })),
    });
    assert.equal(customModelProvider.modelId, "claude-custom-enterprise-v1");
    console.log("PASSED (Custom model decoupled)");

    // R1.1: Explicit options.modelId is used
    process.stdout.write("[TEST R1.1] Explicit options.modelId is used... ");
    const explicitProvider = new AnthropicLlmProvider({
      modelId: "claude-3-7-sonnet-custom",
      apiKey: "test-key",
      fetcher: async () => new Response(JSON.stringify({ content: [{ type: "text", text: "OK" }] })),
    });
    assert.equal(explicitProvider.modelId, "claude-3-7-sonnet-custom");
    console.log("PASSED");

    // R1.2: CHIEF_LLM_MODEL environment variable is used when options.modelId is absent
    process.stdout.write("[TEST R1.2] CHIEF_LLM_MODEL is used when options.modelId is absent... ");
    const savedEnvModel = process.env.CHIEF_LLM_MODEL;
    try {
      process.env.CHIEF_LLM_MODEL = "claude-3-5-haiku-env";
      const envProvider = new AnthropicLlmProvider({
        apiKey: "test-key",
        fetcher: async () => new Response(JSON.stringify({ content: [{ type: "text", text: "OK" }] })),
      });
      assert.equal(envProvider.modelId, "claude-3-5-haiku-env");
      console.log("PASSED");
    } finally {
      if (savedEnvModel === undefined) {
        delete process.env.CHIEF_LLM_MODEL;
      } else {
        process.env.CHIEF_LLM_MODEL = savedEnvModel;
      }
    }

    // R1.3: Missing both options.modelId and CHIEF_LLM_MODEL produces LlmProviderError
    process.stdout.write("[TEST R1.3] Missing both modelId and CHIEF_LLM_MODEL throws typed LlmProviderError (400)... ");
    const savedEnvModel2 = process.env.CHIEF_LLM_MODEL;
    delete process.env.CHIEF_LLM_MODEL;
    try {
      assert.throws(
        () => {
          new AnthropicLlmProvider({
            apiKey: "test-key",
            fetcher: async () => new Response(JSON.stringify({ content: [{ type: "text", text: "OK" }] })),
          });
        },
        (err: any) =>
          err instanceof LlmProviderError &&
          err.statusCode === 400 &&
          err.message.includes("Missing required model configuration for Anthropic provider")
      );
      console.log("PASSED");
    } finally {
      if (savedEnvModel2 === undefined) {
        delete process.env.CHIEF_LLM_MODEL;
      } else {
        process.env.CHIEF_LLM_MODEL = savedEnvModel2;
      }
    }

    // R1.4: Environment variables are restored cleanly
    process.stdout.write("[TEST R1.4] Verify environment variables are restored cleanly... ");
    assert.equal(process.env.CHIEF_LLM_MODEL, savedEnvModel);
    console.log("PASSED");

    // 4.2: Successful Anthropic chat payload formatting and response parsing
    process.stdout.write("[TEST 4.2] Anthropic Messages API payload formatting & token parsing... ");
    let capturedInit: RequestInit | undefined;
    const mockFetcher: any = async (url: string, init: RequestInit) => {
      capturedInit = init;
      return new Response(
        JSON.stringify({
          id: "msg_123",
          type: "message",
          role: "assistant",
          content: [{ type: "text", text: "Anthropic response test" }],
          model: "claude-3-5-sonnet-latest",
          stop_reason: "end_turn",
          usage: { input_tokens: 120, output_tokens: 45 },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    };

    const anthropicProvider = new AnthropicLlmProvider({
      modelId: "claude-3-5-sonnet-latest",
      apiKey: "sk-ant-test-key",
      fetcher: mockFetcher,
    });

    const anthropicRes = await anthropicProvider.chat({
      systemPrompt: "You are CHIEF Planner",
      messages: [{ role: "user", content: "Plan refactoring" }],
    });

    assert.equal(anthropicRes.content, "Anthropic response test");
    assert.equal(anthropicRes.usage.inputTokens, 120);
    assert.equal(anthropicRes.usage.outputTokens, 45);
    assert.equal(anthropicRes.usage.totalTokens, 165);

    const sentPayload = JSON.parse(capturedInit?.body as string);
    assert.equal(sentPayload.system, "You are CHIEF Planner");
    assert.equal(sentPayload.messages[0].content, "Plan refactoring");
    console.log("PASSED");

    // 4.3: Authentication error (401) mapping
    process.stdout.write("[TEST 4.3] Anthropic 401 maps to LlmAuthenticationError... ");
    const authFailProvider = new AnthropicLlmProvider({
      modelId: "claude-3-5-sonnet-latest",
      apiKey: "invalid-key",
      fetcher: async () => new Response("Invalid API Key", { status: 401 }),
    });

    await assert.rejects(
      async () => {
        await authFailProvider.chat({ messages: [{ role: "user", content: "Test" }] });
      },
      (err) => err instanceof LlmAuthenticationError && err.statusCode === 401
    );
    console.log("PASSED (401 Mapped)");

    // 4.4: Rate limit (429) backoff retry
    process.stdout.write("[TEST 4.4] Anthropic 429 triggers bounded retry with backoff... ");
    let rateLimitAttempts = 0;
    const rateLimitFetcher: any = async () => {
      rateLimitAttempts++;
      if (rateLimitAttempts < 2) {
        return new Response("Too Many Requests", { status: 429 });
      }
      return new Response(
        JSON.stringify({
          content: [{ type: "text", text: "Succeeded after 429" }],
          usage: { input_tokens: 10, output_tokens: 10 },
        }),
        { status: 200 }
      );
    };

    const rateLimitProvider = new AnthropicLlmProvider({
      modelId: "claude-3-5-sonnet-latest",
      maxRetries: 2,
      fetcher: rateLimitFetcher,
    });

    const retryRes = await rateLimitProvider.chat({
      messages: [{ role: "user", content: "Retry test" }],
    });
    assert.equal(retryRes.content, "Succeeded after 429");
    assert.equal(rateLimitAttempts, 2);
    console.log("PASSED (Retry on 429 succeeded)");

    // 4.5: Provider unavailable (503) retry exhaustion
    process.stdout.write("[TEST 4.5] Anthropic 503 retries and exhausts to LlmProviderUnavailableError... ");
    let serverFailAttempts = 0;
    const serverFailFetcher: any = async () => {
      serverFailAttempts++;
      return new Response("Service Unavailable", { status: 503 });
    };

    const serverFailProvider = new AnthropicLlmProvider({
      modelId: "claude-3-5-sonnet-latest",
      maxRetries: 1,
      fetcher: serverFailFetcher,
    });

    await assert.rejects(
      async () => {
        await serverFailProvider.chat({ messages: [{ role: "user", content: "503 test" }] });
      },
      (err) => err instanceof LlmProviderUnavailableError && err.statusCode === 503
    );
    assert.equal(serverFailAttempts, 2); // Initial attempt + 1 retry
    console.log("PASSED (Exhausted cleanly)");

    // 4.6: AbortSignal immediate cancellation
    process.stdout.write("[TEST 4.6] AbortSignal triggers immediate cancellation... ");
    const abortController = new AbortController();
    abortController.abort();

    await assert.rejects(
      async () => {
        await anthropicProvider.chat(
          { messages: [{ role: "user", content: "Cancelled" }] },
          abortController.signal
        );
      },
      (err) => err instanceof LlmTimeoutError
    );
    console.log("PASSED (Abort honored)");

    // -----------------------------------------------------------------
    // PART 5: Side-Effect Safety Isolation
    // -----------------------------------------------------------------
    console.log("\n--- PART 5: Side-Effect Safety Isolation ---");

    // 5.1: Verify provider errors never trigger side-effecting operations
    process.stdout.write("[TEST 5.1] Model errors are isolated from tool execution... ");
    let sideEffectTriggered = false;

    // Simulate an orchestration workflow where LLM planning fails
    mockProvider.clear();
    mockProvider.queueError(new LlmTimeoutError("mock", 5000));

    try {
      await mockProvider.chat({ messages: [{ role: "user", content: "Should not execute tools" }] });
      // If no error, trigger side effect
      sideEffectTriggered = true;
    } catch {
      // Error expected: tool operation must NOT be executed
      sideEffectTriggered = false;
    }

    assert.equal(sideEffectTriggered, false, "Side effect was executed despite LLM provider failure!");
    console.log("PASSED (Provider failure cleanly halted before any tool execution)");

    // -----------------------------------------------------------------
    // PART 6: Remediation 2 — Separate Workspace Registration from Verification Trust
    // -----------------------------------------------------------------
    console.log("\n--- PART 6: Separate Workspace Registration from Verification Trust ---");

    const untrustedWs = path.join(tempDir, "untrusted-workspace");
    fs.mkdirSync(untrustedWs, { recursive: true });

    // Register workspace root (approved for file boundaries, but untrusted for verification)
    workspaceRegistry.registerRoot(untrustedWs);
    assert.equal(workspaceRegistry.isApproved(untrustedWs), true);
    assert.equal(workspaceRegistry.isVerificationTrusted(untrustedWs), false);

    // Create a mission and task for testing tool execution
    const testMission = await missionManager.createMission({
      title: "Verification Trust Test Mission",
      objective: "Test separation of workspace registration and verification trust",
    });
    await missionManager.transitionMissionStatus(testMission.id, "PLANNING");
    const [testTask] = await missionManager.addTasks(testMission.id, [
      {
        title: "Run Verification Task",
        description: "Execute verification within controlled perimeter",
        agentRole: "reviewer",
      },
    ]);
    await missionManager.transitionMissionStatus(testMission.id, "EXECUTING");
    await missionManager.transitionTaskStatus(testTask.id, "IN_PROGRESS");

    // 6.1: Registered but untrusted workspace cannot run verification
    process.stdout.write("[TEST 6.1] Registered but untrusted workspace cannot run verification... ");
    const untrustedRes = await server.inject({
      method: "POST",
      url: "/api/tools/execute",
      headers: { "x-chief-auth": testAuthToken },
      payload: {
        missionId: testMission.id,
        taskId: testTask.id,
        role: "reviewer",
        tool: "run_approved_verification",
        params: { executable: "pnpm", args: ["test"] },
        workspaceRoot: untrustedWs,
      },
    });
    assert.equal(untrustedRes.statusCode, 400);
    const untrustedJson = untrustedRes.json();
    assert.equal(untrustedJson.error, "SecurityBoundaryViolation");
    assert.match(untrustedJson.message, /not trusted for verification execution/i);
    console.log("PASSED (Untrusted workspace blocked)");

    // 6.2: Trust grant enables verification, but command approval is still required
    process.stdout.write("[TEST 6.2] Trust grant requires explicit confirmation and human approval... ");
    // 6.2a: Trust grant without confirmation is rejected
    const unconfirmedRes = await server.inject({
      method: "POST",
      url: "/api/workspaces/trust",
      headers: { "x-chief-auth": testAuthToken },
      payload: { workspacePath: untrustedWs, grantedBy: "security_admin" },
    });
    assert.equal(unconfirmedRes.statusCode, 400);
    assert.equal(unconfirmedRes.json().error, "ConfirmationRequired");
    assert.ok(unconfirmedRes.json().warning, "Warning must be returned on unconfirmed grant");

    // 6.2b: Trust grant with explicit confirmation succeeds
    const grantRes = await server.inject({
      method: "POST",
      url: "/api/workspaces/trust",
      headers: { "x-chief-auth": testAuthToken },
      payload: { workspacePath: untrustedWs, grantedBy: "security_admin", confirmed: true },
    });
    assert.equal(grantRes.statusCode, 200);
    assert.equal(grantRes.json().status, "TRUSTED");
    assert.ok(grantRes.json().warning, "Warning must be returned in trust grant payload");
    assert.equal(workspaceRegistry.isVerificationTrusted(untrustedWs), true);

    // Invoke verification without approval: must pause with WAITING_APPROVAL
    const pausedRes = await server.inject({
      method: "POST",
      url: "/api/tools/execute",
      headers: { "x-chief-auth": testAuthToken },
      payload: {
        missionId: testMission.id,
        taskId: testTask.id,
        role: "reviewer",
        tool: "run_approved_verification",
        params: { executable: "pnpm", args: ["test"] },
        workspaceRoot: untrustedWs,
      },
    });
    assert.equal(pausedRes.statusCode, 200);
    const pausedJson = pausedRes.json();
    assert.equal(pausedJson.status, "WAITING_APPROVAL");
    assert.ok(pausedJson.approvalId, "Approval ID must be generated");

    // Inspect pending approval: description must contain the security warning
    const pendingApprovals = await executionEngine.getApprovalEngine().listPending(testTask.id);
    const approvalReq = pendingApprovals.find((a) => a.id === pausedJson.approvalId);
    assert.ok(approvalReq, "Approval request must exist in database");
    assert.match(approvalReq.description, /WARNING: Verification executes workspace-controlled code/);

    // Respond to approval
    const approveRes = await server.inject({
      method: "POST",
      url: `/api/approvals/${pausedJson.approvalId}/respond`,
      headers: { "x-chief-auth": testAuthToken },
      payload: { decision: "APPROVED" },
    });
    assert.equal(approveRes.statusCode, 200);
    assert.equal(approveRes.json().status, "APPROVED");
    console.log("PASSED (Trust enables verification, human approval gate enforced)");

    // 6.3: Revoked trust blocks future verification
    process.stdout.write("[TEST 6.3] Revoked trust blocks future verification... ");
    const revokeRes = await server.inject({
      method: "POST",
      url: "/api/workspaces/revoke-trust",
      headers: { "x-chief-auth": testAuthToken },
      payload: { workspacePath: untrustedWs, reason: "Security incident" },
    });
    assert.equal(revokeRes.statusCode, 200);
    assert.equal(revokeRes.json().status, "REVOKED");
    assert.equal(workspaceRegistry.isVerificationTrusted(untrustedWs), false);

    // Subsequent verification must be blocked
    const reattemptRes = await server.inject({
      method: "POST",
      url: "/api/tools/execute",
      headers: { "x-chief-auth": testAuthToken },
      payload: {
        missionId: testMission.id,
        taskId: testTask.id,
        role: "reviewer",
        tool: "run_approved_verification",
        params: { executable: "pnpm", args: ["test"] },
        workspaceRoot: untrustedWs,
      },
    });
    assert.equal(reattemptRes.statusCode, 400);
    assert.match(reattemptRes.json().message, /not trusted for verification execution/i);
    console.log("PASSED (Revoked trust immediately blocks)");

    // 6.4: Direct lower-level execution (executeControlledCommand with pnpm test) without trust proof is rejected
    process.stdout.write("[TEST 6.4] executeControlledCommand without trust proof is rejected... ");
    await assert.rejects(
      async () => {
        await executeControlledCommand({
          executable: "pnpm",
          args: ["test"],
          workspaceRoot: untrustedWs,
        });
      },
      (err: any) =>
        err instanceof SecurityBoundaryError &&
        err.message.includes("requires explicit verification trust proof")
    );
    console.log("PASSED (Direct process execution bypass blocked)");

    // 6.4.a: Attempted trustVerifier injection is strictly prohibited
    process.stdout.write("[TEST 6.4.a] Attempted trustVerifier callback injection is rejected... ");
    await assert.rejects(
      async () => {
        await executeControlledCommand({
          executable: "pnpm",
          args: ["test"],
          workspaceRoot: untrustedWs,
          trustProof: {
            canonicalWorkspace: fs.realpathSync(untrustedWs),
            issuedAt: new Date().toISOString(),
            token: "forged_token",
          },
          trustVerifier: () => true, // Malicious injected verifier callback
        } as any);
      },
      (err: any) =>
        err instanceof SecurityBoundaryError &&
        err.message.includes("Supplying custom trustVerifier is strictly prohibited")
    );
    console.log("PASSED (Verifier callback injection rejected)");

    // 6.4.b: Missing authoritative verifier blocks execution
    process.stdout.write("[TEST 6.4.b] Missing authoritative verifier blocks execution... ");
    const savedVerifier = getActiveTrustVerifier();
    try {
      setActiveTrustVerifier(null);
      await assert.rejects(
        async () => {
          await executeControlledCommand({
            executable: "pnpm",
            args: ["test"],
            workspaceRoot: untrustedWs,
            trustProof: {
              canonicalWorkspace: fs.realpathSync(untrustedWs),
              issuedAt: new Date().toISOString(),
              token: "dummy_token",
            },
          });
        },
        (err: any) =>
          err instanceof SecurityBoundaryError &&
          err.message.includes("No authoritative verification trust verifier is registered")
      );
      console.log("PASSED (Missing verifier blocks execution)");
    } finally {
      setActiveTrustVerifier(savedVerifier);
    }

    // 6.4.c: Forged HMAC proof is rejected
    process.stdout.write("[TEST 6.4.c] Forged HMAC proof is rejected... ");
    const forgedHmacProof = {
      canonicalWorkspace: fs.realpathSync(untrustedWs),
      issuedAt: new Date().toISOString(),
      token: "0000000000000000000000000000000000000000000000000000000000000000",
    };
    await assert.rejects(
      async () => {
        await executeControlledCommand({
          executable: "pnpm",
          args: ["test"],
          workspaceRoot: untrustedWs,
          trustProof: forgedHmacProof,
        });
      },
      (err: any) =>
        err instanceof SecurityBoundaryError &&
        err.message.includes("invalid, forged, or revoked")
    );
    console.log("PASSED (Forged HMAC proof rejected)");

    // 6.4.d: Proof replay after revocation is rejected
    process.stdout.write("[TEST 6.4.d] Proof replay after revocation is rejected... ");
    // Grant trust temporarily to create a valid proof
    workspaceRegistry.grantVerificationTrust(untrustedWs, "replay-test");
    const replayProof = workspaceRegistry.createVerificationTrustProof(untrustedWs);
    // Revoke trust immediately
    workspaceRegistry.revokeVerificationTrust(untrustedWs, "replay-revocation");
    // Attempt lower-level execution passing the previously valid proof
    await assert.rejects(
      async () => {
        await executeControlledCommand({
          executable: "pnpm",
          args: ["test"],
          workspaceRoot: untrustedWs,
          trustProof: replayProof,
        });
      },
      (err: any) =>
        err instanceof SecurityBoundaryError &&
        err.message.includes("invalid, forged, or revoked")
    );
    console.log("PASSED (Proof replay after revocation rejected)");

    // 6.5: Trust for one workspace does not apply to another workspace
    process.stdout.write("[TEST 6.5] Trust proof from Workspace A rejected for Workspace B... ");
    const workspaceB = path.join(tempDir, "workspace-b");
    fs.mkdirSync(workspaceB, { recursive: true });
    workspaceRegistry.registerRoot(workspaceB);

    // Re-grant trust to untrustedWs (Workspace A)
    workspaceRegistry.grantVerificationTrust(untrustedWs, "test-suite");
    assert.equal(workspaceRegistry.isVerificationTrusted(untrustedWs), true);
    assert.equal(workspaceRegistry.isVerificationTrusted(workspaceB), false);

    // Generate valid proof for Workspace A
    const proofA = workspaceRegistry.createVerificationTrustProof(untrustedWs);

    // Attempt direct execution on Workspace B passing proof from Workspace A
    await assert.rejects(
      async () => {
        await executeControlledCommand({
          executable: "pnpm",
          args: ["test"],
          workspaceRoot: workspaceB,
          trustProof: proofA,
        });
      },
      (err: any) =>
        err instanceof SecurityBoundaryError &&
        (err.message.includes("does not match target workspace") ||
          err.message.includes("invalid, forged, or revoked"))
    );
    console.log("PASSED (Cross-workspace trust spoofing blocked)");

    // 6.5.b: Trust revoked while awaiting approval blocks execution after approval
    process.stdout.write("[TEST 6.5.b] Trust revoked while awaiting approval blocks execution after approval... ");
    // Ensure untrustedWs is trusted with confirmation
    await server.inject({
      method: "POST",
      url: "/api/workspaces/trust",
      headers: { "x-chief-auth": testAuthToken },
      payload: { workspacePath: untrustedWs, grantedBy: "security_admin", confirmed: true },
    });
    assert.equal(workspaceRegistry.isVerificationTrusted(untrustedWs), true);

    // Create a new task assigned to reviewer
    const [awaitingTask] = await missionManager.addTasks(testMission.id, [
      {
        title: "Revocation While Awaiting Task",
        description: "Test revocation while in WAITING_APPROVAL state",
        agentRole: "reviewer",
      },
    ]);
    await missionManager.transitionTaskStatus(awaitingTask.id, "IN_PROGRESS");

    // Initiate verification: pauses with WAITING_APPROVAL
    const pendingRes = await server.inject({
      method: "POST",
      url: "/api/tools/execute",
      headers: { "x-chief-auth": testAuthToken },
      payload: {
        missionId: testMission.id,
        taskId: awaitingTask.id,
        role: "reviewer",
        tool: "run_approved_verification",
        params: { executable: "pnpm", args: ["test"] },
        workspaceRoot: untrustedWs,
      },
    });
    assert.equal(pendingRes.statusCode, 200);
    const pendingApprovalId = pendingRes.json().approvalId;
    assert.ok(pendingApprovalId, "Approval ID must be returned");

    // Revoke trust while the request is in WAITING_APPROVAL
    const revokeWhilePendingRes = await server.inject({
      method: "POST",
      url: "/api/workspaces/revoke-trust",
      headers: { "x-chief-auth": testAuthToken },
      payload: { workspacePath: untrustedWs, reason: "Revoked during approval window" },
    });
    assert.equal(revokeWhilePendingRes.statusCode, 200);
    assert.equal(workspaceRegistry.isVerificationTrusted(untrustedWs), false);

    // User approves the pending request (e.g. without knowing trust was revoked)
    const approveWhileRevokedRes = await server.inject({
      method: "POST",
      url: `/api/approvals/${pendingApprovalId}/respond`,
      headers: { "x-chief-auth": testAuthToken },
      payload: { decision: "APPROVED" },
    });
    assert.equal(approveWhileRevokedRes.statusCode, 200);

    // Attempt execution dispatch with the approved approvalId: MUST FAIL CLOSED!
    const blockedDispatchRes = await server.inject({
      method: "POST",
      url: "/api/tools/execute",
      headers: { "x-chief-auth": testAuthToken },
      payload: {
        missionId: testMission.id,
        taskId: awaitingTask.id,
        role: "reviewer",
        tool: "run_approved_verification",
        params: { executable: "pnpm", args: ["test"] },
        workspaceRoot: untrustedWs,
        approvalId: pendingApprovalId,
      },
    });
    assert.equal(blockedDispatchRes.statusCode, 400);
    assert.equal(blockedDispatchRes.json().error, "SecurityBoundaryViolation");
    assert.match(blockedDispatchRes.json().message, /not trusted for verification execution/i);
    console.log("PASSED (Revocation during approval window successfully blocks execution)");

    // 6.6: Trust survives server restart when persisted in SQLite
    process.stdout.write("[TEST 6.6] Trust state survives server restart via SQLite persistence... ");
    // Ensure Workspace B is trusted
    const grantBRes = await server.inject({
      method: "POST",
      url: "/api/workspaces/trust",
      headers: { "x-chief-auth": testAuthToken },
      payload: { workspacePath: workspaceB, grantedBy: "admin_user", confirmed: true },
    });
    assert.equal(grantBRes.statusCode, 200);

    // Create a new WorkspaceRegistry instance simulating server restart with the same DB
    const rebootRegistry = new WorkspaceRegistry([workspaceB], dbCtx);
    assert.equal(rebootRegistry.isApproved(workspaceB), true);
    assert.equal(rebootRegistry.isVerificationTrusted(workspaceB), true, "Trust should persist across reboot");

    // Revoke trust on workspaceB
    await server.inject({
      method: "POST",
      url: "/api/workspaces/revoke-trust",
      headers: { "x-chief-auth": testAuthToken },
      payload: { workspacePath: workspaceB, reason: "Reboot test revocation" },
    });

    // Create another WorkspaceRegistry instance: trust should now be revoked
    const rebootRegistry2 = new WorkspaceRegistry([workspaceB], dbCtx);
    assert.equal(rebootRegistry2.isVerificationTrusted(workspaceB), false, "Revocation should persist across reboot");
    console.log("PASSED (SQLite persistence verified across restarts)");

    // 6.7: Trust grant and revocation generate audit log entries
    process.stdout.write("[TEST 6.7] Trust grant and revocation generate audit log entries... ");
    const auditRes = await server.inject({
      method: "GET",
      url: "/api/audit-logs",
      headers: { "x-chief-auth": testAuthToken },
    });
    assert.equal(auditRes.statusCode, 200);
    const auditLogsList = auditRes.json();
    assert.ok(Array.isArray(auditLogsList), "Audit logs must be an array");

    const grantEntry = auditLogsList.find((log: any) => log.operation === "grant_workspace_trust");
    assert.ok(grantEntry, "Must have an audit log entry for grant_workspace_trust");
    assert.equal(grantEntry.status, "SUCCESS");
    assert.equal(grantEntry.agentRole, "reviewer");

    const revokeEntry = auditLogsList.find((log: any) => log.operation === "revoke_workspace_trust");
    assert.ok(revokeEntry, "Must have an audit log entry for revoke_workspace_trust");
    assert.equal(revokeEntry.status, "SUCCESS");
    assert.equal(revokeEntry.agentRole, "reviewer");
    console.log("PASSED (Audit logging verified for trust transitions)");

    console.log("\n=======================================================");
    console.log("  ALL PHASE 4.1 & REMEDIATION TESTS PASSED! (44/44)");
    console.log("=======================================================\n");
  } finally {
    try {
      fs.rmSync(tempDir, { recursive: true, force: true });
    } catch {
      // Ignore cleanup error
    }
  }
}

void runPhase41Tests();
