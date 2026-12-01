import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { DatabaseSync } from "node:sqlite";
import { runDatabaseMigrations, initDatabase } from "./db/client.js";
import { missions, tasks } from "./db/schema.js";
import { MissionManager } from "./mission/manager.js";
import type {
  ExecutionScope,
  Task,
  Mission,
  CanonicalTaskPayload,
  CanonicalPlanPayload,
  UncertainOutcomePayload,
  MissionApprovalRequest,
  TaskRetryRequest,
  MissionPlan,
} from "@chief/types";

async function runPhase44Stage1Tests() {
  console.log("\n=======================================================");
  console.log("  CHIEF Milestone 4 — Phase 4.4 Stage 1 Test Suite");
  console.log("  Types & Migration 6 Verification");
  console.log("=======================================================\n");

  let passedTests = 0;
  let totalTests = 0;

  function runTest(name: string, fn: () => void | Promise<void>) {
    totalTests++;
    process.stdout.write(`[TEST ${totalTests}] ${name}... `);
    try {
      const res = fn();
      if (res instanceof Promise) {
        throw new Error("Synchronous test runner expected");
      }
      console.log("PASSED");
      passedTests++;
    } catch (err) {
      console.log("FAILED");
      console.error(err);
      throw err;
    }
  }

  async function runAsyncTest(name: string, fn: () => Promise<void>) {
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

  // -----------------------------------------------------------------
  // PART 1: Shared Types & Contract Compile-Time / Runtime Verification
  // -----------------------------------------------------------------
  console.log("--- PART 1: Shared Types & Contract Verification ---");

  runTest("ExecutionScope union values match approved specification", () => {
    const validScopes: ExecutionScope[] = [
      "read_only",
      "workspace_write",
      "verification_only",
      "full_execution",
    ];
    assert.strictEqual(validScopes.length, 4);
    assert.ok(validScopes.includes("read_only"));
    assert.ok(validScopes.includes("workspace_write"));
    assert.ok(validScopes.includes("verification_only"));
    assert.ok(validScopes.includes("full_execution"));
  });

  runTest("Task and Mission interfaces accommodate Phase 4.4 execution fields", () => {
    const sampleTask: Task = {
      id: "task_test_1",
      missionId: "mission_test_1",
      title: "Run unit test suite",
      description: "Verify verification profiles",
      agentRole: "reviewer",
      status: "FAILED",
      sequenceOrder: 0,
      dependencies: [],
      expectedOutput: "All tests pass",
      outputSummary: "Failure on assertion",
      errorMessage: JSON.stringify({
        code: "UNCERTAIN_OUTCOME",
        reason: "Crash during write",
        interruptedAt: "2026-11-25T17:00:00.000Z",
        sideEffectType: "file_write",
        requiresManualReconciliation: true,
      }),
      retryCount: 1,
      currentTool: "run_approved_verification",
      currentApprovalId: "appr_12345",
      createdAt: new Date().toISOString(),
      completedAt: new Date().toISOString(),
    };

    assert.strictEqual(sampleTask.retryCount, 1);
    assert.strictEqual(sampleTask.currentTool, "run_approved_verification");
    assert.strictEqual(sampleTask.currentApprovalId, "appr_12345");
    assert.ok(sampleTask.errorMessage?.includes("UNCERTAIN_OUTCOME"));

    const sampleMission: Mission = {
      id: "mission_test_1",
      title: "Controlled Mission Execution",
      objective: "Verify end-to-end mission",
      summary: "Plan summary",
      status: "PLANNING",
      tasks: [sampleTask],
      failureReason: "Execution timeout",
      cancelledAt: "2026-11-25T17:05:00.000Z",
      workspaceRoot: "/canonical/workspace",
      planHash: "a1b2c3d4e5f67890123456789abcdef0123456789abcdef0123456789abcdef0",
      approvedAt: "2026-11-25T17:01:00.000Z",
      approvedBy: "chief:local_operator",
      executionScope: "verification_only",
      approvalAuditId: "audit_appr_9999",
      createdAt: new Date().toISOString(),
    };

    assert.strictEqual(sampleMission.workspaceRoot, "/canonical/workspace");
    assert.strictEqual(sampleMission.planHash?.length, 64);
    assert.strictEqual(sampleMission.executionScope, "verification_only");
    assert.strictEqual(sampleMission.approvedBy, "chief:local_operator");
    assert.strictEqual(sampleMission.approvalAuditId, "audit_appr_9999");
  });

  runTest("Canonical plan payloads, UncertainOutcome, and Request interfaces", () => {
    const taskPayload: CanonicalTaskPayload = {
      id: "task_1",
      sequenceOrder: 0,
      agentRole: "engineer",
      title: "Write module",
      description: "Implement core algorithm",
      dependencies: ["dep_a", "dep_b"],
      expectedOutput: "Clean build",
    };

    const planPayload: CanonicalPlanPayload = {
      version: 1,
      title: "Core implementation",
      objective: "Build feature",
      summary: "Canonical summary",
      tasks: [taskPayload],
    };
    assert.strictEqual(planPayload.version, 1);
    assert.strictEqual(planPayload.tasks.length, 1);

    const uncertainOutcome: UncertainOutcomePayload = {
      code: "UNCERTAIN_OUTCOME",
      reason: "SIGTERM received during file write",
      interruptedAt: "2026-11-25T17:10:00.000Z",
      sideEffectType: "file_write",
      requiresManualReconciliation: true,
      toolName: "execute_approved_command",
      targetPathOrCommand: "git commit",
    };
    assert.strictEqual(uncertainOutcome.code, "UNCERTAIN_OUTCOME");
    assert.strictEqual(uncertainOutcome.requiresManualReconciliation, true);

    const approvalReq: MissionApprovalRequest = {
      workspaceRoot: "/canonical/workspace",
      executionScope: "full_execution",
    };
    assert.strictEqual(approvalReq.executionScope, "full_execution");

    const retryReq: TaskRetryRequest = {
      confirmed: true,
      acknowledgedTaskId: "task_1",
      acknowledgedUncertainSideEffects: true,
    };
    assert.strictEqual(retryReq.confirmed, true);
    assert.strictEqual(retryReq.acknowledgedUncertainSideEffects, true);
  });

  // -----------------------------------------------------------------
  // PART 2: Fresh Database Migration 6 Initialization
  // -----------------------------------------------------------------
  console.log("\n--- PART 2: Fresh Database Initialization (v6) ---");

  runTest("Fresh in-memory database migrates cleanly to user_version 6", () => {
    const sqlite = new DatabaseSync(":memory:");
    runDatabaseMigrations(sqlite);

    const versionRow = sqlite.prepare("PRAGMA user_version;").get() as Record<string, unknown>;
    const version = Number(Object.values(versionRow)[0]);
    assert.ok(version >= 6, `Fresh database must reach at least user_version 6 (got ${version})`);

    // Verify tasks table columns
    const taskCols = (sqlite.prepare("PRAGMA table_info(tasks);").all() as Array<{ name: string; type: string; dflt_value: unknown }>)
      .reduce((acc, c) => ({ ...acc, [c.name]: c }), {} as Record<string, any>);

    assert.ok("error_message" in taskCols, "tasks table must have error_message column");
    assert.ok("retry_count" in taskCols, "tasks table must have retry_count column");
    assert.ok("current_tool" in taskCols, "tasks table must have current_tool column");
    assert.ok("current_approval_id" in taskCols, "tasks table must have current_approval_id column");
    assert.strictEqual(taskCols.retry_count.dflt_value, "0", "retry_count must default to 0");

    // Verify missions table columns
    const missionCols = (sqlite.prepare("PRAGMA table_info(missions);").all() as Array<{ name: string }>)
      .reduce((acc, c) => ({ ...acc, [c.name]: true }), {} as Record<string, boolean>);

    assert.ok(missionCols.failure_reason, "missions table must have failure_reason column");
    assert.ok(missionCols.cancelled_at, "missions table must have cancelled_at column");
    assert.ok(missionCols.workspace_root, "missions table must have workspace_root column");
    assert.ok(missionCols.plan_hash, "missions table must have plan_hash column");
    assert.ok(missionCols.approved_at, "missions table must have approved_at column");
    assert.ok(missionCols.approved_by, "missions table must have approved_by column");
    assert.ok(missionCols.execution_scope, "missions table must have execution_scope column");
    assert.ok(missionCols.approval_audit_id, "missions table must have approval_audit_id column");

    sqlite.close();
  });

  // -----------------------------------------------------------------
  // PART 3: Upgrade Migration from Existing v5 Database
  // -----------------------------------------------------------------
  console.log("\n--- PART 3: Upgrading Existing v5 Database to v6 ---");

  runTest("Upgrading pre-existing v5 database preserves data and adds all columns", () => {
    const sqlite = new DatabaseSync(":memory:");

    // 1. Manually build a v5 database state
    sqlite.exec(`
      CREATE TABLE missions (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        objective TEXT NOT NULL,
        summary TEXT,
        status TEXT NOT NULL DEFAULT 'DRAFT',
        created_at TEXT NOT NULL,
        completed_at TEXT
      );

      CREATE TABLE tasks (
        id TEXT PRIMARY KEY,
        mission_id TEXT NOT NULL REFERENCES missions(id) ON DELETE CASCADE,
        title TEXT NOT NULL,
        description TEXT NOT NULL,
        agent_role TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'PENDING',
        sequence_order INTEGER NOT NULL DEFAULT 0,
        dependencies TEXT NOT NULL DEFAULT '[]',
        expected_output TEXT,
        output_summary TEXT,
        created_at TEXT NOT NULL,
        completed_at TEXT
      );

      CREATE TABLE approvals (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        action_type TEXT NOT NULL,
        description TEXT NOT NULL,
        payload TEXT NOT NULL,
        payload_hash TEXT NOT NULL DEFAULT '',
        workspace_root TEXT NOT NULL DEFAULT '',
        risk_level TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'PENDING',
        created_at TEXT NOT NULL,
        expires_at TEXT NOT NULL DEFAULT '',
        responded_at TEXT
      );

      CREATE TABLE artifacts (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        file_path TEXT NOT NULL,
        artifact_type TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE TABLE audit_logs (
        id TEXT PRIMARY KEY,
        mission_id TEXT NOT NULL,
        task_id TEXT NOT NULL,
        agent_role TEXT NOT NULL,
        tool_name TEXT NOT NULL,
        operation TEXT NOT NULL,
        workspace_root TEXT NOT NULL,
        target_path_or_command TEXT NOT NULL,
        approval_id TEXT,
        approval_decision TEXT NOT NULL,
        status TEXT NOT NULL,
        block_reason TEXT,
        exit_code INTEGER,
        output_summary TEXT,
        started_at TEXT NOT NULL,
        completed_at TEXT NOT NULL,
        duration_ms INTEGER NOT NULL
      );

      CREATE TABLE workspace_trust (
        canonical_path TEXT PRIMARY KEY,
        trusted_at TEXT NOT NULL,
        granted_by TEXT NOT NULL DEFAULT 'human_user',
        revoked_at TEXT,
        revocation_reason TEXT
      );

      CREATE TABLE conversations (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE messages (
        id TEXT PRIMARY KEY,
        conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
        role TEXT NOT NULL,
        content TEXT NOT NULL,
        intent_category TEXT,
        intent_data TEXT,
        created_at TEXT NOT NULL
      );

      CREATE TABLE memories (
        id TEXT PRIMARY KEY,
        category TEXT NOT NULL,
        key TEXT NOT NULL,
        content TEXT NOT NULL,
        source_type TEXT NOT NULL,
        source_id TEXT,
        provenance TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      PRAGMA user_version = 5;
    `);

    // 2. Insert existing v5 mission and task data
    sqlite.prepare(`
      INSERT INTO missions (id, title, objective, summary, status, created_at)
      VALUES ('mission_v5_1', 'Milestone 4 Plan', 'Execute tasks', 'Summary text', 'PLANNING', '2026-11-25T16:00:00.000Z');
    `).run();

    sqlite.prepare(`
      INSERT INTO tasks (id, mission_id, title, description, agent_role, status, sequence_order, dependencies, created_at)
      VALUES ('task_v5_1', 'mission_v5_1', 'Implement Stage 1', 'Types and migration', 'engineer', 'PENDING', 0, '[]', '2026-11-25T16:01:00.000Z');
    `).run();

    // Verify v5 initial state
    const preVer = Number(Object.values(sqlite.prepare("PRAGMA user_version;").get() as any)[0]);
    assert.strictEqual(preVer, 5);

    // 3. Run migration to v6
    runDatabaseMigrations(sqlite);

    // Verify version updated to at least 6
    const postVer = Number(Object.values(sqlite.prepare("PRAGMA user_version;").get() as any)[0]);
    assert.ok(postVer >= 6, `Upgraded database must reach at least user_version 6 (got ${postVer})`);

    // 4. Verify pre-existing data was preserved untouched
    const missionRow = sqlite.prepare("SELECT * FROM missions WHERE id = 'mission_v5_1'").get() as any;
    assert.strictEqual(missionRow.title, "Milestone 4 Plan");
    assert.strictEqual(missionRow.failure_reason, null);
    assert.strictEqual(missionRow.plan_hash, null);
    assert.strictEqual(missionRow.workspace_root, null);

    const taskRow = sqlite.prepare("SELECT * FROM tasks WHERE id = 'task_v5_1'").get() as any;
    assert.strictEqual(taskRow.title, "Implement Stage 1");
    assert.strictEqual(taskRow.retry_count, 0, "Default retry_count on pre-existing task must be 0");
    assert.strictEqual(taskRow.error_message, null);
    assert.strictEqual(taskRow.current_tool, null);

    // 5. Verify new Phase 4.4 updates succeed
    sqlite.prepare(`
      UPDATE missions
      SET plan_hash = 'hash_abcdef1234567890', workspace_root = '/my/workspace', approved_at = '2026-11-25T16:30:00.000Z', approved_by = 'chief:local_operator', execution_scope = 'read_only'
      WHERE id = 'mission_v5_1';
    `).run();

    const updatedMission = sqlite.prepare("SELECT * FROM missions WHERE id = 'mission_v5_1'").get() as any;
    assert.strictEqual(updatedMission.plan_hash, "hash_abcdef1234567890");
    assert.strictEqual(updatedMission.workspace_root, "/my/workspace");
    assert.strictEqual(updatedMission.execution_scope, "read_only");

    sqlite.close();
  });

  // -----------------------------------------------------------------
  // PART 4: Migration Idempotency
  // -----------------------------------------------------------------
  console.log("\n--- PART 4: Migration Idempotency ---");

  runTest("Re-running Migration 6 on already-migrated database is safe and idempotent", () => {
    const sqlite = new DatabaseSync(":memory:");
    runDatabaseMigrations(sqlite);

    const ver1 = Number(Object.values(sqlite.prepare("PRAGMA user_version;").get() as any)[0]);
    assert.ok(ver1 >= 6, `Initial migration must reach at least user_version 6 (got ${ver1})`);

    // Run again
    assert.doesNotThrow(() => {
      runDatabaseMigrations(sqlite);
    });

    const ver2 = Number(Object.values(sqlite.prepare("PRAGMA user_version;").get() as any)[0]);
    assert.strictEqual(ver2, ver1, "Idempotent re-run must keep user_version constant");

    sqlite.close();
  });

  // -----------------------------------------------------------------
  // PART 5: Append-Only Immutability Triggers on audit_logs
  // -----------------------------------------------------------------
  console.log("\n--- PART 5: Append-Only Immutability Triggers ---");

  runTest("prevent_audit_logs_update trigger strictly blocks UPDATE on audit_logs", () => {
    const sqlite = new DatabaseSync(":memory:");
    runDatabaseMigrations(sqlite);

    // Insert an audit log entry
    sqlite.prepare(`
      INSERT INTO audit_logs (
        id, mission_id, task_id, agent_role, tool_name, operation,
        workspace_root, target_path_or_command, approval_decision,
        status, output_summary, started_at, completed_at, duration_ms
      ) VALUES (
        'audit_test_1', 'mission_1', 'task_1', 'system', 'test_tool', 'test_op',
        '/workspace', 'test_target', 'AUTO_APPROVED', 'SUCCESS', 'Done',
        '2026-11-25T17:00:00.000Z', '2026-11-25T17:00:01.000Z', 1000
      );
    `).run();

    // Verify insertion succeeded
    const countBefore = (sqlite.prepare("SELECT count(*) as cnt FROM audit_logs").get() as any).cnt;
    assert.strictEqual(countBefore, 1);

    // Attempt to UPDATE the row
    let updateError: Error | null = null;
    try {
      sqlite.prepare("UPDATE audit_logs SET status = 'FAILED' WHERE id = 'audit_test_1';").run();
    } catch (err) {
      updateError = err as Error;
    }

    assert.ok(updateError, "UPDATE on audit_logs must throw an error");
    assert.ok(
      updateError.message.includes("Security violation: audit_logs records are strictly append-only and cannot be updated"),
      `Expected security trigger message but got: ${updateError.message}`
    );

    // Verify row was NOT modified
    const row = sqlite.prepare("SELECT status FROM audit_logs WHERE id = 'audit_test_1'").get() as any;
    assert.strictEqual(row.status, "SUCCESS", "Row status must remain SUCCESS");

    sqlite.close();
  });

  runTest("prevent_audit_logs_delete trigger strictly blocks DELETE on audit_logs", () => {
    const sqlite = new DatabaseSync(":memory:");
    runDatabaseMigrations(sqlite);

    // Insert an audit log entry
    sqlite.prepare(`
      INSERT INTO audit_logs (
        id, mission_id, task_id, agent_role, tool_name, operation,
        workspace_root, target_path_or_command, approval_decision,
        status, output_summary, started_at, completed_at, duration_ms
      ) VALUES (
        'audit_test_2', 'mission_1', 'task_1', 'system', 'test_tool', 'test_op',
        '/workspace', 'test_target', 'HUMAN_APPROVED', 'SUCCESS', 'Done',
        '2026-11-25T17:00:00.000Z', '2026-11-25T17:00:01.000Z', 1000
      );
    `).run();

    // Attempt to DELETE the row
    let deleteError: Error | null = null;
    try {
      sqlite.prepare("DELETE FROM audit_logs WHERE id = 'audit_test_2';").run();
    } catch (err) {
      deleteError = err as Error;
    }

    assert.ok(deleteError, "DELETE on audit_logs must throw an error");
    assert.ok(
      deleteError.message.includes("Security violation: audit_logs records are strictly append-only and cannot be deleted"),
      `Expected security trigger message but got: ${deleteError.message}`
    );

    // Verify row was NOT deleted
    const row = sqlite.prepare("SELECT id FROM audit_logs WHERE id = 'audit_test_2'").get() as any;
    assert.ok(row, "Row must still exist in audit_logs");

    sqlite.close();
  });

  // -----------------------------------------------------------------
  // PART 6: Transactional Rollback on Migration Error
  // -----------------------------------------------------------------
  console.log("\n--- PART 6: Transactional Migration Rollback Safety ---");

  runTest("Migration error triggers clean ROLLBACK without advancing user_version", () => {
    const sqlite = new DatabaseSync(":memory:");
    sqlite.exec(`
      CREATE TABLE missions (id TEXT PRIMARY KEY);
      CREATE VIEW tasks AS SELECT 1 AS id;
      CREATE TABLE audit_logs (id TEXT PRIMARY KEY);
      PRAGMA user_version = 5;
    `);

    let migrationError: Error | null = null;
    try {
      runDatabaseMigrations(sqlite);
    } catch (err) {
      migrationError = err as Error;
    }

    assert.ok(migrationError, "Migration should fail due to tasks being a VIEW");
    assert.ok(
      migrationError.message.includes("Migration 6 failed and rolled back cleanly"),
      `Expected rollback message but got: ${migrationError.message}`
    );

    // Assert user_version remains 5
    const version = Number(Object.values(sqlite.prepare("PRAGMA user_version;").get() as any)[0]);
    assert.strictEqual(version, 5, "user_version must remain 5 after rollback");

    sqlite.close();
  });

  // -----------------------------------------------------------------
  // PART 7: MissionManager Integration with Migration 6 Fields
  // -----------------------------------------------------------------
  console.log("\n--- PART 7: MissionManager Integration ---");

  await runAsyncTest("createMissionWithPlan, getMission, and listMissions map Stage 1 fields", async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "chief-p44-s1-test-"));
    const dbPath = path.join(tempDir, "test.db");

    const dbCtx = initDatabase(dbPath);
    const manager = new MissionManager(dbCtx);

    const plan: MissionPlan = {
      title: "Stage 1 Verification Mission",
      objective: "Verify migration 6 mapping in MissionManager",
      summary: "Executive summary of Stage 1 verification",
      tasks: [
        {
          id: "task_s1_1",
          title: "Run TypeScript checks",
          description: "Verify compilation",
          agentRole: "reviewer",
          dependencies: [],
          expectedOutput: "No errors",
        },
        {
          id: "task_s1_2",
          title: "Run Unit Tests",
          description: "Verify tests pass",
          agentRole: "engineer",
          dependencies: ["task_s1_1"],
          expectedOutput: "All tests pass",
        },
      ],
    };

    const mission = await manager.createMissionWithPlan(plan);
    assert.strictEqual(mission.status, "PLANNING");
    assert.strictEqual(mission.summary, "Executive summary of Stage 1 verification");
    assert.strictEqual(mission.tasks.length, 2);

    // Verify in-memory task objects from createMissionWithPlan include retryCount: 0 and execution fields
    assert.strictEqual(mission.tasks[0].retryCount, 0, "createMissionWithPlan tasks must have retryCount: 0");
    assert.strictEqual(mission.tasks[0].errorMessage, undefined);
    assert.strictEqual(mission.tasks[0].currentTool, undefined);
    assert.strictEqual(mission.tasks[0].currentApprovalId, undefined);
    assert.deepStrictEqual(mission.tasks[0].dependencies, []);
    assert.strictEqual(mission.tasks[0].expectedOutput, "No errors");

    assert.strictEqual(mission.tasks[1].retryCount, 0, "createMissionWithPlan tasks must have retryCount: 0");
    assert.strictEqual(mission.tasks[1].dependencies?.length, 1);
    assert.strictEqual(mission.tasks[1].expectedOutput, "All tests pass");

    // Fetch via getMission
    const fetched = await manager.getMission(mission.id);
    assert.ok(fetched);
    assert.strictEqual(fetched.id, mission.id);
    assert.strictEqual(fetched.failureReason, undefined);
    assert.strictEqual(fetched.planHash, undefined);
    assert.strictEqual(fetched.tasks[0].retryCount, 0);
    assert.strictEqual(fetched.tasks[0].errorMessage, undefined);
    assert.strictEqual(fetched.tasks[0].currentTool, undefined);
    assert.strictEqual(fetched.tasks[0].currentApprovalId, undefined);

    // Manually update task with Phase 4.4 execution metadata in SQLite to verify reading back
    dbCtx.sqlite.prepare(`
      UPDATE tasks 
      SET error_message = ?, retry_count = 2, current_tool = 'run_approved_verification', current_approval_id = 'appr_abc'
      WHERE id = ?;
    `).run(
      JSON.stringify({ code: "UNCERTAIN_OUTCOME", reason: "Interrupted" }),
      fetched.tasks[0].id
    );

    dbCtx.sqlite.prepare(`
      UPDATE missions
      SET plan_hash = 'abcdef1234567890', workspace_root = '/path/to/work', approved_by = 'chief:local_operator', execution_scope = 'read_only', approval_audit_id = 'audit_appr_1'
      WHERE id = ?;
    `).run(mission.id);

    const reFetched = await manager.getMission(mission.id);
    assert.ok(reFetched);
    assert.strictEqual(reFetched.planHash, "abcdef1234567890");
    assert.strictEqual(reFetched.workspaceRoot, "/path/to/work");
    assert.strictEqual(reFetched.approvedBy, "chief:local_operator");
    assert.strictEqual(reFetched.executionScope, "read_only");
    assert.strictEqual(reFetched.approvalAuditId, "audit_appr_1");

    const reTask = reFetched.tasks[0];
    assert.strictEqual(reTask.retryCount, 2);
    assert.strictEqual(reTask.currentTool, "run_approved_verification");
    assert.strictEqual(reTask.currentApprovalId, "appr_abc");
    assert.ok(reTask.errorMessage?.includes("UNCERTAIN_OUTCOME"));

    // Verify transitionTaskStatus return object mapping
    // Transition mission to EXECUTING to permit task transition
    await manager.transitionMissionStatus(mission.id, "EXECUTING");

    const transitionedTask = await manager.transitionTaskStatus(reTask.id, "IN_PROGRESS", "Task started");
    assert.strictEqual(transitionedTask.status, "IN_PROGRESS");
    assert.strictEqual(transitionedTask.outputSummary, "Task started");
    assert.strictEqual(transitionedTask.retryCount, 2, "transitionTaskStatus must return mapped retryCount");
    assert.strictEqual(transitionedTask.currentTool, "run_approved_verification", "transitionTaskStatus must return mapped currentTool");
    assert.strictEqual(transitionedTask.currentApprovalId, "appr_abc", "transitionTaskStatus must return mapped currentApprovalId");
    assert.ok(transitionedTask.errorMessage?.includes("UNCERTAIN_OUTCOME"), "transitionTaskStatus must return mapped errorMessage");
    assert.deepStrictEqual(transitionedTask.dependencies, [], "transitionTaskStatus must return parsed dependencies");
    assert.strictEqual(transitionedTask.expectedOutput, "No errors", "transitionTaskStatus must return expectedOutput");

    // Verify listMissions also returns mapped fields
    const list = await manager.listMissions();
    const item = list.find((m) => m.id === mission.id);
    assert.ok(item);
    assert.strictEqual(item.planHash, "abcdef1234567890");
    assert.strictEqual(item.tasks[0].retryCount, 2);

    dbCtx.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  console.log("\n=======================================================");
  console.log(`  PHASE 4.4 STAGE 1 TESTS: ${passedTests}/${totalTests} PASSED`);
  console.log("=======================================================\n");
}

runPhase44Stage1Tests().catch((err) => {
  console.error("Unhandled rejection in Phase 4.4 Stage 1 test suite:", err);
  process.exit(1);
});
