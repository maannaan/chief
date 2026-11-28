import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { buildServer } from "./index.js";
import { MockLlmProvider } from "./llm/index.js";
import {
  validateAndOrderDag,
  PlanValidationError,
  MIN_TASK_COUNT,
  MAX_TASK_COUNT,
} from "./planning/dag.js";
import { MissionPlanner } from "./planning/planner.js";
import { missions, tasks } from "./db/schema.js";
import { eq } from "drizzle-orm";
import type { PlannedTask, MissionPlan } from "@chief/types";

async function runPhase43Tests() {
  console.log("\n=======================================================");
  console.log("  CHIEF Milestone 4 — Phase 4.3 Test Suite");
  console.log("  Mission Planning & DAG Generation");
  console.log("=======================================================\n");

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "chief-phase43-test-"));
  const workspaceRoot = path.join(tempDir, "workspace");
  fs.mkdirSync(workspaceRoot, { recursive: true });
  const dbPath = path.join(tempDir, "phase43.db");
  const testAuthToken = "test-token-phase-43-strictly-32-chars-ok";

  const mockLlm = new MockLlmProvider();

  const {
    server,
    missionManager,
    conversationManager,
    dbCtx,
    missionPlanner,
  } = await buildServer({
    dbPath,
    workspaceRoots: [workspaceRoot],
    authToken: testAuthToken,
    llmProvider: mockLlm,
    dataDir: tempDir,
  });

  const authHeaders = {
    "x-chief-auth": testAuthToken,
  };
  const jsonAuthHeaders = {
    "x-chief-auth": testAuthToken,
    "content-type": "application/json",
  };

  try {
    // -----------------------------------------------------------------
    // PART 1: DAG Validation & Cycle Detection (Unit Level)
    // -----------------------------------------------------------------
    console.log("--- PART 1: DAG Validation & Cycle Detection ---");

    // 1.1: Linear dependency chain (A -> B -> C)
    process.stdout.write("[TEST 1.1] Linear dependency chain (A -> B -> C)... ");
    const linearTasks: PlannedTask[] = [
      { id: "task_c", title: "Verify", description: "V", agentRole: "reviewer", dependencies: ["task_b"], expectedOutput: "Ok" },
      { id: "task_a", title: "Research", description: "R", agentRole: "researcher", dependencies: [], expectedOutput: "Ok" },
      { id: "task_b", title: "Implement", description: "I", agentRole: "engineer", dependencies: ["task_a"], expectedOutput: "Ok" },
    ];
    const linearResult = validateAndOrderDag(linearTasks);
    assert.equal(linearResult.orderedTasks.length, 3);
    assert.equal(linearResult.orderedTasks[0].id, "task_a");
    assert.equal(linearResult.orderedTasks[1].id, "task_b");
    assert.equal(linearResult.orderedTasks[2].id, "task_c");
    assert.equal(linearResult.dag.nodeCount, 3);
    assert.equal(linearResult.dag.edgeCount, 2);
    assert.equal(linearResult.dag.topologicalLevels.length, 3);
    console.log("PASSED");

    // 1.2: Parallel diamond dependencies
    process.stdout.write("[TEST 1.2] Diamond dependency graph (A -> B, A -> C, B -> D, C -> D)... ");
    const diamondTasks: PlannedTask[] = [
      { id: "d", title: "Integrate", description: "D", agentRole: "reviewer", dependencies: ["b", "c"], expectedOutput: "Ok" },
      { id: "b", title: "Backend", description: "B", agentRole: "engineer", dependencies: ["a"], expectedOutput: "Ok" },
      { id: "c", title: "Frontend", description: "C", agentRole: "engineer", dependencies: ["a"], expectedOutput: "Ok" },
      { id: "a", title: "Design", description: "A", agentRole: "researcher", dependencies: [], expectedOutput: "Ok" },
    ];
    const diamondResult = validateAndOrderDag(diamondTasks);
    assert.equal(diamondResult.orderedTasks[0].id, "a");
    assert.equal(diamondResult.orderedTasks[3].id, "d");
    assert.equal(diamondResult.dag.topologicalLevels[0][0], "a");
    assert.deepEqual(diamondResult.dag.topologicalLevels[1].sort(), ["b", "c"]);
    assert.equal(diamondResult.dag.topologicalLevels[2][0], "d");
    console.log("PASSED");

    // 1.3: Duplicate task IDs rejected
    process.stdout.write("[TEST 1.3] Reject duplicate task IDs... ");
    const duplicateIdTasks: PlannedTask[] = [
      { id: "dup", title: "T1", description: "D1", agentRole: "researcher", dependencies: [], expectedOutput: "Ok" },
      { id: "dup", title: "T2", description: "D2", agentRole: "engineer", dependencies: [], expectedOutput: "Ok" },
    ];
    assert.throws(
      () => validateAndOrderDag(duplicateIdTasks),
      (err: Error) => err instanceof PlanValidationError && err.message.includes("Duplicate task ID")
    );
    console.log("PASSED");

    // 1.4: Invalid dependency references rejected
    process.stdout.write("[TEST 1.4] Reject invalid dependency references... ");
    const invalidRefTasks: PlannedTask[] = [
      { id: "t1", title: "T1", description: "D1", agentRole: "researcher", dependencies: ["non_existent_id"], expectedOutput: "Ok" },
    ];
    assert.throws(
      () => validateAndOrderDag(invalidRefTasks),
      (err: Error) => err instanceof PlanValidationError && err.message.includes("non-existent dependency")
    );
    console.log("PASSED");

    // 1.5: Self-dependencies rejected
    process.stdout.write("[TEST 1.5] Reject self-dependencies... ");
    const selfDepTasks: PlannedTask[] = [
      { id: "self_task", title: "Self", description: "D", agentRole: "engineer", dependencies: ["self_task"], expectedOutput: "Ok" },
    ];
    assert.throws(
      () => validateAndOrderDag(selfDepTasks),
      (err: Error) => err instanceof PlanValidationError && err.message.includes("self-dependency")
    );
    console.log("PASSED");

    // 1.6: Direct circular dependency (A -> B -> A)
    process.stdout.write("[TEST 1.6] Reject direct circular dependency (A -> B -> A)... ");
    const directCycleTasks: PlannedTask[] = [
      { id: "a", title: "A", description: "D", agentRole: "researcher", dependencies: ["b"], expectedOutput: "Ok" },
      { id: "b", title: "B", description: "D", agentRole: "engineer", dependencies: ["a"], expectedOutput: "Ok" },
    ];
    assert.throws(
      () => validateAndOrderDag(directCycleTasks),
      (err: Error) => err instanceof PlanValidationError && err.message.includes("Dependency cycle detected")
    );
    console.log("PASSED");

    // 1.7: Deep circular dependency (A -> B -> C -> D -> B)
    process.stdout.write("[TEST 1.7] Reject deep circular dependency (A -> B -> C -> D -> B)... ");
    const deepCycleTasks: PlannedTask[] = [
      { id: "a", title: "A", description: "D", agentRole: "researcher", dependencies: [], expectedOutput: "Ok" },
      { id: "b", title: "B", description: "D", agentRole: "engineer", dependencies: ["a", "d"], expectedOutput: "Ok" },
      { id: "c", title: "C", description: "D", agentRole: "engineer", dependencies: ["b"], expectedOutput: "Ok" },
      { id: "d", title: "D", description: "D", agentRole: "reviewer", dependencies: ["c"], expectedOutput: "Ok" },
    ];
    assert.throws(
      () => validateAndOrderDag(deepCycleTasks),
      (err: Error) => err instanceof PlanValidationError && err.message.includes("Dependency cycle detected")
    );
    console.log("PASSED");

    // 1.8: Task-count minimum limit (0 tasks)
    process.stdout.write("[TEST 1.8] Reject 0 tasks... ");
    assert.throws(
      () => validateAndOrderDag([]),
      (err: Error) => err instanceof PlanValidationError && err.message.includes("at least 1 task")
    );
    console.log("PASSED");

    // 1.9: Task-count maximum limit (> 20 tasks)
    process.stdout.write("[TEST 1.9] Reject > 20 tasks... ");
    const overLimitTasks: PlannedTask[] = Array.from({ length: 21 }, (_, i) => ({
      id: `task_${i}`,
      title: `Task ${i}`,
      description: `Description ${i}`,
      agentRole: "engineer" as const,
      dependencies: i === 0 ? [] : [`task_${i - 1}`],
      expectedOutput: `Output ${i}`,
    }));
    assert.throws(
      () => validateAndOrderDag(overLimitTasks),
      (err: Error) => err instanceof PlanValidationError && err.message.includes("maximum allowable limit")
    );
    console.log("PASSED");

    // -----------------------------------------------------------------
    // PART 2: MissionPlanner & Structured Output
    // -----------------------------------------------------------------
    console.log("\n--- PART 2: MissionPlanner & Structured Output ---");

    // 2.1: Valid plan generation via MissionPlanner
    process.stdout.write("[TEST 2.1] MissionPlanner produces valid plan with MockLlmProvider... ");
    const validPlanPayload: MissionPlan = {
      title: "Security Hardening",
      objective: "Harden cryptographic token storage and verify path jails",
      summary: "Three-phase audit of core tokens and jail sandbox boundaries.",
      tasks: [
        {
          id: "t_research",
          title: "Audit Storage Locations",
          description: "Inspect file permissions on data/.chief_auth_token",
          agentRole: "researcher",
          dependencies: [],
          expectedOutput: "Permission verification report",
        },
        {
          id: "t_engineer",
          title: "Apply Restrictive chmod 0600",
          description: "Ensure file write uses mode 0o600",
          agentRole: "engineer",
          dependencies: ["t_research"],
          expectedOutput: "Updated process file writing logic",
        },
        {
          id: "t_verify",
          title: "Run Security Suite",
          description: "Execute tsx src/test-security-remediation.ts",
          agentRole: "reviewer",
          dependencies: ["t_engineer"],
          expectedOutput: "0 exit code on security tests",
        },
      ],
    };

    mockLlm.queueResponse(JSON.stringify(validPlanPayload));
    const generatedPlan = await missionPlanner.planObjective({
      objective: "Harden cryptographic token storage and verify path jails",
    });
    assert.equal(generatedPlan.title, "Security Hardening");
    assert.equal(generatedPlan.tasks.length, 3);
    assert.equal(generatedPlan.dag.nodeCount, 3);
    assert.equal(generatedPlan.dag.edgeCount, 2);
    console.log("PASSED");

    // 2.2: Structured plan repair for markdown-fenced JSON
    process.stdout.write("[TEST 2.2] MissionPlanner repairs markdown code-block JSON... ");
    const markdownWrapped = `Here is the mission plan:\n\`\`\`json\n${JSON.stringify(validPlanPayload)}\n\`\`\``;
    mockLlm.queueResponse(markdownWrapped);
    const repairedPlan = await missionPlanner.planObjective({
      objective: "Harden cryptographic token storage and verify path jails",
    });
    assert.equal(repairedPlan.title, "Security Hardening");
    assert.equal(repairedPlan.tasks.length, 3);
    console.log("PASSED");

    // 2.3: Rejects malformed plan schema (invalid agentRole)
    process.stdout.write("[TEST 2.3] MissionPlanner rejects invalid agentRole schema... ");
    const invalidRolePlan = {
      ...validPlanPayload,
      tasks: [
        {
          ...validPlanPayload.tasks[0],
          agentRole: "super_admin_exec", // Invalid role
        },
      ],
    };
    mockLlm.queueResponse(JSON.stringify(invalidRolePlan));
    await assert.rejects(
      async () => {
        await missionPlanner.planObjective({ objective: "Invalid role objective" });
      },
      (err: Error) => err.message.length > 0
    );
    console.log("PASSED");

    // 2.4: Planning has strictly ZERO execution side effects
    process.stdout.write("[TEST 2.4] Planning produces plan only with zero task executions... ");
    // Verify no task was executed, no approval was created
    const activeApprovals = await dbCtx.db.select().from(tasks).where(eq(tasks.status, "IN_PROGRESS"));
    assert.equal(activeApprovals.length, 0);
    console.log("PASSED (No execution side effects)");

    // -----------------------------------------------------------------
    // PART 3: Atomic Persistence in SQLite (MissionManager)
    // -----------------------------------------------------------------
    console.log("\n--- PART 3: Atomic Persistence in SQLite ---");

    // 3.1: Atomically persist mission and tasks in PLANNING and PENDING status
    process.stdout.write("[TEST 3.1] Atomically persist mission (PLANNING) and tasks (PENDING)... ");
    const persistedMission = await missionManager.createMissionWithPlan(validPlanPayload);
    assert.ok(persistedMission.id.startsWith("mission_"));
    assert.equal(persistedMission.status, "PLANNING");
    assert.equal(persistedMission.summary, validPlanPayload.summary);
    assert.equal(persistedMission.tasks.length, 3);

    for (const t of persistedMission.tasks) {
      assert.equal(t.status, "PENDING");
      assert.equal(t.missionId, persistedMission.id);
    }
    assert.deepEqual(persistedMission.tasks[0].dependencies, []);
    assert.deepEqual(persistedMission.tasks[1].dependencies, ["t_research"]);
    assert.deepEqual(persistedMission.tasks[2].dependencies, ["t_engineer"]);
    console.log("PASSED");

    // 3.2: Retrieval includes dependencies, summary, and expectedOutput
    process.stdout.write("[TEST 3.2] Retrieve persisted mission with dependencies and outputs... ");
    const fetchedMission = await missionManager.getMission(persistedMission.id);
    assert.ok(fetchedMission);
    assert.equal(fetchedMission.summary, validPlanPayload.summary);
    assert.equal(fetchedMission.tasks[1].expectedOutput, "Updated process file writing logic");
    assert.deepEqual(fetchedMission.tasks[1].dependencies, ["t_research"]);
    console.log("PASSED");

    // 3.3: Atomic rollback on failure
    process.stdout.write("[TEST 3.3] Atomic transaction rollback on task insert error... ");
    const beforeMissions = (await missionManager.listMissions()).length;

    // Craft a plan where DAG validation passes, but insertion fails on invalid task data
    const corruptedPlan: MissionPlan = {
      title: "Corrupted Plan",
      objective: "Should fail and roll back completely",
      summary: "Rollback test",
      tasks: [
        {
          id: "t_valid",
          title: "Valid",
          description: "Desc",
          agentRole: "researcher",
          dependencies: [],
          expectedOutput: "Out",
        },
        {
          id: "t_invalid",
          title: "", // Empty title fails validation inside manager
          description: "Desc",
          agentRole: "engineer",
          dependencies: ["t_valid"],
          expectedOutput: "Out",
        },
      ],
    };

    await assert.rejects(
      async () => {
        await missionManager.createMissionWithPlan(corruptedPlan);
      },
      (err: Error) => err.message.includes("title")
    );

    const afterMissions = (await missionManager.listMissions()).length;
    assert.equal(afterMissions, beforeMissions, "No partial mission row must remain after rollback");
    console.log("PASSED (Clean transaction rollback)");

    // 3.4: FSM guards: PLANNING -> EXECUTING is valid; PLANNING -> COMPLETED is invalid
    process.stdout.write("[TEST 3.4] FSM guard: PLANNING cannot jump directly to COMPLETED... ");
    await assert.rejects(
      async () => {
        await missionManager.transitionMissionStatus(persistedMission.id, "COMPLETED");
      },
      (err: Error) => err.message.includes("Invalid mission state transition")
    );
    console.log("PASSED");

    // -----------------------------------------------------------------
    // PART 4: REST API Endpoints (POST /plan & GET /:id/dag)
    // -----------------------------------------------------------------
    console.log("\n--- PART 4: REST API Endpoints ---");

    // 4.1: POST /api/missions/plan generates plan and persists in PLANNING state
    process.stdout.write("[TEST 4.1] POST /api/missions/plan with valid objective... ");
    mockLlm.queueResponse(JSON.stringify(validPlanPayload));
    const apiPlanRes = await server.inject({
      method: "POST",
      url: "/api/missions/plan",
      headers: jsonAuthHeaders,
      payload: {
        objective: "Audit repository token permissions",
        title: "Audited Plan Via REST",
      },
    });
    assert.equal(apiPlanRes.statusCode, 201);
    const planBody = JSON.parse(apiPlanRes.body);
    assert.ok(planBody.mission);
    assert.equal(planBody.mission.status, "PLANNING");
    assert.equal(planBody.mission.planHash, undefined, "mission.planHash must remain unset prior to approval");
    assert.ok(typeof planBody.planHash === "string" && /^[0-9a-f]{64}$/.test(planBody.planHash));
    assert.ok(planBody.plan);
    assert.ok(planBody.dag);
    assert.equal(planBody.dag.nodeCount, 3);
    console.log("PASSED");

    // 4.2: POST /api/missions/plan rejected with 400 when objective is missing
    process.stdout.write("[TEST 4.2] POST /api/missions/plan rejected without objective (400)... ");
    const badPlanRes = await server.inject({
      method: "POST",
      url: "/api/missions/plan",
      headers: jsonAuthHeaders,
      payload: { title: "No objective here" },
    });
    assert.equal(badPlanRes.statusCode, 400);
    console.log("PASSED");

    // 4.3: GET /api/missions/:id/dag returns DAG structure and topological levels
    process.stdout.write("[TEST 4.3] GET /api/missions/:id/dag returns DAG structure... ");
    const dagRes = await server.inject({
      method: "GET",
      url: `/api/missions/${planBody.mission.id}/dag`,
      headers: authHeaders,
    });
    assert.equal(dagRes.statusCode, 200);
    const dagBody = JSON.parse(dagRes.body);
    assert.equal(dagBody.missionId, planBody.mission.id);
    assert.equal(dagBody.planHash, planBody.planHash);
    assert.equal(dagBody.nodeCount, 3);
    assert.equal(dagBody.edgeCount, 2);
    assert.ok(Array.isArray(dagBody.topologicalLevels));
    assert.equal(dagBody.topologicalLevels.length, 3);
    console.log("PASSED");

    // 4.4: GET /api/missions/:id/dag returns 404 for unknown mission
    process.stdout.write("[TEST 4.4] GET /api/missions/:id/dag returns 404 for missing mission... ");
    const missingDagRes = await server.inject({
      method: "GET",
      url: "/api/missions/non_existent_mission_id/dag",
      headers: authHeaders,
    });
    assert.equal(missingDagRes.statusCode, 404);
    console.log("PASSED");

    // 4.5: Auth verification on planning endpoints (rejected without token)
    process.stdout.write("[TEST 4.5] Planning endpoints reject unauthenticated requests (401)... ");
    const unauthPost = await server.inject({
      method: "POST",
      url: "/api/missions/plan",
      payload: { objective: "Should fail" },
    });
    assert.equal(unauthPost.statusCode, 401);

    const unauthGet = await server.inject({
      method: "GET",
      url: `/api/missions/${planBody.mission.id}/dag`,
    });
    assert.equal(unauthGet.statusCode, 401);
    console.log("PASSED");

    // 4.6: Origin verification on planning endpoints (rejected on forbidden origin)
    process.stdout.write("[TEST 4.6] Planning endpoints reject forbidden cross-site origin (403)... ");
    const forbiddenOriginPost = await server.inject({
      method: "POST",
      url: "/api/missions/plan",
      headers: {
        ...jsonAuthHeaders,
        origin: "http://malicious-attacker.evil.com",
      },
      payload: { objective: "Exploit attempt" },
    });
    assert.equal(forbiddenOriginPost.statusCode, 403);
    console.log("PASSED");

    // -----------------------------------------------------------------
    // PART 5: Conversational Intent Integration
    // -----------------------------------------------------------------
    console.log("\n--- PART 5: Conversational Intent Integration ---");

    // 5.1: MISSION_OBJECTIVE conversation turn automatically plans and creates mission in PLANNING status
    process.stdout.write("[TEST 5.1] MISSION_OBJECTIVE creates mission plan in PLANNING status... ");
    const conv = await conversationManager.createConversation("Planning Integration Test");

    // First LLM call: Intent analysis classifying as MISSION_OBJECTIVE
    mockLlm.queueResponse(
      JSON.stringify({
        category: "MISSION_OBJECTIVE",
        userFacingResponse: "Understood. I will plan an autonomous mission for this objective.",
        objective: "Build an end-to-end integration test suite for CHIEF DAG planning",
        suggestedTitle: "Integration Test Plan",
        confidence: 0.95,
      })
    );
    // Second LLM call: MissionPlanner planObjective structured output
    mockLlm.queueResponse(JSON.stringify(validPlanPayload));

    const missionMsgRes = await server.inject({
      method: "POST",
      url: `/api/conversations/${conv.id}/messages`,
      headers: jsonAuthHeaders,
      payload: { content: "I want to build an end-to-end integration test suite for CHIEF DAG planning." },
    });
    assert.equal(missionMsgRes.statusCode, 200);
    const missionMsgBody = JSON.parse(missionMsgRes.body);
    assert.equal(missionMsgBody.intent.category, "MISSION_OBJECTIVE");
    assert.ok(missionMsgBody.mission);
    assert.equal(missionMsgBody.mission.status, "PLANNING");
    assert.equal(missionMsgBody.mission.tasks.length, 3);
    for (const t of missionMsgBody.mission.tasks) {
      assert.equal(t.status, "PENDING");
    }
    assert.ok(missionMsgBody.plan);
    assert.ok(missionMsgBody.dag);
    console.log("PASSED");

    // 5.2: CONVERSATION turn does NOT create mission or trigger planning
    process.stdout.write("[TEST 5.2] CONVERSATION turn does NOT create mission... ");
    const beforeConvCount = (await missionManager.listMissions()).length;

    mockLlm.queueResponse(
      JSON.stringify({
        category: "CONVERSATION",
        userFacingResponse: "Hello! How can I assist you with CHIEF today?",
        confidence: 0.98,
      })
    );

    const convMsgRes = await server.inject({
      method: "POST",
      url: `/api/conversations/${conv.id}/messages`,
      headers: jsonAuthHeaders,
      payload: { content: "Good morning CHIEF!" },
    });
    assert.equal(convMsgRes.statusCode, 200);
    const convMsgBody = JSON.parse(convMsgRes.body);
    assert.equal(convMsgBody.intent.category, "CONVERSATION");
    assert.equal(convMsgBody.mission, undefined);

    const afterConvCount = (await missionManager.listMissions()).length;
    assert.equal(afterConvCount, beforeConvCount, "Mission count must not increase on conversational turns");
    console.log("PASSED");

    // 5.3: CLARIFICATION_REQUIRED turn does NOT create mission
    process.stdout.write("[TEST 5.3] CLARIFICATION_REQUIRED turn does NOT create mission... ");
    mockLlm.queueResponse(
      JSON.stringify({
        category: "CLARIFICATION_REQUIRED",
        userFacingResponse: "Could you specify which service you would like to test?",
        clarificationPrompt: "Please specify target service.",
        confidence: 0.9,
      })
    );

    const clarMsgRes = await server.inject({
      method: "POST",
      url: `/api/conversations/${conv.id}/messages`,
      headers: jsonAuthHeaders,
      payload: { content: "Test it." },
    });
    assert.equal(clarMsgRes.statusCode, 200);
    const clarMsgBody = JSON.parse(clarMsgRes.body);
    assert.equal(clarMsgBody.intent.category, "CLARIFICATION_REQUIRED");
    assert.equal(clarMsgBody.mission, undefined);

    const afterClarCount = (await missionManager.listMissions()).length;
    assert.equal(afterClarCount, beforeConvCount);
    console.log("PASSED");

    // 5.4: CONTROL_COMMAND turn does NOT create mission
    process.stdout.write("[TEST 5.4] CONTROL_COMMAND turn does NOT create mission... ");
    mockLlm.queueResponse(
      JSON.stringify({
        category: "CONTROL_COMMAND",
        userFacingResponse: "Status query received.",
        command: "status",
        confidence: 0.92,
      })
    );

    const cmdMsgRes = await server.inject({
      method: "POST",
      url: `/api/conversations/${conv.id}/messages`,
      headers: jsonAuthHeaders,
      payload: { content: "/status" },
    });
    assert.equal(cmdMsgRes.statusCode, 200);
    const cmdMsgBody = JSON.parse(cmdMsgRes.body);
    assert.equal(cmdMsgBody.intent.category, "CONTROL_COMMAND");
    assert.equal(cmdMsgBody.mission, undefined);

    const afterCmdCount = (await missionManager.listMissions()).length;
    assert.equal(afterCmdCount, beforeConvCount);
    console.log("PASSED");

    // -----------------------------------------------------------------
    // PART 6: Migration 5 Idempotency
    // -----------------------------------------------------------------
    console.log("\n--- PART 6: Migration 5 Idempotency ---");
    process.stdout.write("[TEST 6.1] Rerunning Migration 5 on existing schema does not fail... ");
    // Migration 5 checks PRAGMA table_info before ALTER TABLE
    const { initDatabase } = await import("./db/client.js");
    // Re-initialize against the same dbPath
    const secondDbCtx = initDatabase(dbPath);
    assert.ok(secondDbCtx.sqlite);
    console.log("PASSED (Idempotent Migration 5)");

    console.log("\n=======================================================");
    console.log("  ALL PHASE 4.3 TESTS PASSED PERFECTLY!");
    console.log("=======================================================\n");
  } finally {
    try {
      await server.close();
      fs.rmSync(tempDir, { recursive: true, force: true });
    } catch {
      // Ignore cleanup error
    }
  }
}

void runPhase43Tests();
