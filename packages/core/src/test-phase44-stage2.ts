import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { buildServer } from "./index.js";
import { MockLlmProvider } from "./llm/index.js";
import { computePlanHash, buildCanonicalPlanPayload, PlanValidationError } from "./execution/plan-hash.js";
import { loadOrCreateHmacSecret, resolveOperatorIdentity } from "./security/identity.js";
import { SecurityBoundaryError, WorkspaceRegistry } from "./security/jail.js";
import { initDatabase } from "./db/client.js";
import { MissionManager } from "./mission/manager.js";
import type { Mission, Task, ExecutionScope } from "@chief/types";

async function runPhase44Stage2Tests() {
  console.log("\n=======================================================");
  console.log("  CHIEF Milestone 4 — Phase 4.4 Stage 2 Test Suite");
  console.log("  Plan Hash, Explicit Approval & Security Verification");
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
  // PART 1: Canonical Plan Hash Determinism & Mutation Sensitivity
  // -----------------------------------------------------------------
  console.log("--- PART 1: Canonical Plan Hashing ---");

  const baseMission: Mission = {
    id: "mission_test_hash",
    title: "Implement Plan Hash",
    objective: "Verify deterministic hashing",
    summary: "Plan summary line",
    status: "PLANNING",
    tasks: [
      {
        id: "task_b",
        missionId: "mission_test_hash",
        title: "Task Beta",
        description: "Description of beta",
        agentRole: "engineer",
        status: "PENDING",
        sequenceOrder: 1,
        dependencies: ["task_a"],
        expectedOutput: "Output B",
        createdAt: "2026-11-25T18:00:00.000Z",
      },
      {
        id: "task_a",
        missionId: "mission_test_hash",
        title: "Task Alpha",
        description: "Description of alpha",
        agentRole: "reviewer",
        status: "PENDING",
        sequenceOrder: 0,
        dependencies: [],
        expectedOutput: "Output A",
        createdAt: "2026-11-25T18:00:00.000Z",
      },
    ],
    createdAt: "2026-11-25T18:00:00.000Z",
  };

  runTest("Identical persisted plans produce identical hashes", () => {
    const hash1 = computePlanHash(baseMission);
    const hash2 = computePlanHash(JSON.parse(JSON.stringify(baseMission)));
    assert.strictEqual(hash1, hash2);
    assert.strictEqual(hash1.length, 64);
  });

  runTest("Changing mission summary changes the hash", () => {
    const baseHash = computePlanHash(baseMission);
    const mSum = { ...baseMission, summary: "Different summary" };
    assert.notStrictEqual(computePlanHash(mSum), baseHash);
  });

  runTest("Changing task agentRole changes the hash", () => {
    const baseHash = computePlanHash(baseMission);
    const mTaskRole: Mission = {
      ...baseMission,
      tasks: [
        baseMission.tasks[0],
        { ...baseMission.tasks[1], agentRole: "engineer" },
      ],
    };
    assert.notStrictEqual(computePlanHash(mTaskRole), baseHash);
  });

  runTest("Mission context and mission id do NOT affect the plan hash", () => {
    const baseHash = computePlanHash(baseMission);
    const mWithContext: any = {
      ...baseMission,
      id: "completely_different_mission_id_999",
      context: {
        workspaceRoot: "/some/unrelated/path",
        arbitraryKey: 42,
      },
    };
    assert.strictEqual(
      computePlanHash(mWithContext),
      baseHash,
      "Mission context and id must not affect canonical plan hash"
    );
  });

  runTest("Every approved task field changes the hash when mutated", () => {
    const baseHash = computePlanHash(baseMission);

    // 1. Task id
    const mTaskId: Mission = {
      ...baseMission,
      tasks: [baseMission.tasks[0], { ...baseMission.tasks[1], id: "task_alpha_renamed" }],
    };
    assert.notStrictEqual(computePlanHash(mTaskId), baseHash);

    // 2. Task sequenceOrder
    const mTaskSeq: Mission = {
      ...baseMission,
      tasks: [baseMission.tasks[0], { ...baseMission.tasks[1], sequenceOrder: 99 }],
    };
    assert.notStrictEqual(computePlanHash(mTaskSeq), baseHash);

    // 3. Task agentRole
    const mTaskRole: Mission = {
      ...baseMission,
      tasks: [baseMission.tasks[0], { ...baseMission.tasks[1], agentRole: "researcher" }],
    };
    assert.notStrictEqual(computePlanHash(mTaskRole), baseHash);

    // 4. Task title
    const mTaskTitle: Mission = {
      ...baseMission,
      tasks: [baseMission.tasks[0], { ...baseMission.tasks[1], title: "Task Alpha Modified" }],
    };
    assert.notStrictEqual(computePlanHash(mTaskTitle), baseHash);

    // 5. Task description
    const mTaskDesc: Mission = {
      ...baseMission,
      tasks: [baseMission.tasks[0], { ...baseMission.tasks[1], description: "Modified desc" }],
    };
    assert.notStrictEqual(computePlanHash(mTaskDesc), baseHash);

    // 6. Task dependencies
    const mTaskDeps: Mission = {
      ...baseMission,
      tasks: [baseMission.tasks[0], { ...baseMission.tasks[1], dependencies: ["new_dep"] }],
    };
    assert.notStrictEqual(computePlanHash(mTaskDeps), baseHash);

    // 7. Task expectedOutput
    const mTaskOut: Mission = {
      ...baseMission,
      tasks: [baseMission.tasks[0], { ...baseMission.tasks[1], expectedOutput: "Different output" }],
    };
    assert.notStrictEqual(computePlanHash(mTaskOut), baseHash);
  });

  runTest("Changing whitespace in a hashed text field changes the hash (verbatim byte hashing)", () => {
    const baseHash = computePlanHash(baseMission);

    // Trailing space on title
    const mTrailing = { ...baseMission, title: baseMission.title + " " };
    assert.notStrictEqual(computePlanHash(mTrailing), baseHash);

    // Leading space on task description
    const mLeading = {
      ...baseMission,
      tasks: [baseMission.tasks[0], { ...baseMission.tasks[1], description: " " + baseMission.tasks[1].description }],
    };
    assert.notStrictEqual(computePlanHash(mLeading), baseHash);

    // Internal space change
    const mInternal = {
      ...baseMission,
      summary: baseMission.summary?.replace(" ", "  "),
    };
    assert.notStrictEqual(computePlanHash(mInternal), baseHash);
  });

  runTest("Reordering dependencies without changing dependency set does NOT change hash", () => {
    const missionMultiDep: Mission = {
      ...baseMission,
      tasks: [
        {
          id: "task_multi",
          missionId: "mission_test_hash",
          title: "Multi Dep Task",
          description: "Desc",
          agentRole: "engineer",
          status: "PENDING",
          sequenceOrder: 0,
          dependencies: ["dep_gamma", "dep_alpha", "dep_beta"],
          expectedOutput: "Out",
          createdAt: "2026-11-25T18:00:00.000Z",
        },
      ],
    };

    const missionReorderedDep: Mission = {
      ...missionMultiDep,
      tasks: [
        {
          ...missionMultiDep.tasks[0],
          dependencies: ["dep_alpha", "dep_beta", "dep_gamma"],
        },
      ],
    };

    const hash1 = computePlanHash(missionMultiDep);
    const hash2 = computePlanHash(missionReorderedDep);
    assert.strictEqual(hash1, hash2, "Dependency set reordering must produce identical plan hash");
  });

  runTest("Adding, removing, or altering a dependency changes the hash", () => {
    const baseHash = computePlanHash(baseMission);

    const mAddedDep: Mission = {
      ...baseMission,
      tasks: [
        baseMission.tasks[0],
        { ...baseMission.tasks[1], dependencies: ["new_dep"] },
      ],
    };
    assert.notStrictEqual(computePlanHash(mAddedDep), baseHash);

    const mRemovedDep: Mission = {
      ...baseMission,
      tasks: [
        { ...baseMission.tasks[0], dependencies: [] },
        baseMission.tasks[1],
      ],
    };
    assert.notStrictEqual(computePlanHash(mRemovedDep), baseHash);
  });

  runTest("Deterministic task ordering, including equal sequenceOrder tie-break (id ASC)", () => {
    const missionTied: Mission = {
      ...baseMission,
      tasks: [
        { ...baseMission.tasks[0], id: "task_z", sequenceOrder: 0 },
        { ...baseMission.tasks[1], id: "task_a", sequenceOrder: 0 },
      ],
    };

    const payload = buildCanonicalPlanPayload(missionTied);
    assert.strictEqual(payload.tasks[0].id, "task_a");
    assert.strictEqual(payload.tasks[1].id, "task_z");

    // Reversed input array order
    const missionTiedReversed: Mission = {
      ...baseMission,
      tasks: [
        { ...baseMission.tasks[1], id: "task_a", sequenceOrder: 0 },
        { ...baseMission.tasks[0], id: "task_z", sequenceOrder: 0 },
      ],
    };

    assert.strictEqual(computePlanHash(missionTied), computePlanHash(missionTiedReversed));
  });

  runTest("Invalid or missing required plan fields are strictly rejected with PlanValidationError", () => {
    // Missing mission title
    assert.throws(
      () => computePlanHash({ ...baseMission, title: "" }),
      PlanValidationError
    );

    // Missing mission objective
    assert.throws(
      () => computePlanHash({ ...baseMission, objective: "" }),
      PlanValidationError
    );

    // Missing mission summary (null or undefined)
    assert.throws(
      () => computePlanHash({ ...baseMission, summary: undefined as any }),
      PlanValidationError
    );
    assert.throws(
      () => computePlanHash({ ...baseMission, summary: null as any }),
      PlanValidationError
    );

    // Empty tasks array
    assert.throws(
      () => computePlanHash({ ...baseMission, tasks: [] }),
      PlanValidationError
    );

    // Task missing id
    assert.throws(
      () => computePlanHash({ ...baseMission, tasks: [{ ...baseMission.tasks[0], id: "" }] }),
      PlanValidationError
    );

    // Task missing sequenceOrder
    assert.throws(
      () => computePlanHash({ ...baseMission, tasks: [{ ...baseMission.tasks[0], sequenceOrder: undefined as any }] }),
      PlanValidationError
    );

    // Task invalid agentRole
    assert.throws(
      () => computePlanHash({ ...baseMission, tasks: [{ ...baseMission.tasks[0], agentRole: "admin" as any }] }),
      PlanValidationError
    );

    // Task missing title
    assert.throws(
      () => computePlanHash({ ...baseMission, tasks: [{ ...baseMission.tasks[0], title: undefined as any }] }),
      PlanValidationError
    );

    // Task missing description
    assert.throws(
      () => computePlanHash({ ...baseMission, tasks: [{ ...baseMission.tasks[0], description: undefined as any }] }),
      PlanValidationError
    );

    // Task missing dependencies (not an array)
    assert.throws(
      () => computePlanHash({ ...baseMission, tasks: [{ ...baseMission.tasks[0], dependencies: undefined as any }] }),
      PlanValidationError
    );
  });

  runTest("expectedOutput nullability is handled according to the approved contract", () => {
    // Task with expectedOutput as null (as from nullable DB column) must be rejected
    assert.throws(
      () =>
        computePlanHash({
          ...baseMission,
          tasks: [{ ...baseMission.tasks[0], expectedOutput: null as any }],
        }),
      PlanValidationError,
      "Task with expectedOutput: null must throw PlanValidationError"
    );

    // Task with expectedOutput as undefined must be rejected
    assert.throws(
      () =>
        computePlanHash({
          ...baseMission,
          tasks: [{ ...baseMission.tasks[0], expectedOutput: undefined as any }],
        }),
      PlanValidationError,
      "Task with expectedOutput: undefined must throw PlanValidationError"
    );

    // Valid string expectedOutput (including valid empty string "") succeeds
    const mValidEmptyOut: Mission = {
      ...baseMission,
      tasks: [{ ...baseMission.tasks[0], expectedOutput: "" }],
    };
    const hashEmptyOut = computePlanHash(mValidEmptyOut);
    assert.strictEqual(typeof hashEmptyOut, "string");
    assert.strictEqual(hashEmptyOut.length, 64);
  });

  // -----------------------------------------------------------------
  // PART 2: HMAC Secret Handling & Operator Identity Resolution
  // -----------------------------------------------------------------
  console.log("\n--- PART 2: HMAC Secret Security & Operator Identity ---");

  runTest("loadOrCreateHmacSecret enforces descriptor-level permissions (0400 or 0600)", () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "chief-hmac-test-"));
    const secret = loadOrCreateHmacSecret(tempDir);
    assert.ok(/^[0-9a-fA-F]{64}$/.test(secret), "Secret must be 64-char hex string");

    // Read existing
    const secret2 = loadOrCreateHmacSecret(tempDir);
    assert.strictEqual(secret, secret2);

    // Test rejection of unsafe permissions (e.g. 0640)
    const secretPath = path.join(tempDir, ".chief_hmac_secret");
    fs.chmodSync(secretPath, 0o640);

    assert.throws(
      () => loadOrCreateHmacSecret(tempDir),
      (err: Error) => err instanceof SecurityBoundaryError && err.message.includes("unsafe permissions")
    );

    // Restore to 0600
    fs.chmodSync(secretPath, 0o600);
    assert.strictEqual(loadOrCreateHmacSecret(tempDir), secret);

    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  runTest("loadOrCreateHmacSecret rejects symlinks with SecurityBoundaryError", () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "chief-hmac-sym-"));
    const realSecretPath = path.join(tempDir, "real_secret.txt");
    fs.writeFileSync(realSecretPath, crypto.randomBytes(32).toString("hex"), { mode: 0o600 });

    const symlinkPath = path.join(tempDir, ".chief_hmac_secret");
    fs.symlinkSync(realSecretPath, symlinkPath);

    assert.throws(
      () => loadOrCreateHmacSecret(tempDir),
      (err: Error) => err instanceof SecurityBoundaryError && err.message.includes("symbolic link")
    );

    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  runTest("resolveOperatorIdentity rejects caller-supplied identity headers and body fields", () => {
    const dummyHmac = crypto.randomBytes(32).toString("hex");

    // Header X-Chief-Operator
    assert.throws(
      () =>
        resolveOperatorIdentity(
          { headers: { "x-chief-operator": "fake_admin" }, body: {} } as any,
          "test-token",
          dummyHmac
        ),
      (err: Error) => err instanceof SecurityBoundaryError && err.message.includes("Caller-supplied identity headers")
    );

    // Body approvedBy
    assert.throws(
      () =>
        resolveOperatorIdentity(
          { headers: {}, body: { approvedBy: "forged_actor" } } as any,
          "test-token",
          dummyHmac
        ),
      (err: Error) => err instanceof SecurityBoundaryError && err.message.includes("Caller-supplied approver identity")
    );
  });

  runTest("resolveOperatorIdentity handles Static Operator Mode vs IdP Mode with allowlist", () => {
    const dummyHmac = crypto.randomBytes(32).toString("hex");

    // 1. Static Operator Mode (local non-production default)
    const prevAuthMode = process.env.CHIEF_AUTH_MODE;
    const prevOpSubject = process.env.CHIEF_OPERATOR_SUBJECT;
    delete process.env.CHIEF_AUTH_MODE;
    delete process.env.CHIEF_OPERATOR_SUBJECT;

    const opDefault = resolveOperatorIdentity({ headers: {}, body: {} } as any, "token_123", dummyHmac);
    assert.strictEqual(opDefault.approvedBy, "chief:local_operator");
    assert.ok(opDefault.credentialSessionRef.length === 64);

    // 2. Static Operator Mode with configured subject
    process.env.CHIEF_OPERATOR_SUBJECT = "alice_dev";
    const opConfigured = resolveOperatorIdentity({ headers: {}, body: {} } as any, "token_123", dummyHmac);
    assert.strictEqual(opConfigured.approvedBy, "alice_dev");

    // 3. IdP Mode with verified subject claim
    process.env.CHIEF_AUTH_MODE = "idp";
    process.env.CHIEF_OPERATOR_SUBJECT = "alice_idp,carol_idp";

    // Authorized IdP subject
    const opIdpOk = resolveOperatorIdentity(
      { headers: {}, body: {}, sessionClaims: { sub: "alice_idp" } } as any,
      "token_123",
      dummyHmac
    );
    assert.strictEqual(opIdpOk.approvedBy, "idp:alice_idp");

    // Unauthorized IdP subject (blocked by allowlist)
    assert.throws(
      () =>
        resolveOperatorIdentity(
          { headers: {}, body: {}, sessionClaims: { sub: "bob_unauthorized" } } as any,
          "token_123",
          dummyHmac
        ),
      (err: Error) => err.message.includes("HTTP 403 SubjectNotAuthorized")
    );

    // Malformed IdP subject
    assert.throws(
      () =>
        resolveOperatorIdentity(
          { headers: {}, body: {}, sessionClaims: { sub: "bad\nsub" } } as any,
          "token_123",
          dummyHmac
        ),
      (err: Error) => err.message.includes("HTTP 401 InvalidSubject")
    );

    // Restore env
    if (prevAuthMode) process.env.CHIEF_AUTH_MODE = prevAuthMode;
    else delete process.env.CHIEF_AUTH_MODE;
    if (prevOpSubject) process.env.CHIEF_OPERATOR_SUBJECT = prevOpSubject;
    else delete process.env.CHIEF_OPERATOR_SUBJECT;
  });

  // -----------------------------------------------------------------
  // PART 3: Explicit Mission Approval Endpoint & Service
  // -----------------------------------------------------------------
  console.log("\n--- PART 3: Explicit Mission Approval Route & Service ---");

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "chief-phase44-s2-test-"));
  const workspaceRoot = path.join(tempDir, "workspace");
  fs.mkdirSync(workspaceRoot, { recursive: true });
  const dbPath = path.join(tempDir, "phase44s2.db");
  const testAuthToken = "test-token-phase-44-stage-2-auth-token-32";

  const mockLlm = new MockLlmProvider();

  const {
    server,
    missionManager,
    workspaceRegistry,
    dbCtx,
  } = await buildServer({
    dbPath,
    workspaceRoots: [workspaceRoot],
    authToken: testAuthToken,
    llmProvider: mockLlm,
    dataDir: tempDir,
  });

  const authHeaders = {
    "x-chief-auth": testAuthToken,
    "content-type": "application/json",
  };

  // Grant verification trust to default test workspace
  workspaceRegistry.grantVerificationTrust(workspaceRoot, "human_test_operator");

  // Helper to create a mission in PLANNING state with tasks
  async function createTestPlanningMission(title = "Stage 2 Mission") {
    return missionManager.createMissionWithPlan({
      title,
      objective: "Verify explicit mission approval",
      summary: "Mission plan summary",
      tasks: [
        {
          id: "task_1",
          title: "Run Typecheck",
          description: "tsc --noEmit",
          agentRole: "reviewer",
          dependencies: [],
          expectedOutput: "0 errors",
        },
        {
          id: "task_2",
          title: "Execute Test",
          description: "pnpm test",
          agentRole: "engineer",
          dependencies: ["task_1"],
          expectedOutput: "All tests pass",
        },
      ],
    });
  }

  await runAsyncTest("Approval rejects missing or invalid authentication (HTTP 401)", async () => {
    const mission = await createTestPlanningMission("Auth Test Mission");

    const resNoAuth = await server.inject({
      method: "POST",
      url: `/api/missions/${mission.id}/approve`,
      headers: { "content-type": "application/json" },
      payload: {
        workspaceRoot,
        executionScope: "read_only",
      },
    });
    assert.strictEqual(resNoAuth.statusCode, 401);

    const resBadAuth = await server.inject({
      method: "POST",
      url: `/api/missions/${mission.id}/approve`,
      headers: { "x-chief-auth": "wrong-token", "content-type": "application/json" },
      payload: {
        workspaceRoot,
        executionScope: "read_only",
      },
    });
    assert.strictEqual(resBadAuth.statusCode, 401);
  });

  await runAsyncTest("Approval rejects invalid or missing executionScope (HTTP 400)", async () => {
    const mission = await createTestPlanningMission("Scope Test Mission");

    const resMissingScope = await server.inject({
      method: "POST",
      url: `/api/missions/${mission.id}/approve`,
      headers: authHeaders,
      payload: {
        workspaceRoot,
      },
    });
    assert.strictEqual(resMissingScope.statusCode, 400);

    const resInvalidScope = await server.inject({
      method: "POST",
      url: `/api/missions/${mission.id}/approve`,
      headers: authHeaders,
      payload: {
        workspaceRoot,
        executionScope: "root_unlimited",
      },
    });
    assert.strictEqual(resInvalidScope.statusCode, 400);
  });

  await runAsyncTest("Approval rejects unapproved or untrusted workspace (HTTP 400)", async () => {
    const mission = await createTestPlanningMission("Workspace Trust Test");

    // Non-existent or unapproved workspace
    const resUnapproved = await server.inject({
      method: "POST",
      url: `/api/missions/${mission.id}/approve`,
      headers: authHeaders,
      payload: {
        workspaceRoot: "/tmp/non_existent_unregistered_workspace_dir_12345",
        executionScope: "read_only",
      },
    });
    assert.strictEqual(resUnapproved.statusCode, 400);

    // Create an approved but untrusted workspace
    const untrustedDir = path.join(tempDir, "untrusted_workspace");
    fs.mkdirSync(untrustedDir, { recursive: true });
    workspaceRegistry.registerRoot(untrustedDir);

    const resUntrusted = await server.inject({
      method: "POST",
      url: `/api/missions/${mission.id}/approve`,
      headers: authHeaders,
      payload: {
        workspaceRoot: untrustedDir,
        executionScope: "read_only",
      },
    });
    assert.strictEqual(resUntrusted.statusCode, 400);
    assert.ok(resUntrusted.body.includes("not trusted for verification execution"));
  });

  await runAsyncTest("Approval rejects missions in invalid states or with 0 tasks (HTTP 400 / 404)", async () => {
    // 1. Non-existent mission
    const res404 = await server.inject({
      method: "POST",
      url: `/api/missions/non_existent_mission_id_xyz/approve`,
      headers: authHeaders,
      payload: {
        workspaceRoot,
        executionScope: "read_only",
      },
    });
    assert.strictEqual(res404.statusCode, 404);

    // 2. Mission in DRAFT state
    const draftMission = await missionManager.createMission({
      title: "Draft Mission",
      objective: "Not planned yet",
    });

    const resDraft = await server.inject({
      method: "POST",
      url: `/api/missions/${draftMission.id}/approve`,
      headers: authHeaders,
      payload: {
        workspaceRoot,
        executionScope: "read_only",
      },
    });
    assert.strictEqual(resDraft.statusCode, 400);
    assert.ok(resDraft.body.includes("InvalidStateTransition"));

    // 3. Mission with 0 tasks
    const zeroTaskMission = await missionManager.createMission({
      title: "Zero Tasks",
      objective: "Obj",
    });
    // Manually force to PLANNING for test
    dbCtx.sqlite.prepare("UPDATE missions SET status = 'PLANNING' WHERE id = ?").run(zeroTaskMission.id);

    const resZeroTasks = await server.inject({
      method: "POST",
      url: `/api/missions/${zeroTaskMission.id}/approve`,
      headers: authHeaders,
      payload: {
        workspaceRoot,
        executionScope: "read_only",
      },
    });
    assert.strictEqual(resZeroTasks.statusCode, 400);
    assert.ok(resZeroTasks.body.includes("0 tasks"));
  });

  await runAsyncTest("Approval rejects missions with incomplete or null task expectedOutput in database (HTTP 400)", async () => {
    const missionIncomplete = await createTestPlanningMission("Incomplete DB Mission");
    // Directly mutate one task's expected_output to NULL in SQLite to simulate incomplete/unpopulated DB row
    dbCtx.sqlite
      .prepare("UPDATE tasks SET expected_output = NULL WHERE mission_id = ? AND sequence_order = 0")
      .run(missionIncomplete.id);

    const resIncomplete = await server.inject({
      method: "POST",
      url: `/api/missions/${missionIncomplete.id}/approve`,
      headers: authHeaders,
      payload: {
        workspaceRoot,
        executionScope: "read_only",
      },
    });
    assert.strictEqual(resIncomplete.statusCode, 400);
    const body = JSON.parse(resIncomplete.body);
    assert.ok(
      body.error === "PlanValidationError" || body.message.includes("expectedOutput"),
      "Must reject incomplete plan with PlanValidationError"
    );
  });

  await runAsyncTest("Successful approval persists plan hash, workspace, scope, and audit record atomically", async () => {
    // Ensure workspaceRoot has verification trust granted
    workspaceRegistry.grantVerificationTrust(workspaceRoot, "human_test_operator");

    const mission = await createTestPlanningMission("Approve Success Mission");
    const expectedHash = computePlanHash(mission);

    const res = await server.inject({
      method: "POST",
      url: `/api/missions/${mission.id}/approve`,
      headers: authHeaders,
      payload: {
        workspaceRoot,
        executionScope: "verification_only",
        expectedPlanHash: expectedHash,
      },
    });

    assert.strictEqual(res.statusCode, 200);
    const approvedMission = JSON.parse(res.body);

    // Verify mission fields
    assert.strictEqual(approvedMission.id, mission.id);
    assert.strictEqual(approvedMission.status, "PLANNING", "Mission status must remain PLANNING (approval does NOT execute)");
    assert.strictEqual(approvedMission.planHash, expectedHash);
    assert.strictEqual(approvedMission.executionScope, "verification_only");
    assert.strictEqual(approvedMission.workspaceRoot, fs.realpathSync(workspaceRoot));
    assert.strictEqual(approvedMission.approvedBy, "chief:local_operator");
    assert.ok(approvedMission.approvedAt);
    assert.ok(approvedMission.approvalAuditId);

    // Verify database row directly
    const dbMission = dbCtx.sqlite
      .prepare("SELECT * FROM missions WHERE id = ?")
      .get(mission.id) as any;
    assert.strictEqual(dbMission.plan_hash, expectedHash);
    assert.strictEqual(dbMission.execution_scope, "verification_only");
    assert.strictEqual(dbMission.approval_audit_id, approvedMission.approvalAuditId);

    // Verify audit log row
    const auditRow = dbCtx.sqlite
      .prepare("SELECT * FROM audit_logs WHERE id = ?")
      .get(approvedMission.approvalAuditId) as any;
    assert.ok(auditRow);
    assert.strictEqual(auditRow.mission_id, mission.id);
    assert.strictEqual(auditRow.operation, "mission_plan_approval");
    assert.strictEqual(auditRow.target_path_or_command, expectedHash);
    assert.strictEqual(auditRow.workspace_root, fs.realpathSync(workspaceRoot));
    assert.strictEqual(auditRow.status, "SUCCESS");

    const summary = JSON.parse(auditRow.output_summary);
    assert.strictEqual(summary.planHash, expectedHash);
    assert.strictEqual(summary.executionScope, "verification_only");
    assert.strictEqual(summary.approvedBy, "chief:local_operator");
    assert.ok(summary.credentialSessionRef);
  });

  await runAsyncTest("Repeated approval on already-approved mission is strictly rejected", async () => {
    const mission = await createTestPlanningMission("Repeated Approval Mission");
    workspaceRegistry.grantVerificationTrust(workspaceRoot, "human_test_operator");

    // First approval
    const res1 = await server.inject({
      method: "POST",
      url: `/api/missions/${mission.id}/approve`,
      headers: authHeaders,
      payload: {
        workspaceRoot,
        executionScope: "read_only",
      },
    });
    assert.strictEqual(res1.statusCode, 200);

    // Second approval attempt
    const res2 = await server.inject({
      method: "POST",
      url: `/api/missions/${mission.id}/approve`,
      headers: authHeaders,
      payload: {
        workspaceRoot,
        executionScope: "read_only",
      },
    });
    assert.strictEqual(res2.statusCode, 400);
    assert.ok(res2.body.includes("already been approved"));
  });

  await runAsyncTest("Approval with mismatched expectedPlanHash is rejected (Stale Plan Protection)", async () => {
    const mission = await createTestPlanningMission("Stale Plan Mission");
    workspaceRegistry.grantVerificationTrust(workspaceRoot, "human_test_operator");

    const res = await server.inject({
      method: "POST",
      url: `/api/missions/${mission.id}/approve`,
      headers: authHeaders,
      payload: {
        workspaceRoot,
        executionScope: "read_only",
        expectedPlanHash: "stale_hash_00000000000000000000000000000000000000000000000000000000",
      },
    });
    assert.strictEqual(res.statusCode, 400);
    assert.ok(res.body.includes("Plan hash mismatch"));
  });

  await runAsyncTest("Approval does NOT trigger execution: all tasks remain PENDING and 0 tools invoked", async () => {
    const mission = await createTestPlanningMission("No Execution On Approval Mission");
    workspaceRegistry.grantVerificationTrust(workspaceRoot, "human_test_operator");

    const res = await server.inject({
      method: "POST",
      url: `/api/missions/${mission.id}/approve`,
      headers: authHeaders,
      payload: {
        workspaceRoot,
        executionScope: "full_execution",
      },
    });
    assert.strictEqual(res.statusCode, 200);

    // Verify all tasks remain in PENDING status
    const fetched = await missionManager.getMission(mission.id);
    assert.ok(fetched);
    assert.strictEqual(fetched.status, "PLANNING");
    assert.strictEqual(fetched.tasks.length, 2);
    for (const t of fetched.tasks) {
      assert.strictEqual(t.status, "PENDING", `Task '${t.id}' must remain PENDING`);
      assert.strictEqual(t.currentTool, undefined);
    }

    // Verify no tool execution audit events were generated (only approval audit event exists)
    const auditEvents = dbCtx.sqlite
      .prepare("SELECT operation FROM audit_logs WHERE mission_id = ?")
      .all(mission.id) as Array<{ operation: string }>;

    assert.strictEqual(auditEvents.length, 1);
    assert.strictEqual(auditEvents[0].operation, "mission_plan_approval");
  });

  // Cleanup
  await server.close();
  fs.rmSync(tempDir, { recursive: true, force: true });

  console.log("\n=======================================================");
  console.log(`  PHASE 4.4 STAGE 2 TESTS: ${passedTests}/${totalTests} PASSED`);
  console.log("=======================================================\n");
}

runPhase44Stage2Tests().catch((err) => {
  console.error("Unhandled rejection in Phase 4.4 Stage 2 test suite:", err);
  process.exit(1);
});
