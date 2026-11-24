import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { initDatabase } from "./db/client.js";
import { MissionManager, InvalidStateTransitionError } from "./mission/manager.js";
import { buildServer } from "./index.js";

async function runVerification() {
  console.log("\n=======================================================");
  console.log("  CHIEF Milestone 2: Automated Verification Suite");
  console.log("=======================================================\n");

  const tempDbPath = path.resolve(process.cwd(), "data", `test_${Date.now()}.db`);

  try {
    const dbCtx = initDatabase(tempDbPath);
    const mm = new MissionManager(dbCtx);

    // -----------------------------------------------------------------
    // TEST 1: Create Mission (DRAFT state)
    // -----------------------------------------------------------------
    process.stdout.write("[TEST 1] Creating a mission in DRAFT state... ");
    const mission = await mm.createMission({
      title: "Audit and Harden Infrastructure",
      objective: "Scan repo for security issues and fix vulnerabilities",
    });

    assert.equal(typeof mission.id, "string");
    assert.equal(mission.status, "DRAFT");
    assert.equal(mission.tasks.length, 0);
    assert.ok(mission.createdAt);
    assert.equal(mission.completedAt, undefined);
    console.log("PASSED");

    // -----------------------------------------------------------------
    // TEST 2: Valid Mission Transition: DRAFT -> PLANNING
    // -----------------------------------------------------------------
    process.stdout.write("[TEST 2] Transitioning mission DRAFT -> PLANNING... ");
    const plannedMission = await mm.transitionMissionStatus(mission.id, "PLANNING");
    assert.equal(plannedMission.status, "PLANNING");
    console.log("PASSED");

    // -----------------------------------------------------------------
    // TEST 3: Add Tasks with Sequence Ordering
    // -----------------------------------------------------------------
    process.stdout.write("[TEST 3] Adding ordered tasks to mission... ");
    const addedTasks = await mm.addTasks(mission.id, [
      {
        title: "Scan Dependencies",
        description: "Run security audit against package dependencies",
        agentRole: "researcher",
      },
      {
        title: "Apply Security Patch",
        description: "Update vulnerable packages and re-run build",
        agentRole: "engineer",
      },
      {
        title: "Verify Test Suite",
        description: "Ensure all test suites pass with 0 errors",
        agentRole: "reviewer",
      },
    ]);

    assert.equal(addedTasks.length, 3);
    assert.equal(addedTasks[0].status, "PENDING");
    assert.equal(addedTasks[0].sequenceOrder, 0);
    assert.equal(addedTasks[1].sequenceOrder, 1);
    assert.equal(addedTasks[2].sequenceOrder, 2);
    console.log("PASSED");

    // -----------------------------------------------------------------
    // TEST 4: Invalid Mission Transition: PLANNING -> COMPLETED (blocked)
    // -----------------------------------------------------------------
    process.stdout.write("[TEST 4] Asserting invalid state transition is blocked... ");
    await assert.rejects(
      async () => {
        await mm.transitionMissionStatus(mission.id, "COMPLETED");
      },
      (err) => err instanceof InvalidStateTransitionError
    );
    console.log("PASSED (Invalid transition correctly rejected)");

    // -----------------------------------------------------------------
    // TEST 5: Mission Transition: PLANNING -> EXECUTING
    // -----------------------------------------------------------------
    process.stdout.write("[TEST 5] Transitioning mission PLANNING -> EXECUTING... ");
    const executingMission = await mm.transitionMissionStatus(mission.id, "EXECUTING");
    assert.equal(executingMission.status, "EXECUTING");
    console.log("PASSED");

    // -----------------------------------------------------------------
    // TEST 6: Task State Machine Transitions
    // -----------------------------------------------------------------
    process.stdout.write("[TEST 6] Executing full task lifecycle (PENDING -> IN_PROGRESS -> VERIFYING -> DONE)... ");
    const task0 = addedTasks[0];

    // PENDING -> IN_PROGRESS
    const inProgress = await mm.transitionTaskStatus(task0.id, "IN_PROGRESS");
    assert.equal(inProgress.status, "IN_PROGRESS");

    // IN_PROGRESS -> VERIFYING
    const verifying = await mm.transitionTaskStatus(task0.id, "VERIFYING");
    assert.equal(verifying.status, "VERIFYING");

    // VERIFYING -> DONE
    const done = await mm.transitionTaskStatus(
      task0.id,
      "DONE",
      "Found 0 critical vulnerabilities. Audit passed."
    );
    assert.equal(done.status, "DONE");
    assert.equal(done.outputSummary, "Found 0 critical vulnerabilities. Audit passed.");
    assert.ok(done.completedAt);
    console.log("PASSED");

    // -----------------------------------------------------------------
    // TEST 7: Invalid Task Transition (DONE -> IN_PROGRESS)
    // -----------------------------------------------------------------
    process.stdout.write("[TEST 7] Asserting terminal task cannot be transitioned... ");
    await assert.rejects(
      async () => {
        await mm.transitionTaskStatus(task0.id, "IN_PROGRESS");
      },
      (err) => err instanceof InvalidStateTransitionError
    );
    console.log("PASSED (Terminal state enforced)");

    // Complete remaining tasks through verified lifecycle
    await mm.transitionTaskStatus(addedTasks[1].id, "IN_PROGRESS");
    await mm.transitionTaskStatus(addedTasks[1].id, "VERIFYING");
    await mm.transitionTaskStatus(addedTasks[1].id, "DONE", "Patches applied");

    await mm.transitionTaskStatus(addedTasks[2].id, "IN_PROGRESS");
    await mm.transitionTaskStatus(addedTasks[2].id, "VERIFYING");
    await mm.transitionTaskStatus(addedTasks[2].id, "DONE", "Tests passed");

    // -----------------------------------------------------------------
    // TEST 8: Mission Completion
    // -----------------------------------------------------------------
    process.stdout.write("[TEST 8] Completing mission (EXECUTING -> COMPLETED)... ");
    const completedMission = await mm.transitionMissionStatus(mission.id, "COMPLETED");
    assert.equal(completedMission.status, "COMPLETED");
    assert.ok(completedMission.completedAt);
    console.log("PASSED");

    // -----------------------------------------------------------------
    // TEST 9: Persistence Verification via List & Get
    // -----------------------------------------------------------------
    process.stdout.write("[TEST 9] Verifying SQLite persistence consistency... ");
    const fetched = await mm.getMission(mission.id);
    assert.ok(fetched);
    assert.equal(fetched.status, "COMPLETED");
    assert.equal(fetched.tasks.length, 3);
    assert.equal(fetched.tasks[0].status, "DONE");
    assert.equal(fetched.tasks[1].status, "DONE");
    assert.equal(fetched.tasks[2].status, "DONE");

    const allMissions = await mm.listMissions();
    assert.ok(allMissions.some((m) => m.id === mission.id));
    console.log("PASSED");

    // -----------------------------------------------------------------
    // TEST 10: Fastify HTTP REST Endpoints
    // -----------------------------------------------------------------
    process.stdout.write("[TEST 10] Testing Fastify HTTP REST endpoints... ");
    const { server } = await buildServer({ dbPath: tempDbPath });

    // POST /api/missions
    const postRes = await server.inject({
      method: "POST",
      url: "/api/missions",
      payload: {
        title: "HTTP Integration Test Mission",
        objective: "Verify Fastify route handlers",
      },
    });
    assert.equal(postRes.statusCode, 201);
    const createdHttpMission = JSON.parse(postRes.payload);
    assert.equal(createdHttpMission.status, "DRAFT");

    // GET /api/missions/:id
    const getRes = await server.inject({
      method: "GET",
      url: `/api/missions/${createdHttpMission.id}`,
    });
    assert.equal(getRes.statusCode, 200);
    const fetchedHttpMission = JSON.parse(getRes.payload);
    assert.equal(fetchedHttpMission.id, createdHttpMission.id);

    // POST /api/missions/:id/tasks
    const taskRes = await server.inject({
      method: "POST",
      url: `/api/missions/${createdHttpMission.id}/tasks`,
      payload: {
        tasks: [
          {
            title: "HTTP Task 1",
            description: "Testing endpoint",
            agentRole: "engineer",
          },
        ],
      },
    });
    assert.equal(taskRes.statusCode, 201);

    // POST /api/missions/:id/status (Invalid transition DRAFT -> COMPLETED)
    const invalidStatusRes = await server.inject({
      method: "POST",
      url: `/api/missions/${createdHttpMission.id}/status`,
      payload: { status: "COMPLETED" },
    });
    assert.equal(invalidStatusRes.statusCode, 400);

    // POST /api/missions/:id/status (Valid transition DRAFT -> PLANNING)
    const validStatusRes = await server.inject({
      method: "POST",
      url: `/api/missions/${createdHttpMission.id}/status`,
      payload: { status: "PLANNING" },
    });
    assert.equal(validStatusRes.statusCode, 200);

    await server.close();
    dbCtx.close();
    console.log("PASSED");

    console.log("\n=======================================================");
    console.log("  ALL 10 VERIFICATION TESTS PASSED SUCCESSFULLY!");
    console.log("=======================================================\n");
  } finally {
    // Cleanup temporary test database files
    try {
      if (fs.existsSync(tempDbPath)) fs.unlinkSync(tempDbPath);
      const wal = `${tempDbPath}-wal`;
      if (fs.existsSync(wal)) fs.unlinkSync(wal);
      const shm = `${tempDbPath}-shm`;
      if (fs.existsSync(shm)) fs.unlinkSync(shm);
    } catch {
      // Ignore cleanup error
    }
  }
}

void runVerification();
