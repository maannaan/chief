import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { DatabaseSync } from "node:sqlite";
import { buildServer } from "./index.js";
import { runDatabaseMigrations } from "./db/client.js";
import { computePlanHash } from "./execution/plan-hash.js";
import { MAX_TASK_RETRIES, type ExecutionScope, type Mission } from "@chief/types";

async function runStage54DTests() {
  console.log("\n=======================================================");
  console.log("  CHIEF Milestone 4 — Stage 5.4-D Test Suite");
  console.log("  Retry, Cancellation, Dependency Recovery & Reopen");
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

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "chief-stage54d-test-"));
  const dbPath = path.join(tempDir, "chief-test.db");
  const workspaceRoot = path.join(tempDir, "workspace");
  fs.mkdirSync(workspaceRoot, { recursive: true });
  fs.writeFileSync(path.join(workspaceRoot, "readme.txt"), "stage54d initial\n", "utf8");

  const testAuthToken = "test_auth_token_stage54d_secure";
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
    executionScope: ExecutionScope = "full_execution"
  ): Promise<Mission> {
    const mission = await missionManager.createMissionWithPlan({
      title,
      objective: `Verify ${title}`,
      summary: "Stage 5.4-D test mission",
      tasks: tasksDef,
    });
    const planHash = computePlanHash(mission);
    return missionManager.approveMissionPlan({
      missionId: mission.id,
      workspaceRoot,
      executionScope,
      approvedBy: "human_test_operator",
      credentialSessionRef: "cred_stage54d",
      workspaceRegistry,
      expectedPlanHash: planHash,
    });
  }

  // -----------------------------------------------------------------
  // TEST 1: Migration 8 & cancellation backfill integrity
  // -----------------------------------------------------------------
  await runTest(
    "Migration 8 upgrades v7 database cleanly, backfills cancellation history, and is idempotent",
    async () => {
      const mem = new DatabaseSync(":memory:");
      // Initialize full schema, then simulate v7 row before Migration 8
      runDatabaseMigrations(mem);
      const ver = Number(
        Object.values(mem.prepare("PRAGMA user_version;").get() as Record<string, unknown>)[0]
      );
      assert.ok(ver >= 8, `Expected user_version >= 8, got ${ver}`);

      const mCols = new Set(
        (mem.prepare("PRAGMA table_info(missions);").all() as Array<{ name: string }>).map(
          (c) => c.name
        )
      );
      assert.ok(mCols.has("last_cancelled_at"));
      assert.ok(mCols.has("cancellation_count"));
      assert.ok(mCols.has("reopened_at"));
      assert.ok(mCols.has("reopened_by"));
      assert.ok(mCols.has("reopen_count"));

      const tCols = new Set(
        (mem.prepare("PRAGMA table_info(tasks);").all() as Array<{ name: string }>).map(
          (c) => c.name
        )
      );
      assert.ok(tCols.has("started_at"));

      // Simulate legacy v7 cancelled mission without history fields and re-run Migration 8
      const legacyCancelAt = "2026-11-30T10:00:00.000Z";
      mem
        .prepare(
          `INSERT INTO missions (id, title, objective, status, created_at, cancelled_at)
           VALUES ('m_legacy_v7', 'Legacy Cancelled', 'Test', 'FAILED', '2026-11-30T09:00:00.000Z', ?)`
        )
        .run(legacyCancelAt);
      mem.exec("PRAGMA user_version = 7;");

      runDatabaseMigrations(mem);

      const migrated = mem
        .prepare(
          "SELECT last_cancelled_at, cancellation_count FROM missions WHERE id = 'm_legacy_v7'"
        )
        .get() as any;
      assert.strictEqual(migrated.last_cancelled_at, legacyCancelAt);
      assert.strictEqual(migrated.cancellation_count, 1);

      // Re-run idempotently
      runDatabaseMigrations(mem);
      const verAfter = Number(
        Object.values(mem.prepare("PRAGMA user_version;").get() as Record<string, unknown>)[0]
      );
      assert.ok(verAfter >= 8, `Expected user_version >= 8, got ${verAfter}`);
      mem.close();
    }
  );

  // -----------------------------------------------------------------
  // TEST 2: Cancelled mission retry rejection (never leaves PLANNING + cancelledAt)
  // -----------------------------------------------------------------
  await runTest(
    "Retrying any failed task on a cancelled mission is rejected and preserves FAILED + cancelledAt",
    async () => {
      const mission = await createAndApproveMission("Cancelled Retry Block Mission", [
        {
          id: "t_d_cancel_retry",
          title: "Task to Cancel",
          description: "Read file",
          agentRole: "researcher",
          dependencies: [],
          expectedOutput: "Out",
        },
      ]);

      const cancelRes = await server.inject({
        method: "POST",
        url: `/api/missions/${mission.id}/cancel`,
        headers: authHeaders,
      });
      assert.strictEqual(cancelRes.statusCode, 200);

      const retryRes = await server.inject({
        method: "POST",
        url: "/api/tasks/t_d_cancel_retry/retry",
        headers: authHeaders,
        payload: { confirmed: true },
      });
      assert.strictEqual(retryRes.statusCode, 400);
      assert.ok(retryRes.body.includes("InvalidStateTransition"));
      assert.ok(retryRes.body.includes("reopen"));

      const afterMission = await missionManager.getMission(mission.id);
      assert.strictEqual(afterMission?.status, "FAILED");
      assert.ok(afterMission?.cancelledAt);
      assert.strictEqual(afterMission?.tasks[0].status, "FAILED");
      assert.strictEqual(afterMission?.tasks[0].retryCount, 0);
    }
  );

  // -----------------------------------------------------------------
  // TEST 3: Max 5 retry cap & honest OPERATOR_ACTION audit logging
  // -----------------------------------------------------------------
  await runTest(
    "Enforces max 5 retries per task and logs retries with OPERATOR_ACTION (not HUMAN_APPROVED)",
    async () => {
      assert.strictEqual(MAX_TASK_RETRIES, 5);
      const mission = await createAndApproveMission("Retry Cap Mission", [
        {
          id: "t_d_cap_1",
          title: "Flaky Task",
          description: "Read missing",
          agentRole: "researcher",
          dependencies: [],
          expectedOutput: "Out",
        },
      ]);

      for (let attempt = 1; attempt <= MAX_TASK_RETRIES; attempt++) {
        dbCtx.sqlite
          .prepare(
            "UPDATE tasks SET status = 'FAILED', error_message = ?, completed_at = ? WHERE id = ?"
          )
          .run(`Attempt ${attempt} failed`, new Date().toISOString(), "t_d_cap_1");
        dbCtx.sqlite
          .prepare("UPDATE missions SET status = 'FAILED' WHERE id = ?")
          .run(mission.id);

        const retryRes = await server.inject({
          method: "POST",
          url: "/api/tasks/t_d_cap_1/retry",
          headers: authHeaders,
          payload: { confirmed: true },
        });
        assert.strictEqual(retryRes.statusCode, 200);
        const body = JSON.parse(retryRes.body);
        assert.strictEqual(body.status, "PENDING");
        assert.strictEqual(body.retryCount, attempt);
      }

      // 6th failure -> retry MUST be rejected at max 5 limit
      dbCtx.sqlite
        .prepare(
          "UPDATE tasks SET status = 'FAILED', error_message = '6th fail' WHERE id = ?"
        )
        .run("t_d_cap_1");
      dbCtx.sqlite
        .prepare("UPDATE missions SET status = 'FAILED' WHERE id = ?")
        .run(mission.id);

      const overCapRes = await server.inject({
        method: "POST",
        url: "/api/tasks/t_d_cap_1/retry",
        headers: authHeaders,
        payload: { confirmed: true },
      });
      assert.strictEqual(overCapRes.statusCode, 400);
      assert.ok(overCapRes.body.includes("maximum retry limit (5)"));

      const taskAfter = (await missionManager.getMission(mission.id))!.tasks[0];
      assert.strictEqual(taskAfter.status, "FAILED");
      assert.strictEqual(taskAfter.retryCount, 5);

      const retryAudits = dbCtx.sqlite
        .prepare(
          "SELECT approval_decision, operation, output_summary FROM audit_logs WHERE task_id = ? AND operation = 'task_retry'"
        )
        .all("t_d_cap_1") as Array<{
        approval_decision: string;
        operation: string;
        output_summary: string;
      }>;
      assert.strictEqual(retryAudits.length, 5);
      for (const a of retryAudits) {
        assert.strictEqual(a.approval_decision, "OPERATOR_ACTION");
        assert.notStrictEqual(a.approval_decision, "HUMAN_APPROVED");
        assert.ok(a.output_summary.includes("newRetryCount"));
      }
    }
  );

  // -----------------------------------------------------------------
  // TEST 4: Active lease / executing state rejects retry with 409 Conflict
  // -----------------------------------------------------------------
  await runTest(
    "Retry rejects when parent mission holds an active execution lease (HTTP 409 Conflict)",
    async () => {
      const mission = await createAndApproveMission("Active Lease Retry Conflict", [
        {
          id: "t_d_lease_conflict",
          title: "Locked Task",
          description: "Read",
          agentRole: "researcher",
          dependencies: [],
          expectedOutput: "Out",
        },
      ]);

      const futureExpiry = new Date(Date.now() + 30_000).toISOString();
      dbCtx.sqlite
        .prepare(
          `UPDATE missions
           SET status = 'EXECUTING', execution_lease_owner = 'other_worker',
               execution_lease_token = 1, execution_lease_expires_at = ?
           WHERE id = ?`
        )
        .run(futureExpiry, mission.id);
      dbCtx.sqlite
        .prepare("UPDATE tasks SET status = 'FAILED', error_message = 'err' WHERE id = ?")
        .run("t_d_lease_conflict");

      const retryRes = await server.inject({
        method: "POST",
        url: "/api/tasks/t_d_lease_conflict/retry",
        headers: authHeaders,
        payload: { confirmed: true },
      });
      assert.strictEqual(retryRes.statusCode, 409);
    }
  );

  // -----------------------------------------------------------------
  // TEST 5: Linear & transitive downstream dependency recovery
  // -----------------------------------------------------------------
  await runTest(
    "Retrying a failed prerequisite unblocks never-started DEPENDENCY_BLOCKED transitive descendants",
    async () => {
      const mission = await createAndApproveMission("Transitive Dependency Recovery", [
        {
          id: "t_lin_a",
          title: "Step A",
          description: "Read readme",
          agentRole: "researcher",
          dependencies: [],
          expectedOutput: "A out",
        },
        {
          id: "t_lin_b",
          title: "Step B",
          description: "List workspace",
          agentRole: "researcher",
          dependencies: ["t_lin_a"],
          expectedOutput: "B out",
        },
        {
          id: "t_lin_c",
          title: "Step C",
          description: "Inspect",
          agentRole: "reviewer",
          dependencies: ["t_lin_b"],
          expectedOutput: "C out",
        },
      ]);

      // Execute where Step A fails (reading non-existent file), triggering dependency block on Step B
      const exec1 = await server.inject({
        method: "POST",
        url: `/api/missions/${mission.id}/execute`,
        headers: authHeaders,
        payload: {
          taskActions: {
            t_lin_a: { tool: "read_file", params: { path: "missing_file.txt" } },
            t_lin_b: { tool: "list_directory", params: { path: "." } },
            t_lin_c: { tool: "read_file", params: { path: "readme.txt" } },
          },
        },
      });
      assert.strictEqual(exec1.statusCode, 200);
      const afterFail = JSON.parse(exec1.body) as Mission;
      assert.strictEqual(afterFail.status, "FAILED");
      assert.strictEqual(afterFail.tasks.find((t) => t.id === "t_lin_a")?.status, "FAILED");
      const taskB = afterFail.tasks.find((t) => t.id === "t_lin_b")!;
      assert.strictEqual(taskB.status, "PENDING");
      assert.strictEqual(taskB.startedAt, undefined);

      // Simulate persisted dependency-blocked downstream tasks (both structured JSON and legacy plain-text format)
      dbCtx.sqlite
        .prepare("UPDATE tasks SET status = 'FAILED', error_message = ? WHERE id = 't_lin_b'")
        .run(
          JSON.stringify({
            code: "DEPENDENCY_BLOCKED",
            failedDepId: "t_lin_a",
            reason: "Blocked: Prerequisite dependency 't_lin_a' failed.",
            sideEffectType: "none",
            requiresManualReconciliation: false,
          })
        );
      dbCtx.sqlite
        .prepare("UPDATE tasks SET status = 'FAILED', error_message = ? WHERE id = 't_lin_c'")
        .run("Blocked: Prerequisite dependency 't_lin_b' failed.");

      // Direct retry on blocked Step B while Step A is still FAILED must fail without wasting retry quota
      const directRetryB = await server.inject({
        method: "POST",
        url: "/api/tasks/t_lin_b/retry",
        headers: authHeaders,
        payload: { confirmed: true },
      });
      assert.strictEqual(directRetryB.statusCode, 400);
      assert.ok(directRetryB.body.includes("prerequisite"));

      // Retry Step A -> safely unblocks Step B and Step C without incrementing their retryCount
      const retryA = await server.inject({
        method: "POST",
        url: "/api/tasks/t_lin_a/retry",
        headers: authHeaders,
        payload: { confirmed: true },
      });
      assert.strictEqual(retryA.statusCode, 200);

      const recovered = await missionManager.getMission(mission.id);
      assert.strictEqual(recovered?.status, "PLANNING");
      assert.strictEqual(recovered?.tasks.find((t) => t.id === "t_lin_a")?.status, "PENDING");
      assert.strictEqual(recovered?.tasks.find((t) => t.id === "t_lin_a")?.retryCount, 1);
      assert.strictEqual(recovered?.tasks.find((t) => t.id === "t_lin_b")?.status, "PENDING");
      assert.strictEqual(recovered?.tasks.find((t) => t.id === "t_lin_b")?.retryCount, 0);
      assert.strictEqual(recovered?.tasks.find((t) => t.id === "t_lin_c")?.status, "PENDING");
      assert.strictEqual(recovered?.tasks.find((t) => t.id === "t_lin_c")?.retryCount, 0);

      // Re-execute cleanly now with valid file -> mission COMPLETED
      const exec2 = await server.inject({
        method: "POST",
        url: `/api/missions/${mission.id}/execute`,
        headers: authHeaders,
        payload: {
          taskActions: {
            t_lin_a: { tool: "read_file", params: { path: "readme.txt" } },
            t_lin_b: { tool: "list_directory", params: { path: "." } },
            t_lin_c: { tool: "read_file", params: { path: "readme.txt" } },
          },
        },
      });
      assert.strictEqual(exec2.statusCode, 200);
      const completed = JSON.parse(exec2.body) as Mission;
      assert.strictEqual(completed.status, "COMPLETED");
      assert.ok(completed.tasks.every((t) => t.status === "DONE"));

      // Verify task_dependency_unblocked audits were recorded with OPERATOR_ACTION
      const unblockAudits = dbCtx.sqlite
        .prepare(
          "SELECT task_id, approval_decision FROM audit_logs WHERE mission_id = ? AND operation = 'task_dependency_unblocked'"
        )
        .all(mission.id) as Array<{ task_id: string; approval_decision: string }>;
      assert.strictEqual(unblockAudits.length, 2);
      assert.ok(unblockAudits.every((a) => a.approval_decision === "OPERATOR_ACTION"));
    }
  );

  // -----------------------------------------------------------------
  // TEST 6: Diamond dependency recovery requires ALL prerequisites non-failed
  // -----------------------------------------------------------------
  await runTest(
    "Diamond graph keeps dependent FAILED until ALL failed prerequisites are retried",
    async () => {
      const mission = await createAndApproveMission("Diamond Dependency Mission", [
        {
          id: "t_dia_a",
          title: "Branch A",
          description: "Branch A",
          agentRole: "researcher",
          dependencies: [],
          expectedOutput: "A",
        },
        {
          id: "t_dia_b",
          title: "Branch B",
          description: "Branch B",
          agentRole: "researcher",
          dependencies: [],
          expectedOutput: "B",
        },
        {
          id: "t_dia_join",
          title: "Join C",
          description: "Join",
          agentRole: "reviewer",
          dependencies: ["t_dia_a", "t_dia_b"],
          expectedOutput: "C",
        },
      ]);

      const blockedJoin = JSON.stringify({
        code: "DEPENDENCY_BLOCKED",
        failedDepId: "t_dia_a",
        reason: "Blocked: Prerequisite dependency 't_dia_a' failed.",
        sideEffectType: "none",
        requiresManualReconciliation: false,
      });

      dbCtx.sqlite
        .prepare("UPDATE tasks SET status = 'FAILED', error_message = 'Branch A failed' WHERE id = 't_dia_a'")
        .run();
      dbCtx.sqlite
        .prepare("UPDATE tasks SET status = 'FAILED', error_message = 'Branch B failed' WHERE id = 't_dia_b'")
        .run();
      dbCtx.sqlite
        .prepare("UPDATE tasks SET status = 'FAILED', error_message = ? WHERE id = 't_dia_join'")
        .run(blockedJoin);
      dbCtx.sqlite
        .prepare("UPDATE missions SET status = 'FAILED' WHERE id = ?")
        .run(mission.id);

      // Retry only Branch A -> Join C MUST stay FAILED because Branch B is still FAILED
      await server.inject({
        method: "POST",
        url: "/api/tasks/t_dia_a/retry",
        headers: authHeaders,
        payload: { confirmed: true },
      });

      const afterFirstRetry = await missionManager.getMission(mission.id);
      assert.strictEqual(afterFirstRetry?.tasks.find((t) => t.id === "t_dia_a")?.status, "PENDING");
      assert.strictEqual(afterFirstRetry?.tasks.find((t) => t.id === "t_dia_b")?.status, "FAILED");
      assert.strictEqual(afterFirstRetry?.tasks.find((t) => t.id === "t_dia_join")?.status, "FAILED");

      // Attempting execution while Join C / Branch B remain FAILED must be blocked at preflight
      const prematureExec = await server.inject({
        method: "POST",
        url: `/api/missions/${mission.id}/execute`,
        headers: authHeaders,
      });
      assert.strictEqual(prematureExec.statusCode, 400);
      assert.ok(prematureExec.body.includes("unresolved"));

      // Now retry Branch B -> Join C has zero failed prerequisites and unblocks cleanly
      await server.inject({
        method: "POST",
        url: "/api/tasks/t_dia_b/retry",
        headers: authHeaders,
        payload: { confirmed: true },
      });

      const afterSecondRetry = await missionManager.getMission(mission.id);
      assert.strictEqual(afterSecondRetry?.tasks.find((t) => t.id === "t_dia_b")?.status, "PENDING");
      assert.strictEqual(afterSecondRetry?.tasks.find((t) => t.id === "t_dia_join")?.status, "PENDING");
      assert.strictEqual(afterSecondRetry?.tasks.find((t) => t.id === "t_dia_join")?.retryCount, 0);
    }
  );

  // -----------------------------------------------------------------
  // TEST 7: Dependent task with side-effect evidence MUST NOT auto-unblock
  // -----------------------------------------------------------------
  await runTest(
    "Downstream recovery refuses to unblock dependent tasks with startedAt, tool, approval, or audit evidence",
    async () => {
      const mission = await createAndApproveMission("Side Effect Proof Guard", [
        {
          id: "t_se_root",
          title: "Root",
          description: "Root",
          agentRole: "researcher",
          dependencies: [],
          expectedOutput: "Out",
        },
        {
          id: "t_se_started",
          title: "Started Fake Blocked",
          description: "D1",
          agentRole: "engineer",
          dependencies: ["t_se_root"],
          expectedOutput: "Out",
        },
        {
          id: "t_se_appr",
          title: "Approval Evidence Blocked",
          description: "D2",
          agentRole: "engineer",
          dependencies: ["t_se_root"],
          expectedOutput: "Out",
        },
        {
          id: "t_se_audit",
          title: "Audit Evidence Blocked",
          description: "D3",
          agentRole: "engineer",
          dependencies: ["t_se_root"],
          expectedOutput: "Out",
        },
      ]);

      const fakeDepBlocked = JSON.stringify({
        code: "DEPENDENCY_BLOCKED",
        failedDepId: "t_se_root",
        reason: "Blocked: Prerequisite dependency 't_se_root' failed.",
        sideEffectType: "none",
        requiresManualReconciliation: false,
      });
      const now = new Date().toISOString();

      dbCtx.sqlite
        .prepare("UPDATE tasks SET status = 'FAILED', error_message = 'root err' WHERE id = 't_se_root'")
        .run();
      // Child 1 has started_at populated
      dbCtx.sqlite
        .prepare("UPDATE tasks SET status = 'FAILED', error_message = ?, started_at = ? WHERE id = 't_se_started'")
        .run(fakeDepBlocked, now);
      // Child 2 has an approval record in approvals table
      dbCtx.sqlite
        .prepare("UPDATE tasks SET status = 'FAILED', error_message = ? WHERE id = 't_se_appr'")
        .run(fakeDepBlocked);
      await missionManager.requestApproval({
        taskId: "t_se_appr",
        actionType: "file_write",
        description: "Evidence write",
        payload: "{}",
        workspaceRoot,
        riskLevel: "MEDIUM",
      });
      // Child 3 has a write_file audit_log record
      dbCtx.sqlite
        .prepare("UPDATE tasks SET status = 'FAILED', error_message = ? WHERE id = 't_se_audit'")
        .run(fakeDepBlocked);
      dbCtx.sqlite
        .prepare(
          `INSERT INTO audit_logs (
            id, mission_id, task_id, agent_role, tool_name, operation,
            workspace_root, target_path_or_command, approval_decision, status,
            started_at, completed_at, duration_ms
          ) VALUES ('audit_se_ev_1', ?, 't_se_audit', 'engineer', 'write_file', 'write_file', ?, 'foo.txt', 'HUMAN_APPROVED', 'SUCCESS', ?, ?, 1)`
        )
        .run(mission.id, workspaceRoot, now, now);

      dbCtx.sqlite
        .prepare("UPDATE missions SET status = 'FAILED' WHERE id = ?")
        .run(mission.id);

      await server.inject({
        method: "POST",
        url: "/api/tasks/t_se_root/retry",
        headers: authHeaders,
        payload: { confirmed: true },
      });

      const after = await missionManager.getMission(mission.id);
      assert.strictEqual(after?.tasks.find((t) => t.id === "t_se_root")?.status, "PENDING");
      assert.strictEqual(after?.tasks.find((t) => t.id === "t_se_started")?.status, "FAILED");
      assert.strictEqual(after?.tasks.find((t) => t.id === "t_se_appr")?.status, "FAILED");
      assert.strictEqual(after?.tasks.find((t) => t.id === "t_se_audit")?.status, "FAILED");
    }
  );

  // -----------------------------------------------------------------
  // TEST 8: Comprehensive Cancellation Classification, Lease Fencing & Approval Race Guard
  // -----------------------------------------------------------------
  await runTest(
    "Cancellation reconciles VERIFYING, PENDING, WAITING_APPROVAL, IN_PROGRESS, fences stale leases, and blocks approval races",
    async () => {
      const mission = await createAndApproveMission("Full Cancel Matrix Mission", [
        {
          id: "t_can_done",
          title: "Done Task",
          description: "Done",
          agentRole: "researcher",
          dependencies: [],
          expectedOutput: "Out",
        },
        {
          id: "t_can_ro",
          title: "In-Progress RO",
          description: "RO",
          agentRole: "researcher",
          dependencies: [],
          expectedOutput: "Out",
        },
        {
          id: "t_can_unknown",
          title: "In-Progress Null Tool",
          description: "Unknown tool",
          agentRole: "engineer",
          dependencies: [],
          expectedOutput: "Out",
        },
        {
          id: "t_can_verifying",
          title: "Verifying Task",
          description: "Verifying",
          agentRole: "reviewer",
          dependencies: [],
          expectedOutput: "Out",
        },
        {
          id: "t_can_wait",
          title: "Waiting Approval",
          description: "Wait",
          agentRole: "engineer",
          dependencies: [],
          expectedOutput: "Out",
        },
        {
          id: "t_can_pending",
          title: "Pending Never Started",
          description: "Pending",
          agentRole: "researcher",
          dependencies: ["t_can_wait"],
          expectedOutput: "Out",
        },
      ]);

      const waitAppr = await missionManager.requestApproval({
        taskId: "t_can_wait",
        actionType: "file_write",
        description: "Pending approval",
        payload: JSON.stringify({ path: "race.txt", content: "hi" }),
        workspaceRoot,
        riskLevel: "MEDIUM",
      });

      const scheduler = executionEngine.getScheduler();
      const lease = scheduler.acquireExecutionLease(mission.id, "worker_before_cancel");

      const now = new Date().toISOString();
      dbCtx.sqlite.prepare("UPDATE tasks SET status = 'DONE', output_summary = 'ok', completed_at = ? WHERE id = 't_can_done'").run(now);
      dbCtx.sqlite.prepare("UPDATE tasks SET status = 'IN_PROGRESS', current_tool = 'read_file', started_at = ? WHERE id = 't_can_ro'").run(now);
      dbCtx.sqlite.prepare("UPDATE tasks SET status = 'IN_PROGRESS', current_tool = NULL, started_at = ? WHERE id = 't_can_unknown'").run(now);
      dbCtx.sqlite.prepare("UPDATE tasks SET status = 'VERIFYING', current_tool = 'run_approved_verification', started_at = ? WHERE id = 't_can_verifying'").run(now);
      dbCtx.sqlite
        .prepare("UPDATE tasks SET status = 'WAITING_APPROVAL', current_tool = 'write_file', current_approval_id = ?, started_at = ? WHERE id = 't_can_wait'")
        .run(waitAppr.id, now);

      const cancelRes = await server.inject({
        method: "POST",
        url: `/api/missions/${mission.id}/cancel`,
        headers: authHeaders,
      });
      assert.strictEqual(cancelRes.statusCode, 200);
      const cancelled = JSON.parse(cancelRes.body) as Mission;

      assert.strictEqual(cancelled.status, "FAILED");
      assert.ok(cancelled.cancelledAt);
      assert.strictEqual(cancelled.lastCancelledAt, cancelled.cancelledAt);
      assert.strictEqual(cancelled.cancellationCount, 1);
      assert.strictEqual(cancelled.executionLeaseOwner, undefined);
      assert.strictEqual(cancelled.executionLeaseExpiresAt, undefined);
      assert.strictEqual(cancelled.executionLeaseToken, lease.fencingToken + 1);

      // Verify stale worker is strictly fenced out
      assert.strictEqual(scheduler.verifyExecutionLease(mission.id, lease.workerId, lease.fencingToken), false);
      assert.strictEqual(scheduler.renewExecutionLease(mission.id, lease.workerId, lease.fencingToken), false);
      assert.strictEqual(scheduler.releaseExecutionLease(mission.id, lease.workerId, lease.fencingToken), false);

      // Task classifications
      assert.strictEqual(cancelled.tasks.find((t) => t.id === "t_can_done")?.status, "DONE");
      assert.ok(cancelled.tasks.find((t) => t.id === "t_can_ro")?.errorMessage?.includes('"code":"CANCELLED_READ_ONLY"'));
      assert.ok(cancelled.tasks.find((t) => t.id === "t_can_unknown")?.errorMessage?.includes('"code":"UNCERTAIN_OUTCOME"'));
      assert.ok(cancelled.tasks.find((t) => t.id === "t_can_verifying")?.errorMessage?.includes('"code":"UNCERTAIN_OUTCOME"'));
      assert.ok(cancelled.tasks.find((t) => t.id === "t_can_wait")?.errorMessage?.includes('"code":"CANCELLED_WAITING_APPROVAL"'));
      assert.ok(cancelled.tasks.find((t) => t.id === "t_can_pending")?.errorMessage?.includes('"code":"CANCELLED_NOT_STARTED"'));

      // Approval row expired, and racing ApprovalEngine.respond on another PENDING approval for cancelled mission MUST fail closed
      const expAppr = dbCtx.sqlite.prepare("SELECT status FROM approvals WHERE id = ?").get(waitAppr.id) as any;
      assert.strictEqual(expAppr.status, "EXPIRED");

      const raceAppr = await missionManager.requestApproval({
        taskId: "t_can_wait",
        actionType: "file_write",
        description: "Raced approval",
        payload: JSON.stringify({ path: "race2.txt", content: "hi" }),
        workspaceRoot,
        riskLevel: "MEDIUM",
      });
      const raceRes = await server.inject({
        method: "POST",
        url: `/api/approvals/${raceAppr.id}/respond`,
        headers: authHeaders,
        payload: { decision: "APPROVED" },
      });
      assert.strictEqual(raceRes.statusCode, 400);
      assert.ok(raceRes.body.includes("SecurityError"));

      // Cancellation audit uses OPERATOR_ACTION
      const cancelAudit = dbCtx.sqlite
        .prepare("SELECT approval_decision FROM audit_logs WHERE mission_id = ? AND operation = 'mission_cancellation'")
        .get(mission.id) as any;
      assert.strictEqual(cancelAudit.approval_decision, "OPERATOR_ACTION");

      // Double cancel rejected
      const secondCancel = await server.inject({
        method: "POST",
        url: `/api/missions/${mission.id}/cancel`,
        headers: authHeaders,
      });
      assert.strictEqual(secondCancel.statusCode, 400);
    }
  );

  // -----------------------------------------------------------------
  // TEST 9: Explicit Mission Reopen (history, forced fresh authorization, UNCERTAIN preservation)
  // -----------------------------------------------------------------
  await runTest(
    "Explicit reopen preserves cancellation history, clears old authorization, requires fresh approve+trust, and never revives UNCERTAIN_OUTCOME",
    async () => {
      const mission = await createAndApproveMission("Reopen Authorization Mission", [
        {
          id: "t_reopen_done",
          title: "Completed Prior Task",
          description: "Read",
          agentRole: "researcher",
          dependencies: [],
          expectedOutput: "Out",
        },
        {
          id: "t_reopen_uncert",
          title: "Uncertain Mutating Task",
          description: "Write",
          agentRole: "engineer",
          dependencies: ["t_reopen_done"],
          expectedOutput: "Out",
        },
        {
          id: "t_reopen_pending",
          title: "Pending Downstream Task",
          description: "Read after",
          agentRole: "researcher",
          dependencies: ["t_reopen_uncert"],
          expectedOutput: "Out",
        },
      ]);

      const initialApprovalAuditId = mission.approvalAuditId;
      const initialPlanHash = mission.planHash;
      assert.ok(initialApprovalAuditId && initialPlanHash);

      const now = new Date().toISOString();
      dbCtx.sqlite.prepare("UPDATE tasks SET status = 'DONE', output_summary = 'done', completed_at = ? WHERE id = 't_reopen_done'").run(now);
      dbCtx.sqlite.prepare("UPDATE tasks SET status = 'IN_PROGRESS', current_tool = 'write_file', started_at = ? WHERE id = 't_reopen_uncert'").run(now);

      // Cancel mission while t_reopen_uncert is in-flight mutating
      await server.inject({
        method: "POST",
        url: `/api/missions/${mission.id}/cancel`,
        headers: authHeaders,
      });

      // Unconfirmed reopen must be rejected
      const unconfReopen = await server.inject({
        method: "POST",
        url: `/api/missions/${mission.id}/reopen`,
        headers: authHeaders,
        payload: { confirmed: false },
      });
      assert.strictEqual(unconfReopen.statusCode, 400);

      // Reopen non-cancelled FAILED mission must be rejected
      const nonCancelM = await createAndApproveMission("Non Cancelled Fail Mission", [
        {
          id: "t_nc_fail",
          title: "T",
          description: "D",
          agentRole: "researcher",
          dependencies: [],
          expectedOutput: "O",
        },
      ]);
      await missionManager.transitionMissionStatus(nonCancelM.id, "FAILED", "plain failure");
      const reopenNonCancelled = await server.inject({
        method: "POST",
        url: `/api/missions/${nonCancelM.id}/reopen`,
        headers: authHeaders,
        payload: { confirmed: true },
      });
      assert.strictEqual(reopenNonCancelled.statusCode, 400);

      // Confirmed reopen on cancelled mission
      const reopenRes = await server.inject({
        method: "POST",
        url: `/api/missions/${mission.id}/reopen`,
        headers: authHeaders,
        payload: { confirmed: true },
      });
      assert.strictEqual(reopenRes.statusCode, 200);
      const reopened = JSON.parse(reopenRes.body) as Mission;

      // Cancellation history preserved while active marker cleared
      assert.strictEqual(reopened.status, "PLANNING");
      assert.strictEqual(reopened.cancelledAt, undefined);
      assert.ok(reopened.lastCancelledAt);
      assert.strictEqual(reopened.cancellationCount, 1);
      assert.ok(reopened.reopenedAt);
      assert.strictEqual(reopened.reopenCount, 1);

      // Prior authorization bindings strictly cleared
      assert.strictEqual(reopened.approvedAt, undefined);
      assert.strictEqual(reopened.approvedBy, undefined);
      assert.strictEqual(reopened.planHash, undefined);
      assert.strictEqual(reopened.executionScope, undefined);
      assert.strictEqual(reopened.workspaceRoot, undefined);
      assert.strictEqual(reopened.approvalAuditId, undefined);

      // Task states: DONE stayed DONE, UNCERTAIN_OUTCOME stayed FAILED, CANCELLED_NOT_STARTED restored to PENDING
      assert.strictEqual(reopened.tasks.find((t) => t.id === "t_reopen_done")?.status, "DONE");
      const uncertAfter = reopened.tasks.find((t) => t.id === "t_reopen_uncert")!;
      assert.strictEqual(uncertAfter.status, "FAILED");
      assert.ok(uncertAfter.errorMessage?.includes("UNCERTAIN_OUTCOME"));
      assert.strictEqual(reopened.tasks.find((t) => t.id === "t_reopen_pending")?.status, "PENDING");

      // Execute before re-approval MUST fail
      const execBeforeApprove = await server.inject({
        method: "POST",
        url: `/api/missions/${mission.id}/execute`,
        headers: authHeaders,
      });
      assert.strictEqual(execBeforeApprove.statusCode, 400);

      // Fresh approval requires trusted workspace; revoking trust blocks re-approval
      workspaceRegistry.revokeVerificationTrust(workspaceRoot, "security review");
      const approveUntrusted = await server.inject({
        method: "POST",
        url: `/api/missions/${mission.id}/approve`,
        headers: authHeaders,
        payload: { workspaceRoot, executionScope: "full_execution" },
      });
      assert.strictEqual(approveUntrusted.statusCode, 400);

      // Re-grant trust -> re-approve succeeds with NEW approvalAuditId
      workspaceRegistry.grantVerificationTrust(workspaceRoot, "human_test_operator");
      const reapproveRes = await server.inject({
        method: "POST",
        url: `/api/missions/${mission.id}/approve`,
        headers: authHeaders,
        payload: { workspaceRoot, executionScope: "full_execution" },
      });
      assert.strictEqual(reapproveRes.statusCode, 200);
      const reapproved = JSON.parse(reapproveRes.body) as Mission;
      assert.notStrictEqual(reapproved.approvalAuditId, initialApprovalAuditId);

      // Execution STILL blocked while UNCERTAIN_OUTCOME task remains unresolved FAILED!
      const execWhileUncert = await server.inject({
        method: "POST",
        url: `/api/missions/${mission.id}/execute`,
        headers: authHeaders,
      });
      assert.strictEqual(execWhileUncert.statusCode, 400);
      assert.ok(execWhileUncert.body.includes("unresolved"));

      // Operator explicitly inspects & acknowledges UNCERTAIN_OUTCOME -> retry succeeds
      const retryUncert = await server.inject({
        method: "POST",
        url: "/api/tasks/t_reopen_uncert/retry",
        headers: authHeaders,
        payload: {
          confirmed: true,
          acknowledgedTaskId: "t_reopen_uncert",
          acknowledgedUncertainSideEffects: true,
        },
      });
      assert.strictEqual(retryUncert.statusCode, 200);

      // Execute reopened + freshly approved mission completes cleanly
      const execReopened = await server.inject({
        method: "POST",
        url: `/api/missions/${mission.id}/execute`,
        headers: authHeaders,
        payload: {
          taskActions: {
            t_reopen_uncert: { tool: "read_file", params: { path: "readme.txt" } },
            t_reopen_pending: { tool: "read_file", params: { path: "readme.txt" } },
          },
        },
      });
      assert.strictEqual(execReopened.statusCode, 200);
      const finished = JSON.parse(execReopened.body) as Mission;
      assert.strictEqual(finished.status, "COMPLETED");
      assert.strictEqual(finished.cancellationCount, 1);
      assert.strictEqual(finished.reopenCount, 1);

      // Immutable audit logs retain prior cancellation AND reopen with OPERATOR_ACTION
      const audits = dbCtx.sqlite
        .prepare("SELECT operation, approval_decision FROM audit_logs WHERE mission_id = ?")
        .all(mission.id) as Array<{ operation: string; approval_decision: string }>;
      assert.ok(audits.some((a) => a.operation === "mission_cancellation" && a.approval_decision === "OPERATOR_ACTION"));
      assert.ok(audits.some((a) => a.operation === "mission_reopen" && a.approval_decision === "OPERATOR_ACTION"));
      assert.strictEqual(
        audits.filter((a) => a.operation === "mission_plan_approval" && a.approval_decision === "HUMAN_APPROVED").length,
        2
      );
    }
  );

  // -----------------------------------------------------------------
  // TEST 10: CONSUMED approval fail-closed, REJECTED approval preserved & multi-cycle cancel/reopen fencing
  // -----------------------------------------------------------------
  await runTest(
    "Cancel preserves REJECTED approvals, treats CONSUMED WAITING_APPROVAL as UNCERTAIN_OUTCOME, and accumulates multi-cycle history",
    async () => {
      const mission = await createAndApproveMission("Multi-Cycle Reopen & Approval Check", [
        {
          id: "t_mc_rejected",
          title: "Previously Rejected",
          description: "Read",
          agentRole: "researcher",
          dependencies: [],
          expectedOutput: "Out",
        },
        {
          id: "t_mc_consumed",
          title: "Consumed Wait",
          description: "Write",
          agentRole: "engineer",
          dependencies: [],
          expectedOutput: "Out",
        },
      ]);

      const rejAppr = await missionManager.requestApproval({
        taskId: "t_mc_rejected",
        actionType: "file_write",
        description: "Rejected write",
        payload: JSON.stringify({ path: "rej.txt", content: "x" }),
        workspaceRoot,
        riskLevel: "MEDIUM",
      });
      await server.inject({
        method: "POST",
        url: `/api/approvals/${rejAppr.id}/respond`,
        headers: authHeaders,
        payload: { decision: "REJECTED" },
      });

      const consAppr = await missionManager.requestApproval({
        taskId: "t_mc_consumed",
        actionType: "file_write",
        description: "Consumed write",
        payload: JSON.stringify({ path: "cons.txt", content: "y" }),
        workspaceRoot,
        riskLevel: "MEDIUM",
      });
      dbCtx.sqlite
        .prepare("UPDATE approvals SET status = 'CONSUMED', responded_at = ? WHERE id = ?")
        .run(new Date().toISOString(), consAppr.id);
      dbCtx.sqlite
        .prepare("UPDATE tasks SET status = 'WAITING_APPROVAL', current_tool = 'write_file', current_approval_id = ? WHERE id = 't_mc_consumed'")
        .run(consAppr.id);

      // Cycle 1 cancel
      const cancel1 = JSON.parse(
        (
          await server.inject({
            method: "POST",
            url: `/api/missions/${mission.id}/cancel`,
            headers: authHeaders,
          })
        ).body
      ) as Mission;
      assert.strictEqual(cancel1.cancellationCount, 1);
      assert.ok((cancel1.executionLeaseToken ?? 0) >= 1);

      // Historical REJECTED approval untouched
      const rejAfter = dbCtx.sqlite
        .prepare("SELECT status FROM approvals WHERE id = ?")
        .get(rejAppr.id) as any;
      assert.strictEqual(rejAfter.status, "REJECTED");

      // CONSUMED WAITING_APPROVAL classified as UNCERTAIN_OUTCOME
      const consTask = cancel1.tasks.find((t) => t.id === "t_mc_consumed")!;
      assert.ok(consTask.errorMessage?.includes('"code":"UNCERTAIN_OUTCOME"'));

      // Cycle 1 reopen -> approve
      const reopen1 = JSON.parse(
        (
          await server.inject({
            method: "POST",
            url: `/api/missions/${mission.id}/reopen`,
            headers: authHeaders,
            payload: { confirmed: true },
          })
        ).body
      ) as Mission;
      assert.strictEqual(reopen1.cancellationCount, 1);
      assert.strictEqual(reopen1.reopenCount, 1);
      assert.ok((reopen1.executionLeaseToken ?? 0) > (cancel1.executionLeaseToken ?? 0));

      // Re-approve cleanly
      const approve2Res = await server.inject({
        method: "POST",
        url: `/api/missions/${mission.id}/approve`,
        headers: authHeaders,
        payload: { workspaceRoot, executionScope: "full_execution" },
      });
      assert.strictEqual(approve2Res.statusCode, 200);

      // Cycle 2 cancel -> reopen
      const cancel2 = JSON.parse(
        (
          await server.inject({
            method: "POST",
            url: `/api/missions/${mission.id}/cancel`,
            headers: authHeaders,
          })
        ).body
      ) as Mission;
      assert.strictEqual(cancel2.cancellationCount, 2);
      assert.ok((cancel2.executionLeaseToken ?? 0) > (reopen1.executionLeaseToken ?? 0));

      const reopen2 = JSON.parse(
        (
          await server.inject({
            method: "POST",
            url: `/api/missions/${mission.id}/reopen`,
            headers: authHeaders,
            payload: { confirmed: true },
          })
        ).body
      ) as Mission;
      assert.strictEqual(reopen2.cancellationCount, 2);
      assert.strictEqual(reopen2.reopenCount, 2);
      assert.ok((reopen2.executionLeaseToken ?? 0) > (cancel2.executionLeaseToken ?? 0));

      // Immutable audit history holds both cancellations and both reopens
      const cancelAudits = dbCtx.sqlite
        .prepare("SELECT COUNT(*) AS cnt FROM audit_logs WHERE mission_id = ? AND operation = 'mission_cancellation'")
        .get(mission.id) as { cnt: number };
      const reopenAudits = dbCtx.sqlite
        .prepare("SELECT COUNT(*) AS cnt FROM audit_logs WHERE mission_id = ? AND operation = 'mission_reopen'")
        .get(mission.id) as { cnt: number };
      assert.strictEqual(cancelAudits.cnt, 2);
      assert.strictEqual(reopenAudits.cnt, 2);
    }
  );

  await server.close();
  fs.rmSync(tempDir, { recursive: true, force: true });

  console.log("\n=======================================================");
  console.log(`  STAGE 5.4-D TESTS: ${passedTests}/${totalTests} PASSED`);
  console.log("=======================================================\n");
}

runStage54DTests().catch((err) => {
  console.error("Unhandled error in Stage 5.4-D test suite:", err);
  process.exit(1);
});
