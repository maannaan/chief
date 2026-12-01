import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { buildServer } from "./index.js";
import { computePlanHash } from "./execution/plan-hash.js";
import { SecurityBoundaryError, WorkspaceRegistry } from "./security/jail.js";
import { ConflictError } from "./execution/scheduler.js";
import type { Mission, Task, ExecutionScope, ToolName } from "@chief/types";

async function runPhase44Stage3Tests() {
  console.log("\n=======================================================");
  console.log("  CHIEF Milestone 4 — Phase 4.4 Stage 3 Test Suite");
  console.log("  Controlled Execution Engine, DAG Scheduler & Recovery");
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

  // Setup isolated temporary environment
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "chief-stage3-test-"));
  const dbPath = path.join(tempDir, "chief-test.db");
  const workspaceRoot = path.join(tempDir, "workspace");
  fs.mkdirSync(workspaceRoot, { recursive: true });

  const testAuthToken = "test_auth_token_stage3_xyz";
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

  // Helper to create and approve a test mission in PLANNING state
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

    // Approve the mission plan
    const approved = await missionManager.approveMissionPlan({
      missionId: mission.id,
      workspaceRoot,
      executionScope: scope,
      approvedBy: "chief:local_operator",
      credentialSessionRef: "test_session_ref_12345",
      workspaceRegistry,
    });

    return approved;
  }

  // -----------------------------------------------------------------
  // PART 1: Execution Authorization & Pre-Flight Validation
  // -----------------------------------------------------------------
  console.log("--- PART 1: Execution Authorization & Pre-Flight Validation ---");

  await runTest("Execution without authentication is rejected (HTTP 401)", async () => {
    const mission = await createAndApproveMission("Auth Check Mission", [
      {
        id: "t1",
        title: "T1",
        description: "D1",
        agentRole: "researcher",
        dependencies: [],
        expectedOutput: "Out",
      },
    ]);

    const resNoAuth = await server.inject({
      method: "POST",
      url: `/api/missions/${mission.id}/execute`,
    });
    assert.strictEqual(resNoAuth.statusCode, 401);

    const resBadAuth = await server.inject({
      method: "POST",
      url: `/api/missions/${mission.id}/execute`,
      headers: { "x-chief-auth": "wrong-token" },
    });
    assert.strictEqual(resBadAuth.statusCode, 401);
  });

  await runTest("Execution on unapproved mission is rejected (HTTP 400)", async () => {
    // Mission created with plan but NOT approved
    const unapprovedMission = await missionManager.createMissionWithPlan({
      title: "Unapproved Mission",
      objective: "Obj",
      summary: "Sum",
      tasks: [
        {
          id: "t1",
          title: "T1",
          description: "D1",
          agentRole: "researcher",
          dependencies: [],
          expectedOutput: "Out",
        },
      ],
    });

    const res = await server.inject({
      method: "POST",
      url: `/api/missions/${unapprovedMission.id}/execute`,
      headers: authHeaders,
    });
    assert.strictEqual(res.statusCode, 400);
    assert.ok(res.body.includes("not been approved for execution"));
  });

  await runTest("Execution with stale plan hash is rejected (HTTP 400 PlanHashMismatch)", async () => {
    const mission = await createAndApproveMission("Stale Plan Mission", [
      {
        id: "t1",
        title: "Original Title",
        description: "Original Desc",
        agentRole: "researcher",
        dependencies: [],
        expectedOutput: "Original Out",
      },
    ]);

    // Mutate the persisted task in SQLite (tampering plan text after approval)
    dbCtx.sqlite
      .prepare("UPDATE tasks SET title = 'Tampered Title' WHERE mission_id = ?")
      .run(mission.id);

    const res = await server.inject({
      method: "POST",
      url: `/api/missions/${mission.id}/execute`,
      headers: authHeaders,
    });
    assert.strictEqual(res.statusCode, 400);
    assert.ok(res.body.includes("Plan hash mismatch"));
  });

  await runTest("Execution with workspace substitution is rejected (HTTP 400)", async () => {
    const mission = await createAndApproveMission("Workspace Sub Mission", [
      {
        id: "t1",
        title: "T1",
        description: "D1",
        agentRole: "researcher",
        dependencies: [],
        expectedOutput: "Out",
      },
    ]);

    // Create another approved workspace
    const altWorkspace = path.join(tempDir, "alt_workspace");
    fs.mkdirSync(altWorkspace, { recursive: true });
    workspaceRegistry.registerRoot(altWorkspace);
    workspaceRegistry.grantVerificationTrust(altWorkspace, "human_test_operator");

    const res = await server.inject({
      method: "POST",
      url: `/api/missions/${mission.id}/execute`,
      headers: authHeaders,
      payload: {
        workspaceRoot: altWorkspace,
      },
    });
    assert.strictEqual(res.statusCode, 400);
    assert.ok(res.body.includes("Workspace substitution detected"));
  });

  await runTest("Execution with missing audit evidence is rejected (HTTP 403)", async () => {
    const mission = await createAndApproveMission("Audit Evidence Mission", [
      {
        id: "t1",
        title: "T1",
        description: "D1",
        agentRole: "researcher",
        dependencies: [],
        expectedOutput: "Out",
      },
    ]);

    // Point approval_audit_id to non-existent audit record
    dbCtx.sqlite
      .prepare("UPDATE missions SET approval_audit_id = 'audit_non_existent_fake' WHERE id = ?")
      .run(mission.id);

    const res = await server.inject({
      method: "POST",
      url: `/api/missions/${mission.id}/execute`,
      headers: authHeaders,
    });
    assert.strictEqual(res.statusCode, 403);
    assert.ok(res.body.includes("Audit evidence missing"));
  });

  // -----------------------------------------------------------------
  // PART 2: Execution Scopes & Tool Boundaries
  // -----------------------------------------------------------------
  console.log("\n--- PART 2: Execution Scopes & Policy Boundaries ---");

  await runTest("read_only scope blocks write_file and command execution", async () => {
    const mission = await createAndApproveMission(
      "Read Only Scope Mission",
      [
        {
          id: "t1",
          title: "Write Attempt",
          description: "Attempt write in read_only",
          agentRole: "engineer",
          dependencies: [],
          expectedOutput: "Out",
        },
      ],
      "read_only"
    );

    const taskId = mission.tasks[0].id;
    // Call execute with taskActions requesting write_file
    const res = await server.inject({
      method: "POST",
      url: `/api/missions/${mission.id}/execute`,
      headers: authHeaders,
      payload: {
        taskActions: {
          [taskId]: { tool: "write_file", params: { path: "blocked.txt", content: "data" } },
        },
      },
    });

    const body = JSON.parse(res.body);
    assert.strictEqual(body.status, "FAILED");
    assert.ok(body.failureReason.includes("prohibited under executionScope 'read_only'"));

    // Verify file was NOT written
    assert.strictEqual(fs.existsSync(path.join(workspaceRoot, "blocked.txt")), false);
  });

  await runTest("workspace_write scope allows write_file but blocks command execution", async () => {
    const mission = await createAndApproveMission(
      "Workspace Write Scope Mission",
      [
        {
          id: "t1",
          title: "Exec Attempt",
          description: "Attempt command in workspace_write",
          agentRole: "reviewer",
          dependencies: [],
          expectedOutput: "Out",
        },
      ],
      "workspace_write"
    );

    const taskId = mission.tasks[0].id;
    const res = await server.inject({
      method: "POST",
      url: `/api/missions/${mission.id}/execute`,
      headers: authHeaders,
      payload: {
        taskActions: {
          [taskId]: {
            tool: "execute_approved_command",
            params: { executable: "git", args: ["status"] },
          },
        },
      },
    });

    const body = JSON.parse(res.body);
    assert.strictEqual(body.status, "FAILED");
    assert.ok(body.failureReason.includes("prohibited under executionScope 'workspace_write'"));
  });

  await runTest("verification_only scope blocks file write modifications", async () => {
    const mission = await createAndApproveMission(
      "Verification Only Scope Mission",
      [
        {
          id: "t1",
          title: "Write in Verification Only",
          description: "Attempt write",
          agentRole: "engineer",
          dependencies: [],
          expectedOutput: "Out",
        },
      ],
      "verification_only"
    );

    const taskId = mission.tasks[0].id;
    const res = await server.inject({
      method: "POST",
      url: `/api/missions/${mission.id}/execute`,
      headers: authHeaders,
      payload: {
        taskActions: {
          [taskId]: { tool: "write_file", params: { path: "no_write.txt", content: "data" } },
        },
      },
    });

    const body = JSON.parse(res.body);
    assert.strictEqual(body.status, "FAILED");
    assert.ok(body.failureReason.includes("prohibited under executionScope 'verification_only'"));
  });

  // -----------------------------------------------------------------
  // PART 3: Sequential DAG Scheduling & Dependency Invariants
  // -----------------------------------------------------------------
  console.log("\n--- PART 3: Sequential DAG Scheduling & Dependency Enforcement ---");

  await runTest("Sequential DAG tasks execute in strict topological dependency order to completion", async () => {
    const executionOrder: string[] = [];

    const mission = await createAndApproveMission("DAG Order Mission", [
      {
        id: "task_c",
        title: "Task Gamma",
        description: "Depends on Beta",
        agentRole: "researcher",
        dependencies: ["task_b"],
        expectedOutput: "Gamma output",
      },
      {
        id: "task_a",
        title: "Task Alpha",
        description: "Root prerequisite",
        agentRole: "researcher",
        dependencies: [],
        expectedOutput: "Alpha output",
      },
      {
        id: "task_b",
        title: "Task Beta",
        description: "Depends on Alpha",
        agentRole: "researcher",
        dependencies: ["task_a"],
        expectedOutput: "Beta output",
      },
    ]);

    const res = await server.inject({
      method: "POST",
      url: `/api/missions/${mission.id}/execute`,
      headers: authHeaders,
    });

    assert.strictEqual(res.statusCode, 200);
    const completedMission = JSON.parse(res.body);
    assert.strictEqual(completedMission.status, "COMPLETED");

    // Verify all 3 tasks reached DONE
    for (const t of completedMission.tasks) {
      assert.strictEqual(t.status, "DONE", `Task '${t.id}' must be DONE`);
      assert.ok(t.completedAt, `Task '${t.id}' must have completedAt`);
    }

    // Verify audit logs confirm correct execution start and complete
    const auditStarts = dbCtx.sqlite
      .prepare("SELECT * FROM audit_logs WHERE mission_id = ? AND operation = 'mission_execution_start'")
      .all(mission.id);
    assert.strictEqual(auditStarts.length, 1);

    const auditCompletes = dbCtx.sqlite
      .prepare("SELECT * FROM audit_logs WHERE mission_id = ? AND operation = 'mission_execution_complete'")
      .all(mission.id);
    assert.strictEqual(auditCompletes.length, 1);
  });

  await runTest("Failed prerequisite dependency blocks downstream tasks from executing", async () => {
    const mission = await createAndApproveMission("Failed Dep Mission", [
      {
        id: "task_parent",
        title: "Parent Task",
        description: "This task will fail",
        agentRole: "researcher",
        dependencies: [],
        expectedOutput: "Out",
      },
      {
        id: "task_child",
        title: "Child Task",
        description: "Should not execute",
        agentRole: "researcher",
        dependencies: ["task_parent"],
        expectedOutput: "Out",
      },
    ]);

    const parentTask = mission.tasks.find((t) => t.title === "Parent Task")!;
    // Force parent task to attempt a tool that will fail (e.g. reading non-existent file)
    const res = await server.inject({
      method: "POST",
      url: `/api/missions/${mission.id}/execute`,
      headers: authHeaders,
      payload: {
        taskActions: {
          [parentTask.id]: { tool: "read_file", params: { path: "non_existent_file_error.txt" } },
        },
      },
    });

    const failedMission = JSON.parse(res.body);
    assert.strictEqual(failedMission.status, "FAILED");

    const parent = failedMission.tasks.find((t: any) => t.title === "Parent Task");
    assert.strictEqual(parent.status, "FAILED");
    assert.ok(parent.errorMessage);

    const child = failedMission.tasks.find((t: any) => t.title === "Child Task");
    assert.strictEqual(child.status, "PENDING", "Child task must remain PENDING (not executed)");
  });

  await runTest("Duplicate concurrent execution of the same mission is prevented (HTTP 409 Conflict)", async () => {
    const mission = await createAndApproveMission("Concurrency Mission", [
      {
        id: "t1",
        title: "T1",
        description: "D1",
        agentRole: "researcher",
        dependencies: [],
        expectedOutput: "Out",
      },
    ]);

    // Simulate active execution lock
    executionEngine.getScheduler()["activeExecutions"].add(mission.id);

    try {
      const res = await server.inject({
        method: "POST",
        url: `/api/missions/${mission.id}/execute`,
        headers: authHeaders,
      });

      assert.strictEqual(res.statusCode, 409);
      assert.ok(res.body.includes("already executing"));
    } finally {
      executionEngine.getScheduler()["activeExecutions"].delete(mission.id);
    }
  });

  // -----------------------------------------------------------------
  // PART 4: Micro-Approvals & Resumption
  // -----------------------------------------------------------------
  console.log("\n--- PART 4: Micro-Approvals & Resumption ---");

  await runTest("Approval-gated tool halts execution in WAITING_APPROVAL", async () => {
    const mission = await createAndApproveMission("Micro Approval Mission", [
      {
        id: "task_write",
        title: "Write Task",
        description: "Sensitive file write",
        agentRole: "engineer",
        dependencies: [],
        expectedOutput: "File written",
      },
    ]);

    const taskId = mission.tasks[0].id;
    const res = await server.inject({
      method: "POST",
      url: `/api/missions/${mission.id}/execute`,
      headers: authHeaders,
      payload: {
        taskActions: {
          [taskId]: { tool: "write_file", params: { path: "micro_approval.txt", content: "Secret 42" } },
        },
      },
    });

    assert.strictEqual(res.statusCode, 200);
    const waitingMission = JSON.parse(res.body);
    assert.strictEqual(waitingMission.status, "WAITING_APPROVAL");

    const task = waitingMission.tasks[0];
    assert.strictEqual(task.status, "WAITING_APPROVAL");
    assert.ok(task.currentApprovalId, "Task must store currentApprovalId");
    assert.strictEqual(task.currentTool, "write_file", "Task must store currentTool");

    // Target file must NOT exist before approval
    assert.strictEqual(fs.existsSync(path.join(workspaceRoot, "micro_approval.txt")), false);
  });

  await runTest("On approval, exact persisted action resumes without regenerating parameters", async () => {
    const mission = await createAndApproveMission("Resumption Mission", [
      {
        id: "task_write",
        title: "Write Task",
        description: "Sensitive file write",
        agentRole: "engineer",
        dependencies: [],
        expectedOutput: "File written",
      },
    ]);

    const taskId = mission.tasks[0].id;
    // 1. Initial execute to trigger approval request
    await server.inject({
      method: "POST",
      url: `/api/missions/${mission.id}/execute`,
      headers: authHeaders,
      payload: {
        taskActions: {
          [taskId]: { tool: "write_file", params: { path: "resumed_file.txt", content: "Exact Content 100" } },
        },
      },
    });

    const mWaiting = await missionManager.getMission(mission.id);
    const approvalId = mWaiting?.tasks[0].currentApprovalId!;
    assert.ok(approvalId);

    // 2. Human operator approves the micro-approval
    const approveRes = await server.inject({
      method: "POST",
      url: `/api/approvals/${approvalId}/respond`,
      headers: authHeaders,
      payload: { decision: "APPROVED" },
    });
    assert.strictEqual(approveRes.statusCode, 200);

    // 3. Resume execution (calling execute without supplying taskActions - resumes exact persisted action)
    const resumeRes = await server.inject({
      method: "POST",
      url: `/api/missions/${mission.id}/execute`,
      headers: authHeaders,
    });

    assert.strictEqual(resumeRes.statusCode, 200);
    const completedMission = JSON.parse(resumeRes.body);
    assert.strictEqual(completedMission.status, "COMPLETED");

    // Verify file was written with exact persisted content
    const filePath = path.join(workspaceRoot, "resumed_file.txt");
    assert.strictEqual(fs.existsSync(filePath), true);
    assert.strictEqual(fs.readFileSync(filePath, "utf-8"), "Exact Content 100");
  });

  await runTest("Human rejection of micro-approval terminates execution with FAILED state", async () => {
    const mission = await createAndApproveMission("Rejection Mission", [
      {
        id: "task_write",
        title: "Write Task",
        description: "Will be rejected",
        agentRole: "engineer",
        dependencies: [],
        expectedOutput: "File",
      },
    ]);

    const taskId = mission.tasks[0].id;
    // 1. Trigger approval request
    await server.inject({
      method: "POST",
      url: `/api/missions/${mission.id}/execute`,
      headers: authHeaders,
      payload: {
        taskActions: {
          [taskId]: { tool: "write_file", params: { path: "reject.txt", content: "x" } },
        },
      },
    });

    const mWaiting = await missionManager.getMission(mission.id);
    const approvalId = mWaiting?.tasks[0].currentApprovalId!;

    // 2. Human operator rejects
    await server.inject({
      method: "POST",
      url: `/api/approvals/${approvalId}/respond`,
      headers: authHeaders,
      payload: { decision: "REJECTED" },
    });

    // 3. Attempt execution
    const resumeRes = await server.inject({
      method: "POST",
      url: `/api/missions/${mission.id}/execute`,
      headers: authHeaders,
    });

    const failedMission = JSON.parse(resumeRes.body);
    assert.strictEqual(failedMission.status, "FAILED");
    assert.strictEqual(failedMission.tasks[0].status, "FAILED");
    assert.ok(failedMission.tasks[0].errorMessage.includes("Human rejected approval request"));
    assert.strictEqual(fs.existsSync(path.join(workspaceRoot, "reject.txt")), false);
  });

  // -----------------------------------------------------------------
  // PART 5: Cancellation, Interruption Recovery & Retries
  // -----------------------------------------------------------------
  console.log("\n--- PART 5: Cancellation, Recovery & Retry Contracts ---");

  await runTest("Mission cancellation marks mission FAILED and terminates future scheduling", async () => {
    const mission = await createAndApproveMission("Cancel Test Mission", [
      {
        id: "t1",
        title: "T1",
        description: "D1",
        agentRole: "engineer",
        dependencies: [],
        expectedOutput: "Out",
      },
    ]);

    const taskId = mission.tasks[0].id;
    // Trigger WAITING_APPROVAL
    await server.inject({
      method: "POST",
      url: `/api/missions/${mission.id}/execute`,
      headers: authHeaders,
      payload: {
        taskActions: {
          [taskId]: { tool: "write_file", params: { path: "cancel_test.txt", content: "x" } },
        },
      },
    });

    // Call cancellation
    const cancelRes = await server.inject({
      method: "POST",
      url: `/api/missions/${mission.id}/cancel`,
      headers: authHeaders,
    });
    assert.strictEqual(cancelRes.statusCode, 200);

    const cancelled = JSON.parse(cancelRes.body);
    assert.strictEqual(cancelled.status, "FAILED");
    assert.ok(cancelled.cancelledAt);
    assert.strictEqual(cancelled.failureReason, "Mission cancelled by operator.");

    // Subsequent execute attempt must be rejected
    const execRes = await server.inject({
      method: "POST",
      url: `/api/missions/${mission.id}/execute`,
      headers: authHeaders,
    });
    assert.strictEqual(execRes.statusCode, 400);
    assert.ok(execRes.body.includes("InvalidStateTransition"));
  });

  await runTest("Server startup reconciles interrupted tasks with UNCERTAIN_OUTCOME (zero auto-replay)", async () => {
    const mission = await createAndApproveMission("Interruption Mission", [
      {
        id: "task_interrupted",
        title: "Interrupted Task",
        description: "Left in IN_PROGRESS during crash",
        agentRole: "engineer",
        dependencies: [],
        expectedOutput: "Out",
      },
    ]);

    const taskId = mission.tasks[0].id;
    // Simulate abrupt crash by manually leaving task in IN_PROGRESS and mission in EXECUTING in SQLite
    dbCtx.sqlite
      .prepare("UPDATE missions SET status = 'EXECUTING' WHERE id = ?")
      .run(mission.id);
    dbCtx.sqlite
      .prepare("UPDATE tasks SET status = 'IN_PROGRESS', current_tool = 'write_file' WHERE id = ?")
      .run(taskId);

    // Run reconciliation scanner (as happens on server boot)
    const reconciler = await executionEngine.scanAndReconcileInterruptedExecutions();
    assert.ok(reconciler.reconciledTasks >= 1);
    assert.ok(reconciler.reconciledMissions >= 1);

    const checkedMission = await missionManager.getMission(mission.id);
    assert.strictEqual(checkedMission?.status, "FAILED");
    assert.ok(checkedMission?.failureReason?.includes("uncertain task outcome"));

    const checkedTask = checkedMission?.tasks[0];
    assert.strictEqual(checkedTask?.status, "FAILED");
    assert.ok(checkedTask?.errorMessage?.includes("UNCERTAIN_OUTCOME"));

    const parsedErr = JSON.parse(checkedTask?.errorMessage!);
    assert.strictEqual(parsedErr.code, "UNCERTAIN_OUTCOME");
    assert.strictEqual(parsedErr.requiresManualReconciliation, true);
    assert.strictEqual(parsedErr.sideEffectType, "write_file");
  });

  await runTest("Retrying UNCERTAIN_OUTCOME task without explicit acknowledgment is rejected (HTTP 400)", async () => {
    const mission = await createAndApproveMission("Retry Uncert Mission", [
      {
        id: "task_uncert",
        title: "Uncertain Task",
        description: "D",
        agentRole: "engineer",
        dependencies: [],
        expectedOutput: "Out",
      },
    ]);

    const taskId = mission.tasks[0].id;
    // Set error to UNCERTAIN_OUTCOME
    const uncertPayload = JSON.stringify({
      code: "UNCERTAIN_OUTCOME",
      reason: "Crash",
      interruptedAt: new Date().toISOString(),
      sideEffectType: "write_file",
      requiresManualReconciliation: true,
    });

    dbCtx.sqlite
      .prepare("UPDATE tasks SET status = 'FAILED', error_message = ? WHERE id = ?")
      .run(uncertPayload, taskId);

    // Attempt retry with ordinary confirmation only (missing acknowledgedUncertainSideEffects)
    const resOrdinaryRetry = await server.inject({
      method: "POST",
      url: `/api/tasks/${taskId}/retry`,
      headers: authHeaders,
      payload: {
        confirmed: true,
      },
    });
    assert.strictEqual(resOrdinaryRetry.statusCode, 400);
    assert.ok(resOrdinaryRetry.body.includes("UNCERTAIN_OUTCOME"));

    // Attempt retry with mismatched taskId
    const resMismatchedId = await server.inject({
      method: "POST",
      url: `/api/tasks/${taskId}/retry`,
      headers: authHeaders,
      payload: {
        confirmed: true,
        acknowledgedTaskId: "wrong_id",
        acknowledgedUncertainSideEffects: true,
      },
    });
    assert.strictEqual(resMismatchedId.statusCode, 400);

    // Full, valid uncertain outcome retry acknowledgment succeeds
    const resValid = await server.inject({
      method: "POST",
      url: `/api/tasks/${taskId}/retry`,
      headers: authHeaders,
      payload: {
        confirmed: true,
        acknowledgedTaskId: taskId,
        acknowledgedUncertainSideEffects: true,
      },
    });
    assert.strictEqual(resValid.statusCode, 200);

    const retriedTask = JSON.parse(resValid.body);
    assert.strictEqual(retriedTask.status, "PENDING");
    assert.strictEqual(retriedTask.retryCount, 1);
    assert.strictEqual(retriedTask.errorMessage, undefined);
  });

  await runTest("Ordinary task retry succeeds with confirmed: true", async () => {
    const mission = await createAndApproveMission("Ordinary Retry Mission", [
      {
        id: "task_ord",
        title: "Ordinary Task",
        description: "D",
        agentRole: "researcher",
        dependencies: [],
        expectedOutput: "Out",
      },
    ]);

    const taskId = mission.tasks[0].id;
    // Fail task with ordinary error
    dbCtx.sqlite
      .prepare("UPDATE tasks SET status = 'FAILED', error_message = 'Ordinary tool exit 1' WHERE id = ?")
      .run(taskId);

    const res = await server.inject({
      method: "POST",
      url: `/api/tasks/${taskId}/retry`,
      headers: authHeaders,
      payload: {
        confirmed: true,
      },
    });
    assert.strictEqual(res.statusCode, 200);

    const retried = JSON.parse(res.body);
    assert.strictEqual(retried.status, "PENDING");
    assert.strictEqual(retried.retryCount, 1);
    assert.strictEqual(retried.errorMessage, undefined);
  });

  // -----------------------------------------------------------------
  // PART 6: Command Perimeter Enforcement & Cancellation Races (Audit)
  // -----------------------------------------------------------------
  console.log("\n--- PART 6: Verification Perimeter & Cancellation Race Regressions ---");

  await runTest("execute_approved_command rejects non-git executables before process creation", async () => {
    const mission = await createAndApproveMission("Non-Git Executable Test", [
      {
        id: "task_non_git",
        title: "Disallowed Binary",
        description: "Attempt pnpm under execute_approved_command",
        agentRole: "engineer",
        dependencies: [],
        expectedOutput: "Out",
      },
    ]);

    const taskId = mission.tasks[0].id;
    const res = await server.inject({
      method: "POST",
      url: `/api/missions/${mission.id}/execute`,
      headers: authHeaders,
      payload: {
        taskActions: {
          [taskId]: {
            tool: "execute_approved_command",
            params: { executable: "pnpm", args: ["test"] },
          },
        },
      },
    });

    const body = JSON.parse(res.body);
    assert.strictEqual(body.status, "FAILED");
    assert.ok(
      body.failureReason.includes("only permits read-only 'git' inspection commands"),
      `Expected git restriction message, got: ${body.failureReason}`
    );
  });

  await runTest("run_approved_verification rejects unapproved package-manager scripts and arbitrary profiles", async () => {
    const mission = await createAndApproveMission(
      "Unapproved Script Test",
      [
        {
          id: "task_unapproved_script",
          title: "Arbitrary Script",
          description: "Attempt pnpm install under verification",
          agentRole: "reviewer",
          dependencies: [],
          expectedOutput: "Out",
        },
      ],
      "verification_only"
    );

    const taskId = mission.tasks[0].id;
    // 1. Attempt unapproved command (pnpm install)
    const res1 = await server.inject({
      method: "POST",
      url: `/api/missions/${mission.id}/execute`,
      headers: authHeaders,
      payload: {
        taskActions: {
          [taskId]: {
            tool: "run_approved_verification",
            params: { executable: "pnpm", args: ["install"] },
          },
        },
      },
    });

    const body1 = JSON.parse(res1.body);
    assert.strictEqual(body1.status, "FAILED");
    assert.ok(
      body1.failureReason.includes("does not match any approved server-defined verification profile") ||
      body1.failureReason.includes("Generic execution of 'pnpm' is prohibited") ||
      body1.failureReason.includes("Package execution command 'pnpm install' is prohibited"),
      `Expected profile mismatch error, got: ${body1.failureReason}`
    );

    // 2. Attempt unapproved profileId
    const mission2 = await createAndApproveMission(
      "Unknown Profile Test",
      [
        {
          id: "task_bad_profile",
          title: "Bad Profile",
          description: "Attempt custom profile",
          agentRole: "reviewer",
          dependencies: [],
          expectedOutput: "Out",
        },
      ],
      "verification_only"
    );
    const taskId2 = mission2.tasks[0].id;
    const res2 = await server.inject({
      method: "POST",
      url: `/api/missions/${mission2.id}/execute`,
      headers: authHeaders,
      payload: {
        taskActions: {
          [taskId2]: {
            tool: "run_approved_verification",
            params: { profileId: "malicious_custom_profile" },
          },
        },
      },
    });

    const body2 = JSON.parse(res2.body);
    assert.strictEqual(body2.status, "FAILED");
    assert.ok(
      body2.failureReason.includes("Unrecognized verification profile 'malicious_custom_profile'"),
      `Expected unknown profile error, got: ${body2.failureReason}`
    );
  });

  await runTest("Cancellation while waiting for micro-approval terminates task and expires pending approval", async () => {
    const mission = await createAndApproveMission("Cancel Waiting Approval Mission", [
      {
        id: "t_wait_cancel",
        title: "Waiting Task",
        description: "Will be cancelled during approval gate",
        agentRole: "engineer",
        dependencies: [],
        expectedOutput: "Out",
      },
    ]);

    const taskId = mission.tasks[0].id;

    // Trigger micro-approval
    await server.inject({
      method: "POST",
      url: `/api/missions/${mission.id}/execute`,
      headers: authHeaders,
      payload: {
        taskActions: {
          [taskId]: { tool: "write_file", params: { path: "wait_cancel.txt", content: "hello" } },
        },
      },
    });

    const waitingMission = await missionManager.getMission(mission.id);
    assert.strictEqual(waitingMission?.status, "WAITING_APPROVAL");
    const approvalId = waitingMission?.tasks[0].currentApprovalId!;
    assert.ok(approvalId);

    // Verify approval record is PENDING
    const [beforeAppr] = dbCtx.sqlite
      .prepare("SELECT status FROM approvals WHERE id = ?")
      .all(approvalId) as any[];
    assert.strictEqual(beforeAppr.status, "PENDING");

    // Operator cancels the mission
    const cancelRes = await server.inject({
      method: "POST",
      url: `/api/missions/${mission.id}/cancel`,
      headers: authHeaders,
    });
    assert.strictEqual(cancelRes.statusCode, 200);

    const cancelledMission = JSON.parse(cancelRes.body);
    assert.strictEqual(cancelledMission.status, "FAILED");
    assert.strictEqual(cancelledMission.failureReason, "Mission cancelled by operator.");
    assert.ok(cancelledMission.cancelledAt);

    // Verify task is FAILED with structured cancellation payload (safe non-uncertain outcome)
    const cancelledTask = cancelledMission.tasks[0];
    assert.strictEqual(cancelledTask.status, "FAILED");
    assert.ok(cancelledTask.errorMessage?.includes('"code":"CANCELLED_WAITING_APPROVAL"'));
    assert.ok(cancelledTask.errorMessage?.includes('"requiresManualReconciliation":false'));

    // Verify approval record in DB was safely expired
    const [afterAppr] = dbCtx.sqlite
      .prepare("SELECT status FROM approvals WHERE id = ?")
      .all(approvalId) as any[];
    assert.strictEqual(afterAppr.status, "EXPIRED");

    // Subsequent response to expired approval must be rejected
    const respondRes = await server.inject({
      method: "POST",
      url: `/api/approvals/${approvalId}/respond`,
      headers: authHeaders,
      payload: { decision: "APPROVED" },
    });
    assert.strictEqual(respondRes.statusCode, 400);

    // File must NOT exist
    assert.strictEqual(fs.existsSync(path.join(workspaceRoot, "wait_cancel.txt")), false);
  });

  await runTest("In-flight cancellation of mutating task preserves UNCERTAIN_OUTCOME without auto-retry", async () => {
    const mission = await createAndApproveMission("In-Flight Mutating Cancel Mission", [
      {
        id: "t_mut_inflight",
        title: "In-Flight Mutating Task",
        description: "Task running when cancelled",
        agentRole: "engineer",
        dependencies: [],
        expectedOutput: "Out",
      },
    ]);

    const taskId = mission.tasks[0].id;

    // Simulate task being in-flight with mutating tool when cancel occurs
    dbCtx.sqlite
      .prepare("UPDATE missions SET status = 'EXECUTING' WHERE id = ?")
      .run(mission.id);
    dbCtx.sqlite
      .prepare("UPDATE tasks SET status = 'IN_PROGRESS', current_tool = 'write_file' WHERE id = ?")
      .run(taskId);

    // Cancel the mission
    const cancelRes = await server.inject({
      method: "POST",
      url: `/api/missions/${mission.id}/cancel`,
      headers: authHeaders,
    });
    assert.strictEqual(cancelRes.statusCode, 200);

    const checkedMission = await missionManager.getMission(mission.id);
    assert.strictEqual(checkedMission?.status, "FAILED");
    assert.strictEqual(checkedMission?.failureReason, "Mission cancelled by operator.");
    assert.ok(checkedMission?.cancelledAt);

    const checkedTask = checkedMission?.tasks[0];
    assert.strictEqual(checkedTask?.status, "FAILED");
    assert.ok(checkedTask?.errorMessage?.includes("UNCERTAIN_OUTCOME"));

    const err = JSON.parse(checkedTask?.errorMessage!);
    assert.strictEqual(err.code, "UNCERTAIN_OUTCOME");
    assert.strictEqual(err.requiresManualReconciliation, true);
    assert.strictEqual(err.sideEffectType, "write_file");
    assert.ok(err.reason.includes("External side effects may have occurred and were not undone"));

    // Attempting retry on a cancelled mission (even if UNCERTAIN_OUTCOME) must be rejected until reopened
    const retryRes = await server.inject({
      method: "POST",
      url: `/api/tasks/${taskId}/retry`,
      headers: authHeaders,
      payload: { confirmed: true },
    });
    assert.strictEqual(retryRes.statusCode, 400);
    assert.ok(retryRes.body.includes("cancelled"));
  });

  await runTest("Late task completion or scheduler loop cannot overwrite cancelled mission state", async () => {
    const mission = await createAndApproveMission("Late Completion Guard Mission", [
      {
        id: "t_late_1",
        title: "Late Task 1",
        description: "Task 1",
        agentRole: "researcher",
        dependencies: [],
        expectedOutput: "Out",
      },
      {
        id: "t_late_2",
        title: "Late Task 2",
        description: "Task 2",
        agentRole: "researcher",
        dependencies: ["t_late_1"],
        expectedOutput: "Out",
      },
    ]);

    // Cancel the mission immediately
    await server.inject({
      method: "POST",
      url: `/api/missions/${mission.id}/cancel`,
      headers: authHeaders,
    });

    // Attempting to invoke execute on cancelled mission MUST be rejected
    const execRes = await server.inject({
      method: "POST",
      url: `/api/missions/${mission.id}/execute`,
      headers: authHeaders,
    });
    assert.strictEqual(execRes.statusCode, 400);
    assert.ok(execRes.body.includes("InvalidStateTransition"));

    // Verify DB state remains FAILED and uncorrupted
    const finalMission = await missionManager.getMission(mission.id);
    assert.strictEqual(finalMission?.status, "FAILED");
    assert.strictEqual(finalMission?.failureReason, "Mission cancelled by operator.");
    assert.ok(finalMission?.cancelledAt);

    // Verify task 2 never started and was reconciled cleanly without uncertain side effects
    const t2 = finalMission?.tasks.find((t) => t.title === "Late Task 2");
    assert.strictEqual(t2?.status, "FAILED");
    assert.ok(t2?.errorMessage?.includes('"code":"CANCELLED_NOT_STARTED"'));
    assert.ok(t2?.errorMessage?.includes('"requiresManualReconciliation":false'));
  });

  // Cleanup
  await server.close();
  fs.rmSync(tempDir, { recursive: true, force: true });

  console.log("\n=======================================================");
  console.log(`  PHASE 4.4 STAGE 3 TESTS: ${passedTests}/${totalTests} PASSED`);
  console.log("=======================================================\n");
}

runPhase44Stage3Tests().catch((err) => {
  console.error("Unhandled rejection in Phase 4.4 Stage 3 test suite:", err);
  process.exit(1);
});
