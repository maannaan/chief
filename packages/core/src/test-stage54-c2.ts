import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { buildServer } from "./index.js";
import type { Mission, ExecutionScope } from "@chief/types";

async function runStage54C2Tests() {
  console.log("\n=======================================================");
  console.log("  CHIEF Milestone 4 — Stage 5.4-C2 Test Suite");
  console.log("  Startup Crash Recovery Classification & Fencing");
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

  // Isolated temporary test directory & DB
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "chief-stage54c2-test-"));
  const dbPath = path.join(tempDir, "chief-test.db");
  const workspaceRoot = path.join(tempDir, "workspace");
  fs.mkdirSync(workspaceRoot, { recursive: true });
  fs.writeFileSync(path.join(workspaceRoot, "readme.txt"), "initial content\n", "utf8");

  const testAuthToken = "test_auth_token_stage54c2_secure";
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
    scope: ExecutionScope = "full_execution"
  ): Promise<Mission> {
    const mission = await missionManager.createMissionWithPlan({
      title,
      objective: "Objective for " + title,
      summary: "Summary for " + title,
      tasks: tasksDef,
    });

    return missionManager.approveMissionPlan({
      missionId: mission.id,
      workspaceRoot,
      executionScope: scope,
      approvedBy: "chief:test_operator",
      credentialSessionRef: "test_session_c2",
      workspaceRegistry,
    });
  }

  // Helper to ensure no lingering interrupted test state affects subsequent tests
  function countAuditLogsForMission(missionId: string, operation?: string): number {
    if (operation) {
      const row = dbCtx.sqlite
        .prepare("SELECT COUNT(*) AS cnt FROM audit_logs WHERE mission_id = ? AND operation = ?")
        .get(missionId, operation) as { cnt: number };
      return row.cnt;
    }
    const row = dbCtx.sqlite
      .prepare("SELECT COUNT(*) AS cnt FROM audit_logs WHERE mission_id = ?")
      .get(missionId) as { cnt: number };
    return row.cnt;
  }

  // -----------------------------------------------------------------
  // TEST 1: Startup recovery of a mutating IN_PROGRESS task -> UNCERTAIN_OUTCOME
  // -----------------------------------------------------------------
  await runTest(
    "Startup recovery classifies mutating IN_PROGRESS task as UNCERTAIN_OUTCOME (no auto-rerun)",
    async () => {
      const mission = await createAndApproveMission("Mutating IN_PROGRESS Recovery", [
        {
          id: "t_c2_mut_1",
          title: "Write Workspace File",
          description: "Write change",
          agentRole: "engineer",
          dependencies: [],
          expectedOutput: "File written",
        },
        {
          id: "t_c2_mut_null",
          title: "Unknown Tool Interrupted",
          description: "Task without tool recorded yet",
          agentRole: "engineer",
          dependencies: ["t_c2_mut_1"],
          expectedOutput: "Done",
        },
      ]);

      const pastExpiry = new Date(Date.now() - 15000).toISOString();
      dbCtx.sqlite
        .prepare(
          "UPDATE missions SET status = 'EXECUTING', execution_lease_owner = 'crashed_worker_1', execution_lease_token = 1, execution_lease_expires_at = ? WHERE id = ?"
        )
        .run(pastExpiry, mission.id);
      dbCtx.sqlite
        .prepare("UPDATE tasks SET status = 'IN_PROGRESS', current_tool = 'write_file' WHERE id = 't_c2_mut_1'")
        .run();

      const res = await executionEngine.scanAndReconcileInterruptedExecutions();
      assert.strictEqual(res.reconciledTasks, 1);
      assert.strictEqual(res.reconciledMissions, 1);

      const recovered = (await missionManager.getMission(mission.id))!;
      assert.strictEqual(recovered.status, "FAILED");
      assert.ok(recovered.failureReason?.includes("uncertain task outcome"));

      const task1 = recovered.tasks.find((t) => t.id === "t_c2_mut_1")!;
      assert.strictEqual(task1.status, "FAILED");
      assert.strictEqual(task1.retryCount, 0, "Must never automatically rerun uncertain tasks");

      const parsedErr = JSON.parse(task1.errorMessage!);
      assert.strictEqual(parsedErr.code, "UNCERTAIN_OUTCOME");
      assert.strictEqual(parsedErr.requiresManualReconciliation, true);
      assert.strictEqual(parsedErr.sideEffectType, "write_file");
      assert.strictEqual(parsedErr.previousTaskStatus, "IN_PROGRESS");

      // Downstream pending task remains untouched
      const task2 = recovered.tasks.find((t) => t.id === "t_c2_mut_null")!;
      assert.strictEqual(task2.status, "PENDING");

      // Ordinary retry without uncertain acknowledgment must be rejected
      const ordinaryRetry = await server.inject({
        method: "POST",
        url: "/api/tasks/t_c2_mut_1/retry",
        headers: authHeaders,
        payload: { confirmed: true },
      });
      assert.strictEqual(ordinaryRetry.statusCode, 400);

      // Recovery audit records created
      assert.strictEqual(countAuditLogsForMission(mission.id, "task_crash_recovery"), 1);
      assert.strictEqual(countAuditLogsForMission(mission.id, "mission_crash_recovery"), 1);

      // Subcase 1B: IN_PROGRESS task with NULL current_tool -> conservatively classified UNCERTAIN_OUTCOME
      const mNull = await createAndApproveMission("Unknown Tool IN_PROGRESS Recovery", [
        {
          id: "t_c2_null_only",
          title: "Unrecorded Tool Task",
          description: "Crashed before tool recorded",
          agentRole: "engineer",
          dependencies: [],
          expectedOutput: "Done",
        },
      ]);
      dbCtx.sqlite
        .prepare("UPDATE missions SET status = 'EXECUTING', execution_lease_owner = 'w_null', execution_lease_expires_at = ? WHERE id = ?")
        .run(pastExpiry, mNull.id);
      dbCtx.sqlite
        .prepare("UPDATE tasks SET status = 'IN_PROGRESS', current_tool = NULL WHERE id = 't_c2_null_only'")
        .run();

      const resNull = await executionEngine.scanAndReconcileInterruptedExecutions();
      assert.strictEqual(resNull.reconciledTasks, 1);
      const checkedNull = (await missionManager.getMission(mNull.id))!;
      const errNull = JSON.parse(checkedNull.tasks[0].errorMessage!);
      assert.strictEqual(errNull.code, "UNCERTAIN_OUTCOME");
      assert.strictEqual(errNull.sideEffectType, "unknown");
      assert.strictEqual(errNull.requiresManualReconciliation, true);
    }
  );

  // -----------------------------------------------------------------
  // TEST 2: Startup recovery of a read-only IN_PROGRESS task -> INTERRUPTED_FAILURE (not uncertain)
  // -----------------------------------------------------------------
  await runTest(
    "Startup recovery classifies read-only IN_PROGRESS task as INTERRUPTED_FAILURE (no false UNCERTAIN_OUTCOME)",
    async () => {
      const mission = await createAndApproveMission("Read-Only IN_PROGRESS Recovery", [
        {
          id: "t_c2_ro_1",
          title: "Inspect Files",
          description: "Read-only inspection",
          agentRole: "researcher",
          dependencies: [],
          expectedOutput: "Summary",
        },
      ]);

      const pastExpiry = new Date(Date.now() - 10000).toISOString();
      dbCtx.sqlite
        .prepare(
          "UPDATE missions SET status = 'EXECUTING', execution_lease_owner = 'crashed_ro_worker', execution_lease_token = 1, execution_lease_expires_at = ? WHERE id = ?"
        )
        .run(pastExpiry, mission.id);
      dbCtx.sqlite
        .prepare("UPDATE tasks SET status = 'IN_PROGRESS', current_tool = 'read_file' WHERE id = 't_c2_ro_1'")
        .run();

      const res = await executionEngine.scanAndReconcileInterruptedExecutions();
      assert.strictEqual(res.reconciledTasks, 1);
      assert.strictEqual(res.reconciledMissions, 1);

      const recovered = (await missionManager.getMission(mission.id))!;
      assert.strictEqual(recovered.status, "FAILED");
      assert.ok(recovered.failureReason?.includes("read-only"));

      const task = recovered.tasks[0];
      assert.strictEqual(task.status, "FAILED");
      const parsedErr = JSON.parse(task.errorMessage!);
      assert.strictEqual(parsedErr.code, "INTERRUPTED_FAILURE");
      assert.strictEqual(parsedErr.requiresManualReconciliation, false);
      assert.strictEqual(parsedErr.sideEffectType, "none");
      assert.strictEqual(parsedErr.toolName, "read_file");

      // Can be retried with normal confirmation without requiring uncertain-side-effects ack
      const retryRes = await server.inject({
        method: "POST",
        url: "/api/tasks/t_c2_ro_1/retry",
        headers: authHeaders,
        payload: { confirmed: true },
      });
      assert.strictEqual(retryRes.statusCode, 200);
      const retriedTask = JSON.parse(retryRes.body);
      assert.strictEqual(retriedTask.status, "PENDING");
      assert.strictEqual(retriedTask.retryCount, 1);
    }
  );

  // -----------------------------------------------------------------
  // TEST 3: Startup recovery of a VERIFYING task -> conservative UNCERTAIN_OUTCOME
  // -----------------------------------------------------------------
  await runTest(
    "Startup recovery classifies VERIFYING task conservatively as UNCERTAIN_OUTCOME preserving context",
    async () => {
      const mission = await createAndApproveMission("Verifying Task Recovery", [
        {
          id: "t_c2_ver_1",
          title: "Verify Build Output",
          description: "Run verification",
          agentRole: "reviewer",
          dependencies: [],
          expectedOutput: "Verified",
        },
      ]);

      const pastExpiry = new Date(Date.now() - 20000).toISOString();
      dbCtx.sqlite
        .prepare(
          "UPDATE missions SET status = 'EXECUTING', execution_lease_owner = 'crashed_ver_worker', execution_lease_token = 2, execution_lease_expires_at = ? WHERE id = ?"
        )
        .run(pastExpiry, mission.id);
      dbCtx.sqlite
        .prepare(
          "UPDATE tasks SET status = 'VERIFYING', current_tool = 'run_approved_verification', current_approval_id = 'appr_ver_123', output_summary = 'partial stdout log' WHERE id = 't_c2_ver_1'"
        )
        .run();

      const res = await executionEngine.scanAndReconcileInterruptedExecutions();
      assert.strictEqual(res.reconciledTasks, 1);
      assert.strictEqual(res.reconciledMissions, 1);

      const recovered = (await missionManager.getMission(mission.id))!;
      assert.strictEqual(recovered.status, "FAILED");
      assert.ok(recovered.failureReason?.includes("uncertain task outcome"));

      const verTask = recovered.tasks[0];
      assert.strictEqual(verTask.status, "FAILED");
      assert.strictEqual(verTask.currentTool, "run_approved_verification");
      assert.strictEqual(verTask.currentApprovalId, "appr_ver_123");
      assert.strictEqual(verTask.outputSummary, "partial stdout log");

      const parsedErr = JSON.parse(verTask.errorMessage!);
      assert.strictEqual(parsedErr.code, "UNCERTAIN_OUTCOME");
      assert.strictEqual(parsedErr.previousTaskStatus, "VERIFYING");
      assert.strictEqual(parsedErr.requiresManualReconciliation, true);
      assert.strictEqual(parsedErr.sideEffectType, "run_approved_verification");

      const taskAuditRows = dbCtx.sqlite
        .prepare("SELECT * FROM audit_logs WHERE mission_id = ? AND operation = 'task_crash_recovery'")
        .all(mission.id) as any[];
      assert.strictEqual(taskAuditRows.length, 1);
      assert.ok(taskAuditRows[0].output_summary.includes("partial stdout log"));
      assert.strictEqual(taskAuditRows[0].approval_id, "appr_ver_123");
    }
  );

  // -----------------------------------------------------------------
  // TEST 4: Recovery of EXECUTING mission with expired lease (task-first + no false failure without failed tasks)
  // -----------------------------------------------------------------
  await runTest(
    "EXECUTING mission with expired lease reconciles tasks first and does not falsely fail when no tasks failed",
    async () => {
      // Subcase 4A: Expired lease with interrupted command task -> task fails, then mission fails + lease fenced
      const missionWithInterrupted = await createAndApproveMission("Expired Lease Interrupted Mission", [
        {
          id: "t_c2_exp_cmd",
          title: "Run Git Status",
          description: "Command execution",
          agentRole: "reviewer",
          dependencies: [],
          expectedOutput: "Clean",
        },
      ]);

      const expiredAt = new Date(Date.now() - 5000).toISOString();
      dbCtx.sqlite
        .prepare(
          "UPDATE missions SET status = 'EXECUTING', execution_lease_owner = 'worker_dead_4a', execution_lease_token = 4, execution_lease_expires_at = ? WHERE id = ?"
        )
        .run(expiredAt, missionWithInterrupted.id);
      dbCtx.sqlite
        .prepare(
          "UPDATE tasks SET status = 'IN_PROGRESS', current_tool = 'execute_approved_command' WHERE id = 't_c2_exp_cmd'"
        )
        .run();

      const res4a = await executionEngine.scanAndReconcileInterruptedExecutions();
      assert.strictEqual(res4a.reconciledTasks, 1);
      assert.strictEqual(res4a.reconciledMissions, 1);

      const m4a = (await missionManager.getMission(missionWithInterrupted.id))!;
      assert.strictEqual(m4a.status, "FAILED");
      assert.strictEqual(m4a.executionLeaseOwner, undefined);
      assert.strictEqual(m4a.executionLeaseExpiresAt, undefined);
      assert.strictEqual(m4a.executionLeaseToken, 5);

      // Subcase 4B: Expired lease with NO interrupted or failed tasks (e.g. crashed cleanly between tasks)
      const missionBetweenTasks = await createAndApproveMission("Expired Lease Clean Between Tasks", [
        {
          id: "t_c2_clean_1",
          title: "T1 Done",
          description: "Inspect files",
          agentRole: "researcher",
          dependencies: [],
          expectedOutput: "Out 1",
        },
        {
          id: "t_c2_clean_2",
          title: "T2 Pending",
          description: "Inspect dir",
          agentRole: "researcher",
          dependencies: ["t_c2_clean_1"],
          expectedOutput: "Out 2",
        },
      ]);

      dbCtx.sqlite
        .prepare(
          "UPDATE missions SET status = 'EXECUTING', execution_lease_owner = 'worker_dead_4b', execution_lease_token = 3, execution_lease_expires_at = ? WHERE id = ?"
        )
        .run(expiredAt, missionBetweenTasks.id);
      dbCtx.sqlite
        .prepare("UPDATE tasks SET status = 'DONE', output_summary = 'ok' WHERE id = 't_c2_clean_1'")
        .run();

      const res4b = await executionEngine.scanAndReconcileInterruptedExecutions();
      assert.strictEqual(res4b.reconciledTasks, 0);
      assert.strictEqual(res4b.reconciledMissions, 1);

      const m4b = (await missionManager.getMission(missionBetweenTasks.id))!;
      // Must NOT mark mission FAILED solely because lease expired
      assert.strictEqual(m4b.status, "EXECUTING");
      assert.strictEqual(m4b.executionLeaseOwner, undefined);
      assert.strictEqual(m4b.executionLeaseExpiresAt, undefined);
      assert.strictEqual(m4b.executionLeaseToken, 4);

      // Resuming execution cleanly completes remaining task
      const execRes = await server.inject({
        method: "POST",
        url: `/api/missions/${missionBetweenTasks.id}/execute`,
        headers: authHeaders,
      });
      assert.strictEqual(execRes.statusCode, 200);
      const completed = JSON.parse(execRes.body);
      assert.strictEqual(completed.status, "COMPLETED");
      assert.strictEqual(completed.tasks.every((t: any) => t.status === "DONE"), true);
    }
  );

  // -----------------------------------------------------------------
  // TEST 5: Valid active lease is NOT reconciled or stolen
  // -----------------------------------------------------------------
  await runTest(
    "Valid active lease is preserved untouched and not stolen by startup recovery",
    async () => {
      const mission = await createAndApproveMission("Active Lease Untouched Mission", [
        {
          id: "t_c2_active_1",
          title: "Active Running Task",
          description: "Currently executing under live worker",
          agentRole: "engineer",
          dependencies: [],
          expectedOutput: "Out",
        },
      ]);

      const scheduler = executionEngine.getScheduler();
      const activeWorker = "worker_live_other_process";
      const lease = scheduler.acquireExecutionLease(mission.id, activeWorker, mission.planHash!);

      dbCtx.sqlite
        .prepare("UPDATE tasks SET status = 'IN_PROGRESS', current_tool = 'write_file' WHERE id = 't_c2_active_1'")
        .run();

      const res = await executionEngine.scanAndReconcileInterruptedExecutions();
      assert.strictEqual(res.reconciledTasks, 0);
      assert.strictEqual(res.reconciledMissions, 0);
      assert.ok(res.skippedActiveLeases >= 1);

      // Verify mission, lease, and task remained completely untouched
      const after = (await missionManager.getMission(mission.id))!;
      assert.strictEqual(after.status, "EXECUTING");
      assert.strictEqual(after.executionLeaseOwner, activeWorker);
      assert.strictEqual(after.executionLeaseToken, lease.fencingToken);
      assert.strictEqual(after.executionLeaseExpiresAt, lease.expiresAt);
      assert.strictEqual(after.tasks[0].status, "IN_PROGRESS");

      // Clean up active lease and finish task so future tests aren't affected
      dbCtx.sqlite
        .prepare("UPDATE tasks SET status = 'DONE' WHERE id = 't_c2_active_1'")
        .run();
      dbCtx.sqlite
        .prepare("UPDATE missions SET status = 'COMPLETED', execution_lease_owner = NULL, execution_lease_expires_at = NULL WHERE id = ?")
        .run(mission.id);
    }
  );

  // -----------------------------------------------------------------
  // TEST 6: Stale worker cannot update task or mission after recovery
  // -----------------------------------------------------------------
  await runTest(
    "Stale worker is fenced out and cannot renew, release, or mutate state after recovery",
    async () => {
      const mission = await createAndApproveMission("Stale Worker Post-Recovery Fencing", [
        {
          id: "t_c2_fence_1",
          title: "Task Before Recovery",
          description: "Task interrupted",
          agentRole: "engineer",
          dependencies: [],
          expectedOutput: "Out",
        },
      ]);

      const scheduler = executionEngine.getScheduler();
      const staleWorker = "worker_stale_zombie";
      const staleLease = scheduler.acquireExecutionLease(mission.id, staleWorker, mission.planHash!);
      assert.strictEqual(staleLease.fencingToken, 1);

      // Simulate task running + lease expiring before server restart recovery
      const pastExpiry = new Date(Date.now() - 5000).toISOString();
      dbCtx.sqlite
        .prepare("UPDATE missions SET execution_lease_expires_at = ? WHERE id = ?")
        .run(pastExpiry, mission.id);
      dbCtx.sqlite
        .prepare("UPDATE tasks SET status = 'IN_PROGRESS', current_tool = 'write_file' WHERE id = 't_c2_fence_1'")
        .run();

      const rec = await executionEngine.scanAndReconcileInterruptedExecutions();
      assert.strictEqual(rec.reconciledTasks, 1);
      assert.strictEqual(rec.reconciledMissions, 1);

      // Stale worker attempts verify / renew / release with old token -> all must fail
      assert.strictEqual(
        scheduler.verifyExecutionLease(mission.id, staleWorker, staleLease.fencingToken),
        false
      );
      assert.strictEqual(
        scheduler.renewExecutionLease(mission.id, staleWorker, staleLease.fencingToken),
        false
      );
      assert.strictEqual(
        scheduler.releaseExecutionLease(mission.id, staleWorker, staleLease.fencingToken),
        false
      );

      // Even if operator acknowledges and retries task (moving mission back to PLANNING), old token stays invalid
      const retryRes = await server.inject({
        method: "POST",
        url: "/api/tasks/t_c2_fence_1/retry",
        headers: authHeaders,
        payload: {
          confirmed: true,
          acknowledgedTaskId: "t_c2_fence_1",
          acknowledgedUncertainSideEffects: true,
        },
      });
      assert.strictEqual(retryRes.statusCode, 200);

      assert.strictEqual(
        scheduler.verifyExecutionLease(mission.id, staleWorker, staleLease.fencingToken),
        false,
        "Stale worker token must remain permanently fenced even after task retry"
      );
      assert.strictEqual(
        scheduler.renewExecutionLease(mission.id, staleWorker, staleLease.fencingToken),
        false
      );

      const postRow = dbCtx.sqlite
        .prepare("SELECT status, execution_lease_token, execution_lease_owner FROM missions WHERE id = ?")
        .get(mission.id) as any;
      assert.strictEqual(postRow.status, "PLANNING");
      assert.strictEqual(postRow.execution_lease_token, 2);
      assert.strictEqual(postRow.execution_lease_owner, null);
    }
  );

  // -----------------------------------------------------------------
  // TEST 7: WAITING_APPROVAL mission preserves valid pending approval & applies existing expiry
  // -----------------------------------------------------------------
  await runTest(
    "WAITING_APPROVAL mission preserves valid pending approvals and applies existing expiry semantics",
    async () => {
      // Subcase 7A: Valid unexpired pending approval
      const missionValid = await createAndApproveMission("Waiting Approval Preserved", [
        {
          id: "t_c2_wait_valid",
          title: "Write Requiring Approval",
          description: "Write file after approval",
          agentRole: "engineer",
          dependencies: [],
          expectedOutput: "Out",
        },
      ]);

      const pauseRes = await server.inject({
        method: "POST",
        url: `/api/missions/${missionValid.id}/execute`,
        headers: authHeaders,
        payload: {
          taskActions: {
            t_c2_wait_valid: { tool: "write_file", params: { path: "wa_test.txt", content: "hi" } },
          },
        },
      });
      assert.strictEqual(pauseRes.statusCode, 200);
      const paused = JSON.parse(pauseRes.body);
      assert.strictEqual(paused.status, "WAITING_APPROVAL");
      const validApprovalId = paused.tasks[0].currentApprovalId;
      assert.ok(validApprovalId);

      // Subcase 7B: Expired pending approval
      const missionExpiredAppr = await createAndApproveMission("Waiting Approval Expired", [
        {
          id: "t_c2_wait_exp",
          title: "Write Expired Approval",
          description: "Write file with expired approval",
          agentRole: "engineer",
          dependencies: [],
          expectedOutput: "Out",
        },
      ]);

      const pauseExpRes = await server.inject({
        method: "POST",
        url: `/api/missions/${missionExpiredAppr.id}/execute`,
        headers: authHeaders,
        payload: {
          taskActions: {
            t_c2_wait_exp: { tool: "write_file", params: { path: "wa_exp.txt", content: "hi" } },
          },
        },
      });
      assert.strictEqual(pauseExpRes.statusCode, 200);
      const pausedExp = JSON.parse(pauseExpRes.body);
      const expiredApprovalId = pausedExp.tasks[0].currentApprovalId;

      dbCtx.sqlite
        .prepare("UPDATE approvals SET expires_at = ? WHERE id = ?")
        .run(new Date(Date.now() - 60000).toISOString(), expiredApprovalId);

      // Run recovery scan
      const rec = await executionEngine.scanAndReconcileInterruptedExecutions();
      assert.strictEqual(rec.reconciledTasks, 0);
      assert.strictEqual(rec.reconciledMissions, 0);
      assert.ok(rec.preservedWaitingApproval >= 2);

      // Valid pending approval + mission + task must remain intact
      const checkedValid = (await missionManager.getMission(missionValid.id))!;
      assert.strictEqual(checkedValid.status, "WAITING_APPROVAL");
      assert.strictEqual(checkedValid.tasks[0].status, "WAITING_APPROVAL");
      const apprValidRow = dbCtx.sqlite
        .prepare("SELECT status FROM approvals WHERE id = ?")
        .get(validApprovalId) as any;
      assert.strictEqual(apprValidRow.status, "PENDING");
      assert.strictEqual(fs.existsSync(path.join(workspaceRoot, "wa_test.txt")), false);

      // Expired approval marked EXPIRED via existing semantics, without discarding mission
      const checkedExp = (await missionManager.getMission(missionExpiredAppr.id))!;
      assert.strictEqual(checkedExp.status, "WAITING_APPROVAL");
      assert.strictEqual(checkedExp.tasks[0].status, "WAITING_APPROVAL");
      const apprExpRow = dbCtx.sqlite
        .prepare("SELECT status FROM approvals WHERE id = ?")
        .get(expiredApprovalId) as any;
      assert.strictEqual(apprExpRow.status, "EXPIRED");
    }
  );

  // -----------------------------------------------------------------
  // TEST 8: Repeated recovery is idempotent and does not duplicate audit events
  // -----------------------------------------------------------------
  await runTest(
    "Repeated recovery scans are idempotent and produce zero duplicate audit logs",
    async () => {
      const mission = await createAndApproveMission("Idempotent Recovery Mission", [
        {
          id: "t_c2_idem_1",
          title: "Interrupted Task",
          description: "Write file",
          agentRole: "engineer",
          dependencies: [],
          expectedOutput: "Out",
        },
      ]);

      const pastExpiry = new Date(Date.now() - 5000).toISOString();
      dbCtx.sqlite
        .prepare(
          "UPDATE missions SET status = 'EXECUTING', execution_lease_owner = 'dead_idem_worker', execution_lease_token = 7, execution_lease_expires_at = ? WHERE id = ?"
        )
        .run(pastExpiry, mission.id);
      dbCtx.sqlite
        .prepare("UPDATE tasks SET status = 'IN_PROGRESS', current_tool = 'write_file' WHERE id = 't_c2_idem_1'")
        .run();

      // First scan reconciles
      const first = await executionEngine.scanAndReconcileInterruptedExecutions();
      assert.strictEqual(first.reconciledTasks, 1);
      assert.strictEqual(first.reconciledMissions, 1);

      const snapshotAfterFirst = (await missionManager.getMission(mission.id))!;
      const auditCountAfterFirst = countAuditLogsForMission(mission.id);
      assert.strictEqual(snapshotAfterFirst.executionLeaseToken, 8);

      // Second and third scans must be strict no-ops
      const second = await executionEngine.scanAndReconcileInterruptedExecutions();
      assert.strictEqual(second.reconciledTasks, 0);
      assert.strictEqual(second.reconciledMissions, 0);

      const third = await executionEngine.scanAndReconcileInterruptedExecutions();
      assert.strictEqual(third.reconciledTasks, 0);
      assert.strictEqual(third.reconciledMissions, 0);

      const snapshotAfterThird = (await missionManager.getMission(mission.id))!;
      assert.strictEqual(countAuditLogsForMission(mission.id), auditCountAfterFirst);
      assert.strictEqual(snapshotAfterThird.executionLeaseToken, 8);
      assert.strictEqual(
        snapshotAfterThird.tasks[0].errorMessage,
        snapshotAfterFirst.tasks[0].errorMessage
      );
      assert.strictEqual(snapshotAfterThird.completedAt, snapshotAfterFirst.completedAt);
    }
  );

  // -----------------------------------------------------------------
  // TEST 9: Recovery handles multiple interrupted tasks consistently
  // -----------------------------------------------------------------
  await runTest(
    "Recovery classifies multiple interrupted tasks in one mission consistently within transaction",
    async () => {
      const mission = await createAndApproveMission("Multi-Task Crash Recovery", [
        {
          id: "t_c2_m_done",
          title: "Completed Prereq",
          description: "Done task",
          agentRole: "researcher",
          dependencies: [],
          expectedOutput: "Done",
        },
        {
          id: "t_c2_m_ro",
          title: "Read-Only Active",
          description: "Search files",
          agentRole: "researcher",
          dependencies: ["t_c2_m_done"],
          expectedOutput: "Searched",
        },
        {
          id: "t_c2_m_ver",
          title: "Verification Active",
          description: "Run verify",
          agentRole: "reviewer",
          dependencies: ["t_c2_m_done"],
          expectedOutput: "Verified",
        },
        {
          id: "t_c2_m_pend",
          title: "Downstream Pending",
          description: "Still pending",
          agentRole: "engineer",
          dependencies: ["t_c2_m_ro", "t_c2_m_ver"],
          expectedOutput: "Out",
        },
      ]);

      const pastExpiry = new Date(Date.now() - 8000).toISOString();
      dbCtx.sqlite
        .prepare(
          "UPDATE missions SET status = 'EXECUTING', execution_lease_owner = 'dead_multi_worker', execution_lease_token = 1, execution_lease_expires_at = ? WHERE id = ?"
        )
        .run(pastExpiry, mission.id);
      dbCtx.sqlite
        .prepare("UPDATE tasks SET status = 'DONE', output_summary = 'done ok' WHERE id = 't_c2_m_done'")
        .run();
      dbCtx.sqlite
        .prepare("UPDATE tasks SET status = 'IN_PROGRESS', current_tool = 'search_files' WHERE id = 't_c2_m_ro'")
        .run();
      dbCtx.sqlite
        .prepare("UPDATE tasks SET status = 'VERIFYING', current_tool = 'run_approved_verification' WHERE id = 't_c2_m_ver'")
        .run();

      const res = await executionEngine.scanAndReconcileInterruptedExecutions();
      assert.strictEqual(res.reconciledTasks, 2);
      assert.strictEqual(res.reconciledMissions, 1);

      const recovered = (await missionManager.getMission(mission.id))!;
      assert.strictEqual(recovered.status, "FAILED");
      assert.ok(recovered.failureReason?.includes("uncertain task outcome"));
      assert.strictEqual(recovered.executionLeaseToken, 2);

      const tDone = recovered.tasks.find((t) => t.id === "t_c2_m_done")!;
      const tRo = recovered.tasks.find((t) => t.id === "t_c2_m_ro")!;
      const tVer = recovered.tasks.find((t) => t.id === "t_c2_m_ver")!;
      const tPend = recovered.tasks.find((t) => t.id === "t_c2_m_pend")!;

      assert.strictEqual(tDone.status, "DONE");
      assert.strictEqual(tRo.status, "FAILED");
      assert.strictEqual(JSON.parse(tRo.errorMessage!).code, "INTERRUPTED_FAILURE");
      assert.strictEqual(tVer.status, "FAILED");
      assert.strictEqual(JSON.parse(tVer.errorMessage!).code, "UNCERTAIN_OUTCOME");
      assert.strictEqual(tPend.status, "PENDING");

      assert.strictEqual(countAuditLogsForMission(mission.id, "task_crash_recovery"), 2);
      assert.strictEqual(countAuditLogsForMission(mission.id, "mission_crash_recovery"), 1);
    }
  );

  // -----------------------------------------------------------------
  // TEST 10: Fresh server reboot (buildServer) reconciles persisted interrupted state automatically
  // -----------------------------------------------------------------
  await runTest(
    "Server reboot via buildServer automatically classifies persisted interrupted work",
    async () => {
      const mission = await createAndApproveMission("Reboot Auto Recovery", [
        {
          id: "t_c2_boot_1",
          title: "Boot Interrupted Task",
          description: "Write before crash",
          agentRole: "engineer",
          dependencies: [],
          expectedOutput: "Out",
        },
      ]);

      const pastExpiry = new Date(Date.now() - 30000).toISOString();
      dbCtx.sqlite
        .prepare(
          "UPDATE missions SET status = 'EXECUTING', execution_lease_owner = 'crashed_before_boot', execution_lease_token = 1, execution_lease_expires_at = ? WHERE id = ?"
        )
        .run(pastExpiry, mission.id);
      dbCtx.sqlite
        .prepare("UPDATE tasks SET status = 'IN_PROGRESS', current_tool = 'write_file' WHERE id = 't_c2_boot_1'")
        .run();

      await server.close();

      // Restart server against the same isolated dbPath
      const rebooted = await buildServer({
        dbPath,
        workspaceRoots: [workspaceRoot],
        authToken: testAuthToken,
        dataDir: tempDir,
      });

      const checked = (await rebooted.missionManager.getMission(mission.id))!;
      assert.strictEqual(checked.status, "FAILED");
      assert.strictEqual(checked.executionLeaseOwner, undefined);
      assert.strictEqual(checked.executionLeaseToken, 2);
      assert.strictEqual(checked.tasks[0].status, "FAILED");
      assert.strictEqual(JSON.parse(checked.tasks[0].errorMessage!).code, "UNCERTAIN_OUTCOME");

      await rebooted.server.close();
    }
  );

  // Cleanup isolated temporary workspace and DB
  fs.rmSync(tempDir, { recursive: true, force: true });

  console.log("\n=======================================================");
  console.log(`  STAGE 5.4-C2 TESTS: ${passedTests}/${totalTests} PASSED`);
  console.log("=======================================================\n");
}

runStage54C2Tests().catch((err) => {
  console.error("Unhandled error in Stage 5.4-C2 test suite:", err);
  process.exit(1);
});
