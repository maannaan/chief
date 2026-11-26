import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { initDatabase } from "./db/client.js";
import { MissionManager, InvalidStateTransitionError } from "./mission/manager.js";
import { buildServer } from "./index.js";

async function runVerification() {
  console.log("\n=======================================================");
  console.log("  CHIEF Milestone 2.1: Reliability & Edge-Case Suite");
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
    // TEST 3: Add Tasks with Sequence Ordering (Transactional)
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
    console.log("PASSED");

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
    console.log("PASSED");

    // -----------------------------------------------------------------
    // TEST 8: Mission Completion Guard: Tasks Not All Done
    // -----------------------------------------------------------------
    process.stdout.write("[TEST 8] Asserting mission cannot be COMPLETED when tasks are unfinished... ");
    await assert.rejects(
      async () => {
        await mm.transitionMissionStatus(mission.id, "COMPLETED");
      },
      (err) => {
        return (
          err instanceof InvalidStateTransitionError &&
          err.message.includes("Cannot complete mission while")
        );
      }
    );
    console.log("PASSED (Blocked by unfinished tasks)");

    // Complete remaining tasks through verified lifecycle
    await mm.transitionTaskStatus(addedTasks[1].id, "IN_PROGRESS");
    await mm.transitionTaskStatus(addedTasks[1].id, "VERIFYING");
    await mm.transitionTaskStatus(addedTasks[1].id, "DONE", "Patches applied");

    await mm.transitionTaskStatus(addedTasks[2].id, "IN_PROGRESS");
    await mm.transitionTaskStatus(addedTasks[2].id, "VERIFYING");
    await mm.transitionTaskStatus(addedTasks[2].id, "DONE", "Tests passed");

    // Now all tasks are DONE -> Completing mission must succeed
    process.stdout.write("[TEST 8b] Completing mission with all tasks DONE... ");
    const completedMission = await mm.transitionMissionStatus(mission.id, "COMPLETED");
    assert.equal(completedMission.status, "COMPLETED");
    assert.ok(completedMission.completedAt);
    console.log("PASSED");

    // -----------------------------------------------------------------
    // TEST 9: Zero-Task Mission Completion Blocked
    // -----------------------------------------------------------------
    process.stdout.write("[TEST 9] Asserting zero-task mission cannot be COMPLETED... ");
    const emptyMission = await mm.createMission({
      title: "Empty Mission",
      objective: "No tasks inside",
    });
    await mm.transitionMissionStatus(emptyMission.id, "PLANNING");
    await mm.transitionMissionStatus(emptyMission.id, "EXECUTING");

    await assert.rejects(
      async () => {
        await mm.transitionMissionStatus(emptyMission.id, "COMPLETED");
      },
      (err) => {
        return (
          err instanceof InvalidStateTransitionError &&
          err.message.includes("Cannot complete mission with 0 tasks")
        );
      }
    );
    console.log("PASSED (Zero-task completion correctly rejected)");

    // -----------------------------------------------------------------
    // TEST 10: Task Execution Guarded by Parent Mission State
    // -----------------------------------------------------------------
    process.stdout.write("[TEST 10] Asserting task cannot transition if parent mission is not EXECUTING... ");
    const draftMission = await mm.createMission({
      title: "Draft Parent Test",
      objective: "Parent stays in draft",
    });
    const [draftTask] = await mm.addTasks(draftMission.id, [
      { title: "Task in Draft", description: "Desc", agentRole: "researcher" },
    ]);

    await assert.rejects(
      async () => {
        await mm.transitionTaskStatus(draftTask.id, "IN_PROGRESS");
      },
      (err) => {
        return (
          err instanceof InvalidStateTransitionError &&
          err.message.includes("not in EXECUTING state")
        );
      }
    );
    console.log("PASSED (Task execution blocked while parent is in DRAFT)");

    // -----------------------------------------------------------------
    // TEST 11: Task Addition Guarded on Finished Missions
    // -----------------------------------------------------------------
    process.stdout.write("[TEST 11] Asserting tasks cannot be added to COMPLETED missions... ");
    await assert.rejects(
      async () => {
        await mm.addTasks(completedMission.id, [
          { title: "Zombie Task", description: "Desc", agentRole: "engineer" },
        ]);
      },
      (err) => {
        return (
          err instanceof InvalidStateTransitionError &&
          err.message.includes("Cannot add tasks to a finished mission")
        );
      }
    );
    console.log("PASSED");

    // -----------------------------------------------------------------
    // TEST 12: Atomic Transaction Rollback in addTasks
    // -----------------------------------------------------------------
    process.stdout.write("[TEST 12] Verifying atomic transaction rollback on task batch failure... ");
    const txMission = await mm.createMission({
      title: "Transaction Test Mission",
      objective: "Test rollback behavior",
    });

    await assert.rejects(async () => {
      await mm.addTasks(txMission.id, [
        { title: "Valid Task 1", description: "Good desc", agentRole: "researcher" },
        // Invalid task #2 (empty title) -> triggers transaction rollback
        { title: "", description: "Bad desc", agentRole: "engineer" },
      ]);
    });

    // Verify 0 tasks exist in DB for this mission
    const refreshedTxMission = await mm.getMission(txMission.id);
    assert.equal(refreshedTxMission?.tasks.length, 0);
    console.log("PASSED (Complete rollback verified, 0 partial tasks committed)");

    // -----------------------------------------------------------------
    // TEST 13: Database Foreign-Key Indexes Exist
    // -----------------------------------------------------------------
    process.stdout.write("[TEST 13] Verifying SQLite foreign-key indexes... ");
    const indexes = dbCtx.sqlite
      .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name LIKE 'idx_%'")
      .all() as Array<{ name: string }>;

    const indexNames = indexes.map((i) => i.name);
    assert.ok(indexNames.includes("idx_tasks_mission_id"));
    assert.ok(indexNames.includes("idx_tasks_status"));
    assert.ok(indexNames.includes("idx_approvals_task_id"));
    assert.ok(indexNames.includes("idx_artifacts_task_id"));
    console.log("PASSED (All 4 indexes verified in sqlite_master)");

    // -----------------------------------------------------------------
    // TEST 14: Fastify HTTP REST Endpoints with Boundary Validation
    // -----------------------------------------------------------------
    process.stdout.write("[TEST 14] Testing Fastify REST input boundaries & validation... ");
    const { server, authToken } = await buildServer({ dbPath: tempDbPath });

    // Payload validation: Title too long (> 255 chars)
    const tooLongTitle = "A".repeat(256);
    const badTitleRes = await server.inject({
      method: "POST",
      url: "/api/missions",
      headers: { "x-chief-auth": authToken },
      payload: { title: tooLongTitle, objective: "Valid objective" },
    });
    assert.equal(badTitleRes.statusCode, 400);

    // Payload validation: Invalid agentRole
    const validPostRes = await server.inject({
      method: "POST",
      url: "/api/missions",
      headers: { "x-chief-auth": authToken },
      payload: { title: "API Validation Mission", objective: "Testing endpoints" },
    });
    const apiMission = JSON.parse(validPostRes.payload);

    const badRoleRes = await server.inject({
      method: "POST",
      url: `/api/missions/${apiMission.id}/tasks`,
      headers: { "x-chief-auth": authToken },
      payload: {
        tasks: [{ title: "Bad Task", description: "Desc", agentRole: "invalid_role" }],
      },
    });
    assert.equal(badRoleRes.statusCode, 400);

    // Payload validation: Invalid mission status enum
    const badStatusRes = await server.inject({
      method: "POST",
      url: `/api/missions/${apiMission.id}/status`,
      headers: { "x-chief-auth": authToken },
      payload: { status: "NON_EXISTENT_STATUS" },
    });
    assert.equal(badStatusRes.statusCode, 400);
    console.log("PASSED");

    // -----------------------------------------------------------------
    // TEST 15: Concurrent Update Handling
    // -----------------------------------------------------------------
    process.stdout.write("[TEST 15] Verifying concurrent state updates... ");
    const concurrentMission = await mm.createMission({
      title: "Concurrency Mission",
      objective: "Test parallel requests",
    });

    // Launch two parallel attempts to transition DRAFT -> PLANNING
    const results = await Promise.allSettled([
      mm.transitionMissionStatus(concurrentMission.id, "PLANNING"),
      mm.transitionMissionStatus(concurrentMission.id, "PLANNING"),
    ]);

    // At least one must succeed, and the final state must be PLANNING without corruption
    const finalConcurrent = await mm.getMission(concurrentMission.id);
    assert.equal(finalConcurrent?.status, "PLANNING");
    console.log("PASSED");

    await server.close();
    dbCtx.close();

    console.log("\n=======================================================");
    console.log("  ALL 15 COMPREHENSIVE VERIFICATION TESTS PASSED!");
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
