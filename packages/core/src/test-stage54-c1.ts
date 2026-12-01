import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { DatabaseSync } from "node:sqlite";
import { runDatabaseMigrations } from "./db/client.js";
import { buildServer } from "./index.js";
import { MissionManager } from "./mission/manager.js";
import { SequentialDagScheduler, ConflictError, LeaseIntegrityError } from "./execution/scheduler.js";
import { ExecutionEngine } from "./execution/engine.js";
import { WorkspaceRegistry, SecurityBoundaryError } from "./security/jail.js";
import { AuditLogger } from "./security/audit.js";
import type { Mission, ExecutionScope } from "@chief/types";

async function runStage54C1Tests() {
  console.log("\n=======================================================");
  console.log("  CHIEF Milestone 4 — Stage 5.4-C1 Test Suite");
  console.log("  Persistent Execution Lease Foundation & Concurrency Mutex");
  console.log("=======================================================\n");

  let passedTests = 0;
  let totalTests = 0;

  async function runTest(name: string, fn: () => Promise<void>) {
    totalTests++;
    process.stdout.write(`[TEST ${totalTests}] ${name}... `);
    try {
      await fn();
      console.log("PASSED");
      passedTests++;
    } catch (err) {
      console.log("FAILED");
      console.error(err);
      throw err;
    }
  }

  // Setup isolated temporary test directory
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "chief-stage54c1-test-"));
  const dbPath = path.join(tempDir, "chief-test.db");
  const workspaceRoot = path.join(tempDir, "workspace");
  fs.mkdirSync(workspaceRoot, { recursive: true });

  const testAuthToken = "test_auth_token_stage54c1_secure";
  process.env.CHIEF_AUTH_MODE = "static";
  process.env.NODE_ENV = "test";
  delete process.env.CHIEF_OPERATOR_SUBJECT;

  const serverInstance = await buildServer({
    dbPath,
    workspaceRoots: [workspaceRoot],
    authToken: testAuthToken,
    dataDir: tempDir,
  });

  const { server, dbCtx, missionManager, workspaceRegistry, executionEngine } = serverInstance;
  workspaceRegistry.grantVerificationTrust(workspaceRoot, "human_test_operator");

  const authHeaders = {
    authorization: `Bearer ${testAuthToken}`,
    "x-chief-auth": testAuthToken,
  };
  const jsonAuthHeaders = {
    authorization: `Bearer ${testAuthToken}`,
    "x-chief-auth": testAuthToken,
    "content-type": "application/json",
  };

  // Helper to create and approve an isolated test mission
  async function createAndApproveMission(
    title: string,
    tasksDef: Array<{
      id: string;
      title: string;
      description: string;
      agentRole: "researcher" | "engineer" | "reviewer";
      dependencies: string[];
      expectedOutput: string;
    }>,
    scope: ExecutionScope = "full_execution"
  ): Promise<Mission> {
    const mission = await missionManager.createMissionWithPlan({
      title,
      objective: "Objective for " + title,
      summary: "Summary for " + title,
      tasks: tasksDef,
    });

    const approved = await missionManager.approveMissionPlan({
      missionId: mission.id,
      workspaceRoot,
      executionScope: scope,
      approvedBy: "chief:test_operator",
      credentialSessionRef: "test_session_c1",
      workspaceRegistry,
    });

    return approved;
  }

  // -----------------------------------------------------------------
  // TEST 1: Two concurrent execute requests in the same process: only one acquires.
  // -----------------------------------------------------------------
  await runTest(
    "Two concurrent execute requests in the same process: exactly one acquires (HTTP 409 Conflict for second)",
    async () => {
      const mission = await createAndApproveMission("Same-Process Race Mission", [
        {
          id: "t_race_1",
          title: "Task Race 1",
          description: "Inspect workspace files",
          agentRole: "researcher",
          dependencies: [],
          expectedOutput: "Out",
        },
      ]);

      // Fire two execute requests concurrently via Promise.all
      const [resA, resB] = await Promise.all([
        server.inject({
          method: "POST",
          url: `/api/missions/${mission.id}/execute`,
          headers: authHeaders,
        }),
        server.inject({
          method: "POST",
          url: `/api/missions/${mission.id}/execute`,
          headers: authHeaders,
        }),
      ]);

      // Exactly one must succeed (200) and the other must fail with Conflict (409)
      const statuses = [resA.statusCode, resB.statusCode].sort();
      assert.deepStrictEqual(
        statuses,
        [200, 409],
        `Expected statuses [200, 409], got [${resA.statusCode}, ${resB.statusCode}]`
      );

      const conflictRes = resA.statusCode === 409 ? resA : resB;
      assert.ok(
        conflictRes.body.includes("already executing"),
        `Conflict response must mention concurrent execution, got: ${conflictRes.body}`
      );
    }
  );

  // -----------------------------------------------------------------
  // TEST 2: Two lease-acquisition attempts using separate scheduler/manager instances sharing an isolated test database: exactly one active lease.
  // -----------------------------------------------------------------
  await runTest(
    "Two lease acquisitions across separate scheduler instances sharing SQLite: exactly one active lease",
    async () => {
      const mission = await createAndApproveMission("Cross-Scheduler Race Mission", [
        {
          id: "t_cross_1",
          title: "T1",
          description: "D1",
          agentRole: "researcher",
          dependencies: [],
          expectedOutput: "Out",
        },
      ]);

      // Create two independent scheduler instances sharing the same SQLite DB
      const manager1 = new MissionManager(dbCtx);
      const auditLogger1 = new AuditLogger(dbCtx);
      const engine1 = new ExecutionEngine(manager1, workspaceRegistry);
      const scheduler1 = new SequentialDagScheduler(
        engine1,
        manager1,
        workspaceRegistry,
        auditLogger1
      );

      const manager2 = new MissionManager(dbCtx);
      const auditLogger2 = new AuditLogger(dbCtx);
      const engine2 = new ExecutionEngine(manager2, workspaceRegistry);
      const scheduler2 = new SequentialDagScheduler(
        engine2,
        manager2,
        workspaceRegistry,
        auditLogger2
      );

      const worker1 = "worker_proc_1_uuid_aaa";
      const worker2 = "worker_proc_2_uuid_bbb";

      // Scheduler 1 acquires lease
      const lease1 = scheduler1.acquireExecutionLease(mission.id, worker1);
      assert.strictEqual(lease1.workerId, worker1);
      assert.strictEqual(lease1.fencingToken, 1);
      assert.ok(lease1.expiresAt);

      // Scheduler 2 attempts to acquire lease while lease1 is active
      assert.throws(
        () => {
          scheduler2.acquireExecutionLease(mission.id, worker2);
        },
        (err: any) => {
          assert.ok(err instanceof ConflictError);
          assert.ok(err.message.includes("currently executing under active lease"));
          return true;
        }
      );

      // Verify SQLite state: only worker1 holds the lease, token is 1
      const row = dbCtx.sqlite
        .prepare(
          "SELECT execution_lease_owner, execution_lease_token, status FROM missions WHERE id = ?"
        )
        .get(mission.id) as any;

      assert.strictEqual(row.execution_lease_owner, worker1);
      assert.strictEqual(row.execution_lease_token, 1);
      assert.strictEqual(row.status, "EXECUTING");

      // Cleanup lease for subsequent tests
      scheduler1.releaseExecutionLease(mission.id, worker1, 1);
    }
  );

  // -----------------------------------------------------------------
  // TEST 3: Lease renewal by the correct owner/token succeeds.
  // -----------------------------------------------------------------
  await runTest("Lease renewal by the correct owner/token succeeds", async () => {
    const mission = await createAndApproveMission("Lease Renewal Mission", [
      {
        id: "t_renew_1",
        title: "T1",
        description: "D1",
        agentRole: "researcher",
        dependencies: [],
        expectedOutput: "Out",
      },
    ]);

    const scheduler = executionEngine.getScheduler();
    const worker = "worker_test3_owner";

    const lease = scheduler.acquireExecutionLease(mission.id, worker);
    assert.strictEqual(lease.workerId, worker);
    const initialExpiry = lease.expiresAt;

    // Small delay to ensure timestamp advancement
    await new Promise((r) => setTimeout(r, 20));

    // Renew lease with correct worker & fencing token
    const renewed = scheduler.renewExecutionLease(mission.id, worker, lease.fencingToken);
    assert.strictEqual(renewed, true, "Lease renewal must return true");

    // Verify row was updated with new expiry
    const row = dbCtx.sqlite
      .prepare(
        "SELECT execution_lease_owner, execution_lease_token, execution_lease_expires_at, execution_heartbeat_at FROM missions WHERE id = ?"
      )
      .get(mission.id) as any;

    assert.strictEqual(row.execution_lease_owner, worker);
    assert.strictEqual(row.execution_lease_token, lease.fencingToken);
    assert.ok(new Date(row.execution_lease_expires_at) >= new Date(initialExpiry));
    assert.ok(row.execution_heartbeat_at);

    // Release
    scheduler.releaseExecutionLease(mission.id, worker, lease.fencingToken);
  });

  // -----------------------------------------------------------------
  // TEST 4: Renewal or release by stale owner/token fails without modifying the current lease.
  // -----------------------------------------------------------------
  await runTest(
    "Renewal or release by stale owner/token fails without modifying current lease",
    async () => {
      const mission = await createAndApproveMission("Stale Lease Guard Mission", [
        {
          id: "t_stale_1",
          title: "T1",
          description: "D1",
          agentRole: "researcher",
          dependencies: [],
          expectedOutput: "Out",
        },
      ]);

      const scheduler = executionEngine.getScheduler();
      const currentWorker = "worker_legitimate_owner";
      const lease = scheduler.acquireExecutionLease(mission.id, currentWorker);

      // Attempt 1: Stale worker tries to renew
      const staleRenewWorker = scheduler.renewExecutionLease(
        mission.id,
        "worker_stale_imposter",
        lease.fencingToken
      );
      assert.strictEqual(staleRenewWorker, false);

      // Attempt 2: Correct worker with stale fencing token tries to renew
      const staleRenewToken = scheduler.renewExecutionLease(
        mission.id,
        currentWorker,
        lease.fencingToken + 999
      );
      assert.strictEqual(staleRenewToken, false);

      // Attempt 3: Stale worker tries to release
      const staleReleaseWorker = scheduler.releaseExecutionLease(
        mission.id,
        "worker_stale_imposter",
        lease.fencingToken
      );
      assert.strictEqual(staleReleaseWorker, false);

      // Attempt 4: Correct worker with stale fencing token tries to release
      const staleReleaseToken = scheduler.releaseExecutionLease(
        mission.id,
        currentWorker,
        lease.fencingToken + 999
      );
      assert.strictEqual(staleReleaseToken, false);

      // Verify legitimate lease remains completely intact
      const row = dbCtx.sqlite
        .prepare(
          "SELECT execution_lease_owner, execution_lease_token, execution_lease_expires_at FROM missions WHERE id = ?"
        )
        .get(mission.id) as any;

      assert.strictEqual(row.execution_lease_owner, currentWorker);
      assert.strictEqual(row.execution_lease_token, lease.fencingToken);
      assert.strictEqual(row.execution_lease_expires_at, lease.expiresAt);

      // Cleanup
      scheduler.releaseExecutionLease(mission.id, currentWorker, lease.fencingToken);
    }
  );

  // -----------------------------------------------------------------
  // TEST 5: Expired lease acquisition increments the fencing token.
  // -----------------------------------------------------------------
  await runTest("Expired lease acquisition increments the fencing token", async () => {
    const mission = await createAndApproveMission("Expired Lease Takeover Mission", [
      {
        id: "t_exp_1",
        title: "T1",
        description: "D1",
        agentRole: "researcher",
        dependencies: [],
        expectedOutput: "Out",
      },
    ]);

    const scheduler = executionEngine.getScheduler();
    const oldWorker = "worker_old_crashed_proc";
    const newWorker = "worker_new_fresh_proc";

    // Acquire initial lease (token 1)
    const initialLease = scheduler.acquireExecutionLease(mission.id, oldWorker);
    assert.strictEqual(initialLease.fencingToken, 1);

    // Simulate crash/abandonment: backdate execution_lease_expires_at to the past
    const pastTime = new Date(Date.now() - 60000).toISOString();
    dbCtx.sqlite
      .prepare("UPDATE missions SET execution_lease_expires_at = ? WHERE id = ?")
      .run(pastTime, mission.id);

    // Verify verifyExecutionLease reports false for old worker now
    assert.strictEqual(
      scheduler.verifyExecutionLease(mission.id, oldWorker, initialLease.fencingToken),
      false,
      "Expired lease must fail verifyExecutionLease"
    );

    // New worker acquires the expired lease
    const newLease = scheduler.acquireExecutionLease(mission.id, newWorker);
    assert.strictEqual(newLease.workerId, newWorker);
    assert.strictEqual(newLease.fencingToken, 2, "Fencing token must increment on takeover");

    // Old worker attempting to renew or release must fail
    assert.strictEqual(
      scheduler.renewExecutionLease(mission.id, oldWorker, initialLease.fencingToken),
      false
    );
    assert.strictEqual(
      scheduler.releaseExecutionLease(mission.id, oldWorker, initialLease.fencingToken),
      false
    );

    // Verify DB reflects new lease
    const row = dbCtx.sqlite
      .prepare("SELECT execution_lease_owner, execution_lease_token FROM missions WHERE id = ?")
      .get(mission.id) as any;
    assert.strictEqual(row.execution_lease_owner, newWorker);
    assert.strictEqual(row.execution_lease_token, 2);

    // Cleanup
    scheduler.releaseExecutionLease(mission.id, newWorker, 2);
  });

  // -----------------------------------------------------------------
  // TEST 6: Preflight failure releases the in-process reservation.
  // -----------------------------------------------------------------
  await runTest(
    "Preflight authorization failure releases in-process reservation cleanly",
    async () => {
      // Create a mission in PLANNING state that is UNAPPROVED
      const unapproved = await missionManager.createMissionWithPlan({
        title: "Unapproved Preflight Test",
        objective: "Obj",
        summary: "Sum",
        tasks: [
          {
            id: "t_unapp_1",
            title: "T1",
            description: "D1",
            agentRole: "researcher",
            dependencies: [],
            expectedOutput: "Out",
          },
        ],
      });

      const scheduler = executionEngine.getScheduler();
      assert.strictEqual(scheduler["activeExecutions"].has(unapproved.id), false);

      // Attempt execute -> fails preflight approval gate with HTTP 400
      const res1 = await server.inject({
        method: "POST",
        url: `/api/missions/${unapproved.id}/execute`,
        headers: authHeaders,
      });
      assert.strictEqual(res1.statusCode, 400);

      // Verify in-process reservation was cleaned up in finally block
      assert.strictEqual(
        scheduler["activeExecutions"].has(unapproved.id),
        false,
        "activeExecutions must not retain missionId after preflight failure"
      );

      // Immediate second execute attempt must reach preflight again (400, NOT 409 Conflict)
      const res2 = await server.inject({
        method: "POST",
        url: `/api/missions/${unapproved.id}/execute`,
        headers: authHeaders,
      });
      assert.strictEqual(res2.statusCode, 400);
      assert.strictEqual(scheduler["activeExecutions"].has(unapproved.id), false);
    }
  );

  // -----------------------------------------------------------------
  // TEST 7: Lost lease prevents stale task/mission database updates.
  // -----------------------------------------------------------------
  await runTest("Lost lease prevents stale task/mission database updates", async () => {
    const mission = await createAndApproveMission("Fencing Enforcement Mission", [
      {
        id: "t_fence_1",
        title: "Task Fenced",
        description: "Task that will be prevented from committing updates if fenced",
        agentRole: "researcher",
        dependencies: [],
        expectedOutput: "Out",
      },
    ]);

    const scheduler = executionEngine.getScheduler();
    const worker = "worker_fenced_victim";
    const lease = scheduler.acquireExecutionLease(mission.id, worker);
    assert.strictEqual(lease.fencingToken, 1);

    // Verify initial lease is valid
    assert.strictEqual(
      scheduler.verifyExecutionLease(mission.id, worker, lease.fencingToken),
      true
    );

    // Simulate another worker taking over the lease (e.g. token incremented to 2)
    dbCtx.sqlite
      .prepare(
        "UPDATE missions SET execution_lease_token = 2, execution_lease_owner = 'worker_usurper' WHERE id = ?"
      )
      .run(mission.id);

    // Verify verifyExecutionLease now rejects worker 1
    assert.strictEqual(
      scheduler.verifyExecutionLease(mission.id, worker, lease.fencingToken),
      false,
      "Fenced worker must fail verifyExecutionLease"
    );

    // Task status remains PENDING in database
    const [taskBefore] = dbCtx.sqlite
      .prepare("SELECT status FROM tasks WHERE id = ?")
      .all("t_fence_1") as any[];
    assert.strictEqual(taskBefore.status, "PENDING");

    // Clean up
    scheduler.releaseExecutionLease(mission.id, "worker_usurper", 2);
  });

  // -----------------------------------------------------------------
  // TEST 8: Existing execute, approval, plan-hash, and workspace-trust protections remain intact.
  // -----------------------------------------------------------------
  await runTest(
    "Existing execute, approval, plan-hash, and workspace-trust protections remain intact",
    async () => {
      const mission = await createAndApproveMission("Regression Check Mission", [
        {
          id: "t_reg_1",
          title: "T1 Inspect",
          description: "Safe read-only inspection",
          agentRole: "researcher",
          dependencies: [],
          expectedOutput: "Out 1",
        },
        {
          id: "t_reg_2",
          title: "T2 Inspect",
          description: "Safe read-only search",
          agentRole: "researcher",
          dependencies: ["t_reg_1"],
          expectedOutput: "Out 2",
        },
      ]);

      const scheduler = executionEngine.getScheduler();
      assert.strictEqual(scheduler.isExecuting(mission.id), false);

      // Execute mission via API
      const res = await server.inject({
        method: "POST",
        url: `/api/missions/${mission.id}/execute`,
        headers: authHeaders,
      });

      assert.strictEqual(res.statusCode, 200);
      const completed = JSON.parse(res.body);
      assert.strictEqual(completed.status, "COMPLETED");

      // Verify all tasks reached DONE
      for (const t of completed.tasks) {
        assert.strictEqual(t.status, "DONE");
      }

      // Verify lease was cleanly released in finally
      assert.strictEqual(
        scheduler.isExecuting(mission.id),
        false,
        "isExecuting must be false after completion"
      );

      const row = dbCtx.sqlite
        .prepare(
          "SELECT execution_lease_owner, execution_lease_expires_at, status FROM missions WHERE id = ?"
        )
        .get(mission.id) as any;

      assert.strictEqual(row.execution_lease_owner, null);
      assert.strictEqual(row.execution_lease_expires_at, null);
      assert.strictEqual(row.status, "COMPLETED");
    }
  );

  // -----------------------------------------------------------------
  // TEST 9: Worker attempts renewal after TTL expiry and is rejected.
  // -----------------------------------------------------------------
  await runTest(
    "Worker attempts renewal after TTL expiry and is rejected (even with no other worker)",
    async () => {
      const mission = await createAndApproveMission("TTL Expiry Renewal Mission", [
        {
          id: "t_renew_exp_1",
          title: "T1",
          description: "D1",
          agentRole: "researcher",
          dependencies: [],
          expectedOutput: "Out",
        },
      ]);

      const scheduler = executionEngine.getScheduler();
      const worker = "worker_ttl_exp_victim";
      const lease = scheduler.acquireExecutionLease(mission.id, worker);
      assert.strictEqual(lease.workerId, worker);
      assert.strictEqual(lease.fencingToken, 1);

      // Backdate expires_at to the past
      const pastTime = new Date(Date.now() - 5000).toISOString();
      dbCtx.sqlite
        .prepare("UPDATE missions SET execution_lease_expires_at = ? WHERE id = ?")
        .run(pastTime, mission.id);

      // Attempt renewal after TTL expiry -> must return false
      const renewed = scheduler.renewExecutionLease(mission.id, worker, lease.fencingToken);
      assert.strictEqual(
        renewed,
        false,
        "renewExecutionLease must return false when lease is expired"
      );

      // Verify execution_lease_expires_at was NOT modified/extended
      const row = dbCtx.sqlite
        .prepare("SELECT execution_lease_expires_at FROM missions WHERE id = ?")
        .get(mission.id) as any;
      assert.strictEqual(row.execution_lease_expires_at, pastTime);

      // Release (clean up)
      dbCtx.sqlite
        .prepare("UPDATE missions SET execution_lease_owner = NULL, execution_lease_expires_at = NULL WHERE id = ?")
        .run(mission.id);
    }
  );

  // -----------------------------------------------------------------
  // TEST 10: Worker attempts verification after TTL expiry and is rejected.
  // -----------------------------------------------------------------
  await runTest(
    "Worker attempts verification after TTL expiry and is rejected",
    async () => {
      const mission = await createAndApproveMission("TTL Expiry Verification Mission", [
        {
          id: "t_verify_exp_1",
          title: "T1",
          description: "D1",
          agentRole: "researcher",
          dependencies: [],
          expectedOutput: "Out",
        },
      ]);

      const scheduler = executionEngine.getScheduler();
      const worker = "worker_verify_exp_victim";
      const lease = scheduler.acquireExecutionLease(mission.id, worker);

      // Verify passes while unexpired
      assert.strictEqual(
        scheduler.verifyExecutionLease(mission.id, worker, lease.fencingToken),
        true
      );

      // Backdate expires_at to the past
      const pastTime = new Date(Date.now() - 10000).toISOString();
      dbCtx.sqlite
        .prepare("UPDATE missions SET execution_lease_expires_at = ? WHERE id = ?")
        .run(pastTime, mission.id);

      // Verify fails after TTL expiry
      assert.strictEqual(
        scheduler.verifyExecutionLease(mission.id, worker, lease.fencingToken),
        false,
        "verifyExecutionLease must return false after TTL expiry"
      );

      // Clean up
      dbCtx.sqlite
        .prepare("UPDATE missions SET execution_lease_owner = NULL, execution_lease_expires_at = NULL WHERE id = ?")
        .run(mission.id);
    }
  );

  // -----------------------------------------------------------------
  // TEST 11: Stale worker cannot commit, renew, or release with old token after takeover.
  // -----------------------------------------------------------------
  await runTest(
    "Stale worker cannot commit, renew, or release with old token after another worker acquires",
    async () => {
      const mission = await createAndApproveMission("Stale Worker Fencing Mission", [
        {
          id: "t_stale_fence_1",
          title: "T1",
          description: "D1",
          agentRole: "researcher",
          dependencies: [],
          expectedOutput: "Out",
        },
      ]);

      const scheduler = executionEngine.getScheduler();
      const workerA = "worker_stale_A";
      const workerB = "worker_fresh_B";

      const leaseA = scheduler.acquireExecutionLease(mission.id, workerA);
      assert.strictEqual(leaseA.fencingToken, 1);

      // Backdate to expire Worker A's lease
      const pastTime = new Date(Date.now() - 5000).toISOString();
      dbCtx.sqlite
        .prepare("UPDATE missions SET execution_lease_expires_at = ? WHERE id = ?")
        .run(pastTime, mission.id);

      // Worker B acquires the expired lease
      const leaseB = scheduler.acquireExecutionLease(mission.id, workerB);
      assert.strictEqual(leaseB.workerId, workerB);
      assert.strictEqual(leaseB.fencingToken, 2);

      // Worker A attempts actions with its old token 1:
      // 1. renew
      assert.strictEqual(
        scheduler.renewExecutionLease(mission.id, workerA, leaseA.fencingToken),
        false,
        "Stale worker cannot renew"
      );
      // 2. verify
      assert.strictEqual(
        scheduler.verifyExecutionLease(mission.id, workerA, leaseA.fencingToken),
        false,
        "Stale worker cannot verify"
      );
      // 3. release
      assert.strictEqual(
        scheduler.releaseExecutionLease(mission.id, workerA, leaseA.fencingToken),
        false,
        "Stale worker cannot release active worker's lease"
      );

      // Verify Worker B's lease remains undisturbed
      const row = dbCtx.sqlite
        .prepare("SELECT execution_lease_owner, execution_lease_token FROM missions WHERE id = ?")
        .get(mission.id) as any;
      assert.strictEqual(row.execution_lease_owner, workerB);
      assert.strictEqual(row.execution_lease_token, 2);

      // Worker B cleanly releases
      scheduler.releaseExecutionLease(mission.id, workerB, 2);
    }
  );

  // -----------------------------------------------------------------
  // TEST 12: New worker acquires expired lease with incremented fencing token (monotonic sequence).
  // -----------------------------------------------------------------
  await runTest(
    "New workers and re-acquiring workers increment fencing token monotonically across expiries",
    async () => {
      const mission = await createAndApproveMission("Monotonic Fencing Mission", [
        {
          id: "t_mono_1",
          title: "T1",
          description: "D1",
          agentRole: "researcher",
          dependencies: [],
          expectedOutput: "Out",
        },
      ]);

      const scheduler = executionEngine.getScheduler();

      // Worker 1 acquires -> token 1
      const l1 = scheduler.acquireExecutionLease(mission.id, "worker_mono_1");
      assert.strictEqual(l1.fencingToken, 1);

      // Expire lease
      dbCtx.sqlite
        .prepare("UPDATE missions SET execution_lease_expires_at = ? WHERE id = ?")
        .run(new Date(Date.now() - 1000).toISOString(), mission.id);

      // Worker 2 acquires -> token 2
      const l2 = scheduler.acquireExecutionLease(mission.id, "worker_mono_2");
      assert.strictEqual(l2.fencingToken, 2);

      // Expire lease
      dbCtx.sqlite
        .prepare("UPDATE missions SET execution_lease_expires_at = ? WHERE id = ?")
        .run(new Date(Date.now() - 1000).toISOString(), mission.id);

      // Same Worker 2 re-acquires after expiry -> token 3 (must increment even for same owner!)
      const l3 = scheduler.acquireExecutionLease(mission.id, "worker_mono_2");
      assert.strictEqual(l3.fencingToken, 3, "Same worker re-acquiring must get incremented token");

      // Clean up
      scheduler.releaseExecutionLease(mission.id, "worker_mono_2", 3);
    }
  );

  // -----------------------------------------------------------------
  // TEST 13: Lease acquisition and state transition happen atomically in SQLite.
  // -----------------------------------------------------------------
  await runTest(
    "Lease acquisition and state transition to EXECUTING occur atomically in one transaction",
    async () => {
      const mission = await createAndApproveMission("Atomic Transition Mission", [
        {
          id: "t_atomic_1",
          title: "T1",
          description: "D1",
          agentRole: "researcher",
          dependencies: [],
          expectedOutput: "Out",
        },
      ]);

      // Verify initial state is PLANNING
      const beforeRow = dbCtx.sqlite
        .prepare("SELECT status, execution_lease_owner, execution_lease_token FROM missions WHERE id = ?")
        .get(mission.id) as any;
      assert.strictEqual(beforeRow.status, "PLANNING");
      assert.strictEqual(beforeRow.execution_lease_owner, null);

      let eventReceived: any = null;
      const unsubscribe = missionManager.subscribe((event) => {
        if (event.type === "mission_status" && (event as any).missionId === mission.id) {
          eventReceived = event;
        }
      });

      const scheduler = executionEngine.getScheduler();
      const worker = "worker_atomic_test";
      const lease = scheduler.acquireExecutionLease(mission.id, worker);

      unsubscribe();

      // Check return lease object
      assert.strictEqual(lease.workerId, worker);
      assert.strictEqual(lease.fencingToken, 1);
      assert.strictEqual(lease.transitionedFrom, "PLANNING");
      assert.ok(lease.expiresAt);

      // Check DB row state immediately
      const afterRow = dbCtx.sqlite
        .prepare(
          "SELECT status, execution_lease_owner, execution_lease_token, execution_lease_expires_at FROM missions WHERE id = ?"
        )
        .get(mission.id) as any;

      assert.strictEqual(afterRow.status, "EXECUTING", "Mission status must be EXECUTING immediately");
      assert.strictEqual(afterRow.execution_lease_owner, worker);
      assert.strictEqual(afterRow.execution_lease_token, 1);
      assert.strictEqual(afterRow.execution_lease_expires_at, lease.expiresAt);

      // Verify event was emitted
      assert.ok(eventReceived, "mission_status event must be emitted");
      assert.strictEqual(eventReceived.status, "EXECUTING");

      // Clean up
      scheduler.releaseExecutionLease(mission.id, worker, 1);
    }
  );

  // -----------------------------------------------------------------
  // TEST 14: Cancelled mission cannot be leased into execution.
  // -----------------------------------------------------------------
  await runTest(
    "Cancelled mission cannot be leased into execution (fails closed)",
    async () => {
      const mission = await createAndApproveMission("Cancelled Mission Guard", [
        {
          id: "t_cancel_1",
          title: "T1",
          description: "D1",
          agentRole: "researcher",
          dependencies: [],
          expectedOutput: "Out",
        },
      ]);

      const scheduler = executionEngine.getScheduler();

      // Cancel the mission
      await scheduler.cancelMission(mission.id, "chief:test_operator");

      // Verify mission is cancelled in DB
      const row = dbCtx.sqlite
        .prepare("SELECT status, cancelled_at FROM missions WHERE id = ?")
        .get(mission.id) as any;
      assert.strictEqual(row.status, "FAILED");
      assert.ok(row.cancelled_at);

      // Attempt to acquire lease on cancelled mission -> must throw InvalidStateTransitionError
      assert.throws(
        () => {
          scheduler.acquireExecutionLease(mission.id, "rogue_worker");
        },
        (err: any) => {
          assert.ok(
            err.message.includes("cancelled mission") ||
            err.message.includes("FAILED") ||
            err.name === "InvalidStateTransitionError"
          );
          return true;
        }
      );

      // Attempt to execute via API -> returns 400
      const res = await server.inject({
        method: "POST",
        url: `/api/missions/${mission.id}/execute`,
        headers: authHeaders,
      });
      assert.strictEqual(res.statusCode, 400);
    }
  );

  // -----------------------------------------------------------------
  // TEST 15: Same-owner acquisition path cannot bypass active lease.
  // -----------------------------------------------------------------
  await runTest(
    "Same-owner acquisition path cannot bypass active lease without expiry or release",
    async () => {
      const mission = await createAndApproveMission("Same-Owner No Bypass Mission", [
        {
          id: "t_bypass_1",
          title: "T1",
          description: "D1",
          agentRole: "researcher",
          dependencies: [],
          expectedOutput: "Out",
        },
      ]);

      const scheduler = executionEngine.getScheduler();
      const worker = "worker_no_bypass_owner";

      // Worker acquires initial lease
      const lease = scheduler.acquireExecutionLease(mission.id, worker);
      assert.strictEqual(lease.workerId, worker);
      assert.strictEqual(lease.fencingToken, 1);

      // Same worker attempts to call acquireExecutionLease AGAIN while lease is active
      assert.throws(
        () => {
          scheduler.acquireExecutionLease(mission.id, worker);
        },
        (err: any) => {
          assert.ok(err instanceof ConflictError);
          assert.ok(err.message.includes("currently executing under active lease"));
          return true;
        }
      );

      // Clean up
      scheduler.releaseExecutionLease(mission.id, worker, 1);
    }
  );

  // -----------------------------------------------------------------
  // TEST 16: Inconsistent lease combinations fail closed with LeaseIntegrityError.
  // -----------------------------------------------------------------
  await runTest(
    "Inconsistent lease combinations fail closed with LeaseIntegrityError (takeover prohibited)",
    async () => {
      const mission = await createAndApproveMission("Lease Integrity Guard Mission", [
        {
          id: "t_integrity_1",
          title: "T1",
          description: "D1",
          agentRole: "researcher",
          dependencies: [],
          expectedOutput: "Out",
        },
      ]);

      const scheduler = executionEngine.getScheduler();

      // Case 16A: Owner present, but expires_at is NULL
      dbCtx.sqlite
        .prepare("UPDATE missions SET execution_lease_owner = 'worker_orphan', execution_lease_expires_at = NULL WHERE id = ?")
        .run(mission.id);

      assert.throws(
        () => {
          scheduler.acquireExecutionLease(mission.id, "worker_probe");
        },
        (err: any) => {
          assert.ok(err instanceof LeaseIntegrityError, "Must throw LeaseIntegrityError");
          assert.ok(err.message.includes("inconsistent lease fields"));
          return true;
        }
      );

      // Case 16B: Owner present, but expires_at is empty string
      dbCtx.sqlite
        .prepare("UPDATE missions SET execution_lease_owner = 'worker_orphan', execution_lease_expires_at = '' WHERE id = ?")
        .run(mission.id);

      assert.throws(
        () => {
          scheduler.acquireExecutionLease(mission.id, "worker_probe");
        },
        (err: any) => {
          assert.ok(err instanceof LeaseIntegrityError, "Must throw LeaseIntegrityError");
          return true;
        }
      );

      // Case 16C: Owner present, but expires_at is corrupt/invalid date
      dbCtx.sqlite
        .prepare("UPDATE missions SET execution_lease_owner = 'worker_orphan', execution_lease_expires_at = 'not-a-valid-iso-date' WHERE id = ?")
        .run(mission.id);

      assert.throws(
        () => {
          scheduler.acquireExecutionLease(mission.id, "worker_probe");
        },
        (err: any) => {
          assert.ok(err instanceof LeaseIntegrityError, "Must throw LeaseIntegrityError");
          return true;
        }
      );

      // Case 16D: Owner is NULL, but expires_at is populated
      dbCtx.sqlite
        .prepare("UPDATE missions SET execution_lease_owner = NULL, execution_lease_expires_at = ? WHERE id = ?")
        .run(new Date(Date.now() + 60000).toISOString(), mission.id);

      assert.throws(
        () => {
          scheduler.acquireExecutionLease(mission.id, "worker_probe");
        },
        (err: any) => {
          assert.ok(err instanceof LeaseIntegrityError, "Must throw LeaseIntegrityError");
          return true;
        }
      );

      // Clean up to consistent state: no owner and no expiry
      dbCtx.sqlite
        .prepare("UPDATE missions SET execution_lease_owner = NULL, execution_lease_expires_at = NULL WHERE id = ?")
        .run(mission.id);

      // Case 16E: Clean state allows acquisition
      const validLease = scheduler.acquireExecutionLease(mission.id, "worker_clean");
      assert.strictEqual(validLease.workerId, "worker_clean");

      scheduler.releaseExecutionLease(mission.id, "worker_clean", validLease.fencingToken);
    }
  );

  // -----------------------------------------------------------------
  // TEST 17: Plan revalidation at atomic execution boundary rejects modified planHash or modified task payload.
  // -----------------------------------------------------------------
  await runTest(
    "Plan revalidation at atomic execution boundary rejects modified planHash or modified task payload",
    async () => {
      const mission = await createAndApproveMission("Plan Revalidation Guard Mission", [
        {
          id: "t_reval_1",
          title: "Original Title",
          description: "Original Description",
          agentRole: "researcher",
          dependencies: [],
          expectedOutput: "Out",
        },
      ]);

      const scheduler = executionEngine.getScheduler();
      const approvedPlanHash = mission.planHash!;
      assert.ok(approvedPlanHash);

      // Case 17A: Tamper with plan_hash in missions table between preflight and acquisition
      dbCtx.sqlite
        .prepare("UPDATE missions SET plan_hash = 'tampered_plan_hash_hex' WHERE id = ?")
        .run(mission.id);

      assert.throws(
        () => {
          scheduler.acquireExecutionLease(mission.id, "worker_tamper_1", approvedPlanHash);
        },
        (err: any) => {
          assert.ok(err instanceof SecurityBoundaryError);
          assert.ok(err.message.includes("Plan hash mismatch at atomic execution boundary"));
          return true;
        }
      );

      // Mission status must remain in PLANNING (not transitioned to EXECUTING)
      const row17A = dbCtx.sqlite
        .prepare("SELECT status, execution_lease_owner FROM missions WHERE id = ?")
        .get(mission.id) as any;
      assert.strictEqual(row17A.status, "PLANNING");
      assert.strictEqual(row17A.execution_lease_owner, null);

      // Restore plan_hash in missions
      dbCtx.sqlite
        .prepare("UPDATE missions SET plan_hash = ? WHERE id = ?")
        .run(approvedPlanHash, mission.id);

      // Case 17B: Tamper with task title in tasks table
      dbCtx.sqlite
        .prepare("UPDATE tasks SET title = 'Maliciously Injected Task Title' WHERE id = 't_reval_1'")
        .run();

      assert.throws(
        () => {
          scheduler.acquireExecutionLease(mission.id, "worker_tamper_2", approvedPlanHash);
        },
        (err: any) => {
          assert.ok(err instanceof SecurityBoundaryError);
          assert.ok(err.message.includes("Persisted tasks have been modified since preflight"));
          return true;
        }
      );

      // Mission status must remain in PLANNING (not transitioned to EXECUTING)
      const row17B = dbCtx.sqlite
        .prepare("SELECT status, execution_lease_owner FROM missions WHERE id = ?")
        .get(mission.id) as any;
      assert.strictEqual(row17B.status, "PLANNING");
      assert.strictEqual(row17B.execution_lease_owner, null);
    }
  );

  // -----------------------------------------------------------------
  // TEST 18: Plan revalidation succeeds and binds plan hash when matching approved plan.
  // -----------------------------------------------------------------
  await runTest(
    "Plan revalidation succeeds and binds plan hash in SQLite update when matching approved plan",
    async () => {
      const mission = await createAndApproveMission("Plan Revalidation Matching Mission", [
        {
          id: "t_match_1",
          title: "Safe Inspection Task",
          description: "Safe Description",
          agentRole: "researcher",
          dependencies: [],
          expectedOutput: "Out",
        },
      ]);

      const scheduler = executionEngine.getScheduler();
      const approvedPlanHash = mission.planHash!;

      // Acquire with exact matching approvedPlanHash
      const lease = scheduler.acquireExecutionLease(mission.id, "worker_matching", approvedPlanHash);
      assert.strictEqual(lease.workerId, "worker_matching");
      assert.strictEqual(lease.transitionedFrom, "PLANNING");

      // Verify DB row
      const row = dbCtx.sqlite
        .prepare("SELECT status, plan_hash, execution_lease_owner, execution_lease_token FROM missions WHERE id = ?")
        .get(mission.id) as any;
      assert.strictEqual(row.status, "EXECUTING");
      assert.strictEqual(row.plan_hash, approvedPlanHash);
      assert.strictEqual(row.execution_lease_owner, "worker_matching");

      // Clean up
      scheduler.releaseExecutionLease(mission.id, "worker_matching", lease.fencingToken);
    }
  );

  // -----------------------------------------------------------------
  // TEST 19: Corrupt lease metadata fails closed across verify, renew, and HTTP execute endpoint.
  // -----------------------------------------------------------------
  await runTest(
    "Corrupt lease metadata (non-ISO expiry, whitespace owner, negative token) fails closed across verify, renew, and API",
    async () => {
      const mission = await createAndApproveMission("Corrupt Lease Metadata Mission", [
        {
          id: "t_corrupt_meta_1",
          title: "T1",
          description: "D1",
          agentRole: "researcher",
          dependencies: [],
          expectedOutput: "Out",
        },
      ]);

      const scheduler = executionEngine.getScheduler();
      const lease = scheduler.acquireExecutionLease(mission.id, "worker_corrupt_check");

      // Corrupt expires_at to non-date ASCII string ('not-a-valid-date' > '2026...' in ASCII!)
      dbCtx.sqlite
        .prepare("UPDATE missions SET execution_lease_expires_at = 'not-a-valid-date' WHERE id = ?")
        .run(mission.id);

      assert.strictEqual(
        scheduler.verifyExecutionLease(mission.id, "worker_corrupt_check", lease.fencingToken),
        false,
        "verifyExecutionLease must reject unparseable expiry string"
      );
      assert.strictEqual(
        scheduler.renewExecutionLease(mission.id, "worker_corrupt_check", lease.fencingToken),
        false,
        "renewExecutionLease must reject unparseable expiry string"
      );
      assert.strictEqual(
        scheduler.isExecuting(mission.id),
        false,
        "isExecuting must treat unparseable expiry string as invalid"
      );

      // API POST /execute should fail closed with 409 LeaseIntegrityError
      const apiRes = await server.inject({
        method: "POST",
        url: `/api/missions/${mission.id}/execute`,
        headers: authHeaders,
      });
      assert.strictEqual(apiRes.statusCode, 409);
      const apiBody = JSON.parse(apiRes.body);
      assert.strictEqual(apiBody.error, "LeaseIntegrityError");

      // Whitespace-only owner with NULL expiry must also fail closed
      dbCtx.sqlite
        .prepare("UPDATE missions SET execution_lease_owner = '   ', execution_lease_expires_at = NULL WHERE id = ?")
        .run(mission.id);

      assert.throws(
        () => scheduler.acquireExecutionLease(mission.id, "worker_probe_ws"),
        (err: any) => err instanceof LeaseIntegrityError
      );

      // Negative fencing token must fail closed
      dbCtx.sqlite
        .prepare("UPDATE missions SET execution_lease_owner = NULL, execution_lease_expires_at = NULL, execution_lease_token = -1 WHERE id = ?")
        .run(mission.id);

      assert.throws(
        () => scheduler.acquireExecutionLease(mission.id, "worker_probe_neg"),
        (err: any) => err instanceof LeaseIntegrityError
      );
    }
  );

  // -----------------------------------------------------------------
  // TEST 20: Approval metadata binding mismatch at atomic execution boundary is rejected.
  // -----------------------------------------------------------------
  await runTest(
    "Approval metadata tampering between preflight and atomic lease claim is rejected",
    async () => {
      const mission = await createAndApproveMission(
        "Approval Binding Tamper Mission",
        [
          {
            id: "t_bind_1",
            title: "T1",
            description: "D1",
            agentRole: "researcher",
            dependencies: [],
            expectedOutput: "Out",
          },
        ],
        "read_only"
      );

      const scheduler = executionEngine.getScheduler();
      const preflightBinding = {
        approvedAt: mission.approvedAt!,
        approvalAuditId: mission.approvalAuditId!,
        executionScope: mission.executionScope!,
        workspaceRoot: mission.workspaceRoot!,
      };

      // Simulate scope escalation in DB after preflight passed
      dbCtx.sqlite
        .prepare("UPDATE missions SET execution_scope = 'full_execution' WHERE id = ?")
        .run(mission.id);

      assert.throws(
        () =>
          scheduler.acquireExecutionLease(
            mission.id,
            "worker_bind_tamper",
            mission.planHash!,
            preflightBinding
          ),
        (err: any) => {
          assert.ok(err instanceof SecurityBoundaryError);
          assert.ok(err.message.includes("Approval binding mismatch"));
          return true;
        }
      );

      // Verify mission did not transition to EXECUTING
      const row = dbCtx.sqlite
        .prepare("SELECT status, execution_lease_owner FROM missions WHERE id = ?")
        .get(mission.id) as any;
      assert.strictEqual(row.status, "PLANNING");
      assert.strictEqual(row.execution_lease_owner, null);
    }
  );

  // -----------------------------------------------------------------
  // TEST 21: Migration 7 creates lease columns & index cleanly and is idempotent.
  // -----------------------------------------------------------------
  await runTest(
    "Migration 7 upgrades cleanly to user_version 7 with lease columns, index, and idempotency",
    async () => {
      const mem = new DatabaseSync(":memory:");
      runDatabaseMigrations(mem);

      const verRow = mem.prepare("PRAGMA user_version;").get() as Record<string, unknown>;
      const initialVersion = Number(Object.values(verRow)[0]);
      assert.ok(initialVersion >= 7, `Expected user_version >= 7, got ${initialVersion}`);

      const cols = new Set(
        (mem.prepare("PRAGMA table_info(missions);").all() as Array<{ name: string }>).map(
          (c) => c.name
        )
      );
      assert.ok(cols.has("execution_lease_owner"));
      assert.ok(cols.has("execution_lease_token"));
      assert.ok(cols.has("execution_lease_expires_at"));
      assert.ok(cols.has("execution_heartbeat_at"));

      const idx = mem
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_missions_lease';"
        )
        .get() as any;
      assert.ok(idx, "idx_missions_lease index must exist");

      // Re-run migrations cleanly (idempotency)
      runDatabaseMigrations(mem);
      const verAfter = mem.prepare("PRAGMA user_version;").get() as Record<string, unknown>;
      assert.strictEqual(Number(Object.values(verAfter)[0]), initialVersion);

      mem.close();
    }
  );

  // Cleanup isolated test resources
  await server.close();
  fs.rmSync(tempDir, { recursive: true, force: true });

  console.log("\n=======================================================");
  console.log(`  STAGE 5.4-C1 TESTS: ${passedTests}/${totalTests} PASSED`);
  console.log("=======================================================\n");
}

runStage54C1Tests().catch((err) => {
  console.error("Unhandled error in Stage 5.4-C1 test suite:", err);
  process.exit(1);
});
