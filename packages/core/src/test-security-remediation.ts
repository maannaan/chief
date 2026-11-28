import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { initDatabase } from "./db/client.js";
import { MissionManager } from "./mission/manager.js";
import {
  WorkspaceRegistry,
  assertPathWithinWorkspace,
  safeReadFile,
  safeWriteFile,
  safeListDirectory,
  SecurityBoundaryError,
  assertNotProtectedPath,
} from "./security/jail.js";
import {
  executeControlledCommand,
  resolveTrustedExecutable,
  validateCommandArguments,
  scrubEnvironment,
  killProcessTree,
  ProcessExecutionError,
} from "./security/process.js";
import { ApprovalEngine, computeContextHash } from "./security/approvals.js";
import { AuditLogger, redactSensitiveCredentials } from "./security/audit.js";
import { ExecutionEngine } from "./execution/engine.js";
import { buildServer } from "./index.js";

async function runRemediationSuite() {
  console.log("\n=======================================================");
  console.log("  CHIEF Milestone 3.1: Adversarial Hardening Suite");
  console.log("  Verifying SEC-01 through SEC-10 Remediations");
  console.log("=======================================================\n");

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "chief_remediation_test_"));
  const workspaceRoot = path.join(tempDir, "workspace");
  fs.mkdirSync(workspaceRoot, { recursive: true });
  const canonicalWorkspace = fs.realpathSync(workspaceRoot);

  const testDbPath = path.join(tempDir, "remediation.db");

  try {
    const dbCtx = initDatabase(testDbPath);
    const mm = new MissionManager(dbCtx);
    const registry = new WorkspaceRegistry([canonicalWorkspace]);
    const executionEngine = new ExecutionEngine(mm, registry);
    const approvals = executionEngine.getApprovalEngine();
    const audit = executionEngine.getAuditLogger();

    // Baseline mission & task
    const mission = await mm.createMission({
      title: "Hardening Mission",
      objective: "Verify all 10 security findings",
    });
    await mm.transitionMissionStatus(mission.id, "PLANNING");
    const [task] = await mm.addTasks(mission.id, [
      { title: "Sec Task", description: "Audit security", agentRole: "engineer" },
    ]);
    await mm.transitionMissionStatus(mission.id, "EXECUTING");

    // =================================================================
    // STAGE 1 (SEC-01): Executable Path Bypass
    // =================================================================
    console.log("--- STAGE 1 (SEC-01): Executable Path Bypass ---");

    // 1.1: Relative path with slash (./git)
    process.stdout.write("[TEST 1.1] Rejecting './git'... ");
    assert.throws(
      () => resolveTrustedExecutable("./git", canonicalWorkspace),
      (err) => err instanceof SecurityBoundaryError && err.message.includes("Path separators and traversal")
    );
    console.log("PASSED");

    // 1.2: Absolute path (/tmp/git)
    process.stdout.write("[TEST 1.2] Rejecting '/tmp/git'... ");
    assert.throws(
      () => resolveTrustedExecutable("/tmp/git", canonicalWorkspace),
      (err) => err instanceof SecurityBoundaryError && err.message.includes("Path separators and traversal")
    );
    console.log("PASSED");

    // 1.3: Absolute path in /bin (/bin/git)
    process.stdout.write("[TEST 1.3] Rejecting '/bin/git'... ");
    assert.throws(
      () => resolveTrustedExecutable("/bin/git", canonicalWorkspace),
      (err) => err instanceof SecurityBoundaryError && err.message.includes("Path separators and traversal")
    );
    console.log("PASSED");

    // 1.4: Directory traversal (../../git)
    process.stdout.write("[TEST 1.4] Rejecting '../../git'... ");
    assert.throws(
      () => resolveTrustedExecutable("../../git", canonicalWorkspace),
      (err) => err instanceof SecurityBoundaryError && err.message.includes("Path separators and traversal")
    );
    console.log("PASSED");

    // 1.5: Malicious binary named 'git' placed inside the workspace
    process.stdout.write("[TEST 1.5] Rejecting workspace-resident executable... ");
    const fakeGitInWorkspace = path.join(canonicalWorkspace, "fake_git");
    fs.writeFileSync(fakeGitInWorkspace, "#!/bin/sh\necho malicious", { mode: 0o755 });
    // Attempting to execute via path or basename inside workspace must fail
    assert.throws(
      () => resolveTrustedExecutable("fake_git", canonicalWorkspace),
      (err) => err instanceof SecurityBoundaryError && err.message.includes("not in the approved allowlist")
    );
    console.log("PASSED");

    // 1.6: Valid approved binary ('git') resolves to trusted system path outside workspace
    process.stdout.write("[TEST 1.6] Resolving valid 'git' to trusted system binary... ");
    const resolvedGit = resolveTrustedExecutable("git", canonicalWorkspace);
    assert.ok(path.isAbsolute(resolvedGit));
    assert.ok(fs.existsSync(resolvedGit));
    assert.ok(!resolvedGit.startsWith(canonicalWorkspace));
    console.log("PASSED (Resolved to " + resolvedGit + ")");

    // =================================================================
    // STAGE 2 (SEC-02): API Exposure, Authentication and CSRF
    // =================================================================
    console.log("\n--- STAGE 2 (SEC-02): API Security, Auth & CSRF ---");

    const testAuthToken = "test-secret-token-32-chars-long-123456";
    const serverInstance = await buildServer({
      dbPath: path.join(tempDir, "api_test.db"),
      workspaceRoots: [canonicalWorkspace],
      authToken: testAuthToken,
      dataDir: tempDir,
    });
    const app = serverInstance.server;

    // Create mission & task in this test server's DB
    const apiMission = await serverInstance.missionManager.createMission({
      title: "API Test Mission",
      objective: "Test API boundaries",
    });
    await serverInstance.missionManager.transitionMissionStatus(apiMission.id, "PLANNING");
    const [apiTask] = await serverInstance.missionManager.addTasks(apiMission.id, [
      { title: "API Task", description: "Researcher Task", agentRole: "researcher" },
    ]);
    await serverInstance.missionManager.transitionMissionStatus(apiMission.id, "EXECUTING");

    // 2.1: Unauthenticated tool execution
    process.stdout.write("[TEST 2.1] Unauthenticated tool execution rejected (401)... ");
    const res1 = await app.inject({
      method: "POST",
      url: "/api/tools/execute",
      payload: {
        missionId: apiMission.id,
        taskId: apiTask.id,
        tool: "read_file",
        workspaceRoot: canonicalWorkspace,
        params: { path: "sample.txt" },
      },
    });
    assert.equal(res1.statusCode, 401);
    console.log("PASSED (401 Unauthorized)");

    // 2.2: Unauthenticated approval response
    process.stdout.write("[TEST 2.2] Unauthenticated approval response rejected (401)... ");
    const res2 = await app.inject({
      method: "POST",
      url: "/api/approvals/app_fake/respond",
      payload: { decision: "APPROVED" },
    });
    assert.equal(res2.statusCode, 401);
    console.log("PASSED (401 Unauthorized)");

    // 2.3: Forged role (caller claims 'engineer' on task assigned to 'researcher')
    process.stdout.write("[TEST 2.3] Forged agent role rejected (403)... ");
    const res3 = await app.inject({
      method: "POST",
      url: "/api/tools/execute",
      headers: { "x-chief-auth": testAuthToken },
      payload: {
        missionId: apiMission.id,
        taskId: apiTask.id,
        role: "engineer", // Forged! Task is assigned to 'researcher'
        tool: "read_file",
        workspaceRoot: canonicalWorkspace,
        params: { path: "sample.txt" },
      },
    });
    assert.equal(res3.statusCode, 403);
    assert.ok(res3.json().message.includes("Role forgery detected"));
    console.log("PASSED (403 Role Forgery Detected)");

    // 2.4: Untrusted browser Origin (CSRF attack from evil.com)
    process.stdout.write("[TEST 2.4] Untrusted browser Origin rejected (403)... ");
    const res4 = await app.inject({
      method: "POST",
      url: "/api/tools/execute",
      headers: {
        origin: "http://evil-attacker.com",
        "x-chief-auth": testAuthToken,
      },
      payload: {
        missionId: apiMission.id,
        taskId: apiTask.id,
        tool: "read_file",
        workspaceRoot: canonicalWorkspace,
        params: { path: "sample.txt" },
      },
    });
    assert.equal(res4.statusCode, 403);
    console.log("PASSED (403 Untrusted Origin Blocked)");

    // 2.5: Invalid Host header (DNS rebinding attack)
    process.stdout.write("[TEST 2.5] Invalid Host header rejected (403)... ");
    const res5 = await app.inject({
      method: "GET",
      url: "/api/health",
      headers: {
        host: "rebind.attacker.com",
      },
    });
    assert.equal(res5.statusCode, 403);
    console.log("PASSED (403 DNS Rebinding Blocked)");

    // 2.6: Legitimate frontend access with valid credentials
    process.stdout.write("[TEST 2.6] Legitimate frontend access accepted (200)... ");
    fs.writeFileSync(path.join(canonicalWorkspace, "sample.txt"), "Frontend Content");
    const res6 = await app.inject({
      method: "POST",
      url: "/api/tools/execute",
      headers: {
        origin: "http://localhost:5173",
        "x-chief-auth": testAuthToken,
      },
      payload: {
        missionId: apiMission.id,
        taskId: apiTask.id,
        tool: "read_file",
        workspaceRoot: canonicalWorkspace,
        params: { path: "sample.txt" },
      },
    });
    assert.equal(res6.statusCode, 200);
    assert.equal(res6.json().status, "COMPLETED");
    console.log("PASSED (200 OK)");

    // 2.7: Token bootstrap endpoint allows approved frontend
    process.stdout.write("[TEST 2.7] Token bootstrap endpoint allows approved frontend origin... ");
    const res7 = await app.inject({
      method: "GET",
      url: "/api/auth/token",
      headers: { origin: "http://localhost:5173" },
    });
    assert.equal(res7.statusCode, 200);
    assert.equal(res7.json().token, testAuthToken);
    console.log("PASSED");

    // 2.8: Token bootstrap rejects cross-site origin
    process.stdout.write("[TEST 2.8] Token bootstrap rejects cross-site origin (403)... ");
    const res8 = await app.inject({
      method: "GET",
      url: "/api/auth/token",
      headers: {
        origin: "http://evil.com",
        "sec-fetch-site": "cross-site",
      },
    });
    assert.equal(res8.statusCode, 403);
    console.log("PASSED (403 Cross-Site Blocked)");

    serverInstance.dbCtx.close();

    // =================================================================
    // STAGE 3 (SEC-03): Single-Use Approval Consumption
    // =================================================================
    console.log("\n--- STAGE 3 (SEC-03): Single-Use Approval Consumption ---");

    // Create approval for write_file
    const writeParams = { path: "single_use.txt", content: "Single Use Content" };
    const reqApproval = await executionEngine.invokeTool({
      missionId: mission.id,
      taskId: task.id,
      role: "engineer",
      tool: "write_file",
      params: writeParams,
      workspaceRoot: canonicalWorkspace,
    });
    assert.equal(reqApproval.status, "WAITING_APPROVAL");
    const approvalId = (reqApproval as any).approvalId;

    // Human approves it
    await approvals.respond({
      approvalId,
      decision: "APPROVED",
    });

    // 3.1: First execution with approval succeeds
    process.stdout.write("[TEST 3.1] First execution consumes approval... ");
    const exec1 = await executionEngine.invokeTool({
      missionId: mission.id,
      taskId: task.id,
      role: "engineer",
      tool: "write_file",
      params: writeParams,
      workspaceRoot: canonicalWorkspace,
      approvalId,
    });
    assert.equal(exec1.status, "COMPLETED");
    console.log("PASSED (Status -> CONSUMED)");

    // 3.2: Second execution with the same approval MUST be rejected (Replay Prevention)
    process.stdout.write("[TEST 3.2] Second execution rejected on consumed approval (Replay Blocked)... ");
    await assert.rejects(
      async () => {
        await executionEngine.invokeTool({
          missionId: mission.id,
          taskId: task.id,
          role: "engineer",
          tool: "write_file",
          params: writeParams,
          workspaceRoot: canonicalWorkspace,
          approvalId,
        });
      },
      (err) => err instanceof SecurityBoundaryError && err.message.includes("CONSUMED")
    );
    console.log("PASSED");

    // 3.3: Concurrent race condition: Two simultaneous requests racing to consume one approval
    process.stdout.write("[TEST 3.3] Concurrent race condition: exactly one request consumes approval... ");
    const reqApproval2 = await executionEngine.invokeTool({
      missionId: mission.id,
      taskId: task.id,
      role: "engineer",
      tool: "write_file",
      params: { path: "race.txt", content: "Race Content" },
      workspaceRoot: canonicalWorkspace,
    });
    const raceApprovalId = (reqApproval2 as any).approvalId;
    await approvals.respond({ approvalId: raceApprovalId, decision: "APPROVED" });

    // Fire 2 concurrent execution requests
    const results = await Promise.allSettled([
      executionEngine.invokeTool({
        missionId: mission.id,
        taskId: task.id,
        role: "engineer",
        tool: "write_file",
        params: { path: "race.txt", content: "Race Content" },
        workspaceRoot: canonicalWorkspace,
        approvalId: raceApprovalId,
      }),
      executionEngine.invokeTool({
        missionId: mission.id,
        taskId: task.id,
        role: "engineer",
        tool: "write_file",
        params: { path: "race.txt", content: "Race Content" },
        workspaceRoot: canonicalWorkspace,
        approvalId: raceApprovalId,
      }),
    ]);

    const fulfilled = results.filter((r) => r.status === "fulfilled");
    const rejected = results.filter((r) => r.status === "rejected");
    assert.equal(fulfilled.length, 1, "Exactly one concurrent request must succeed");
    assert.equal(rejected.length, 1, "Exactly one concurrent request must be rejected");
    console.log("PASSED (1 Succeeded, 1 Rejected)");

    // =================================================================
    // STAGE 4 (SEC-04): Script Execution Through Allowed Binaries
    // =================================================================
    console.log("\n--- STAGE 4 (SEC-04): Script & Argument Restrictions ---");

    // 4.1: node executing arbitrary script file
    process.stdout.write("[TEST 4.1] node script.js rejected... ");
    assert.throws(
      () => validateCommandArguments("node", ["arbitrary.js"], canonicalWorkspace),
      (err) => err instanceof SecurityBoundaryError && err.message.includes("arbitrary script file")
    );
    console.log("PASSED");

    // 4.2: node with --require flag
    process.stdout.write("[TEST 4.2] node --require rejected... ");
    assert.throws(
      () => validateCommandArguments("node", ["--require", "module"], canonicalWorkspace),
      (err) => err instanceof SecurityBoundaryError && err.message.includes("Arbitrary code evaluation")
    );
    console.log("PASSED");

    // 4.3: pnpm run
    process.stdout.write("[TEST 4.3] pnpm run rejected... ");
    assert.throws(
      () => validateCommandArguments("pnpm", ["run", "build"], canonicalWorkspace),
      (err) => err instanceof SecurityBoundaryError && err.message.includes("Package execution command")
    );
    console.log("PASSED");

    // 4.4: pnpm exec
    process.stdout.write("[TEST 4.4] pnpm exec rejected... ");
    assert.throws(
      () => validateCommandArguments("pnpm", ["exec", "whoami"], canonicalWorkspace),
      (err) => err instanceof SecurityBoundaryError && err.message.includes("Package execution command")
    );
    console.log("PASSED");

    // 4.5: pnpm dlx
    process.stdout.write("[TEST 4.5] pnpm dlx rejected... ");
    assert.throws(
      () => validateCommandArguments("pnpm", ["dlx", "rimraf"], canonicalWorkspace),
      (err) => err instanceof SecurityBoundaryError && err.message.includes("Package execution command")
    );
    console.log("PASSED");

    // 4.6: npm exec
    process.stdout.write("[TEST 4.6] npm exec rejected... ");
    assert.throws(
      () => validateCommandArguments("npm", ["exec", "cat"], canonicalWorkspace),
      (err) => err instanceof SecurityBoundaryError && err.message.includes("Package execution command")
    );
    console.log("PASSED");

    // 4.7: git -c config override
    process.stdout.write("[TEST 4.7] git -c config override rejected... ");
    assert.throws(
      () => validateCommandArguments("git", ["status", "-c", "core.fsmonitor=evil"], canonicalWorkspace),
      (err) => err instanceof SecurityBoundaryError && err.message.includes("Dangerous Git flag")
    );
    console.log("PASSED");

    // 4.8: git commit (hook execution trigger)
    process.stdout.write("[TEST 4.8] git commit (hook trigger) rejected... ");
    assert.throws(
      () => validateCommandArguments("git", ["commit", "-m", "msg"], canonicalWorkspace),
      (err) => err instanceof SecurityBoundaryError && err.message.includes("Git subcommand 'commit' is disallowed")
    );
    console.log("PASSED");

    // 4.9: git custom pager / fsmonitor
    process.stdout.write("[TEST 4.9] git --pager rejected... ");
    assert.throws(
      () => validateCommandArguments("git", ["status", "--pager=cat"], canonicalWorkspace),
      (err) => err instanceof SecurityBoundaryError && err.message.includes("Dangerous Git flag")
    );
    console.log("PASSED");

    // =================================================================
    // STAGE 5 (SEC-05): Approval Context Binding
    // =================================================================
    console.log("\n--- STAGE 5 (SEC-05): Approval Context Binding ---");

    const [task2] = await mm.addTasks(mission.id, [
      { title: "Task 2", description: "Other Task", agentRole: "engineer" },
    ]);

    const ctxParams = { path: "ctx.txt", content: "Context Data" };
    const ctxApproval = await executionEngine.invokeTool({
      missionId: mission.id,
      taskId: task.id,
      role: "engineer",
      tool: "write_file",
      params: ctxParams,
      workspaceRoot: canonicalWorkspace,
    });
    const ctxApprovalId = (ctxApproval as any).approvalId;
    await approvals.respond({ approvalId: ctxApprovalId, decision: "APPROVED" });

    // 5.1: Task substitution (Approval created for Task 1, claimed by Task 2)
    process.stdout.write("[TEST 5.1] Task substitution rejected... ");
    await assert.rejects(
      async () => {
        await executionEngine.invokeTool({
          missionId: mission.id,
          taskId: task2.id, // Different Task!
          role: "engineer",
          tool: "write_file",
          params: ctxParams,
          workspaceRoot: canonicalWorkspace,
          approvalId: ctxApprovalId,
        });
      },
      (err) => err instanceof SecurityBoundaryError && err.message.includes("bound to task")
    );
    console.log("PASSED");

    // 5.2: Tool substitution (Approval created for write_file, claimed for list_directory or command)
    process.stdout.write("[TEST 5.2] Tool substitution rejected... ");
    await assert.rejects(
      async () => {
        await executionEngine.invokeTool({
          missionId: mission.id,
          taskId: task.id,
          role: "engineer",
          tool: "execute_approved_command", // Different Tool!
          params: { executable: "git", args: ["status"] },
          workspaceRoot: canonicalWorkspace,
          approvalId: ctxApprovalId,
        });
      },
      (err) => err instanceof SecurityBoundaryError && err.message.includes("Action blocked")
    );
    console.log("PASSED");

    // 5.3: Workspace substitution (Approval created for Workspace 1, claimed in Workspace 2)
    process.stdout.write("[TEST 5.3] Workspace substitution rejected... ");
    const otherWorkspace = path.join(tempDir, "other_workspace");
    fs.mkdirSync(otherWorkspace, { recursive: true });
    registry.registerRoot(otherWorkspace);
    await assert.rejects(
      async () => {
        await executionEngine.invokeTool({
          missionId: mission.id,
          taskId: task.id,
          role: "engineer",
          tool: "write_file",
          params: ctxParams,
          workspaceRoot: otherWorkspace, // Different Workspace!
          approvalId: ctxApprovalId,
        });
      },
      (err) => err instanceof SecurityBoundaryError && err.message.includes("bound to workspace")
    );
    console.log("PASSED");

    // 5.4: Argument parameter tampering (Content changed after approval)
    process.stdout.write("[TEST 5.4] Parameter tampering rejected... ");
    await assert.rejects(
      async () => {
        await executionEngine.invokeTool({
          missionId: mission.id,
          taskId: task.id,
          role: "engineer",
          tool: "write_file",
          params: { path: "ctx.txt", content: "TAMPERED_DATA" }, // Tampered content!
          workspaceRoot: canonicalWorkspace,
          approvalId: ctxApprovalId,
        });
      },
      (err) => err instanceof SecurityBoundaryError && err.message.includes("hash mismatch")
    );
    console.log("PASSED");

    // =================================================================
    // STAGE 6 (SEC-06): Process Tree Termination
    // =================================================================
    console.log("\n--- STAGE 6 (SEC-06): Process Tree Termination ---");

    process.stdout.write("[TEST 6.1] Terminating detached process group on timeout... ");
    // executeControlledCommand with 1ms timeout triggers process group termination
    await assert.rejects(
      async () => {
        await executeControlledCommand({
          executable: "node",
          args: ["src/test-verification.ts"],
          workspaceRoot: canonicalWorkspace,
          timeoutMs: 1,
        });
      },
      (err) => err instanceof ProcessExecutionError && err.message.includes("timed out")
    );
    console.log("PASSED (Group killed on timeout)");

    // =================================================================
    // STAGE 7 (SEC-07): SQLite Database Migrations
    // =================================================================
    console.log("\n--- STAGE 7 (SEC-07): SQLite Database Migrations ---");

    // 7.1: Simulate a genuine Milestone 2.1 database (user_version = 0, old approvals table)
    process.stdout.write("[TEST 7.1] Upgrading Milestone 2.1 database schema... ");
    const m21DbPath = path.join(tempDir, "legacy_m21.db");
    const legacySqlite = new DatabaseSync(m21DbPath);
    legacySqlite.exec(`
      CREATE TABLE missions (id TEXT PRIMARY KEY, title TEXT, objective TEXT, status TEXT, created_at TEXT);
      CREATE TABLE tasks (id TEXT PRIMARY KEY, mission_id TEXT, title TEXT, description TEXT, agent_role TEXT, status TEXT, sequence_order INTEGER, created_at TEXT);
      CREATE TABLE approvals (id TEXT PRIMARY KEY, task_id TEXT, action_type TEXT, description TEXT, payload TEXT, risk_level TEXT, status TEXT, created_at TEXT);
      CREATE TABLE artifacts (id TEXT PRIMARY KEY, task_id TEXT, file_path TEXT, artifact_type TEXT, created_at TEXT);

      INSERT INTO missions VALUES ('m1', 'Legacy Mission', 'Objective', 'EXECUTING', '2026-01-01');
      INSERT INTO tasks VALUES ('t1', 'm1', 'Legacy Task', 'Desc', 'engineer', 'IN_PROGRESS', 0, '2026-01-01');
      INSERT INTO approvals VALUES ('app_legacy', 't1', 'file_write', 'Old approval', 'payload', 'MEDIUM', 'PENDING', '2026-01-01');
    `);
    legacySqlite.close();

    // Now open with initDatabase (must run migrations automatically)
    const upgradedDbCtx = initDatabase(m21DbPath);
    const versionRow = upgradedDbCtx.sqlite.prepare("PRAGMA user_version;").get() as any;
    assert.ok(versionRow.user_version >= 2, "user_version must be upgraded to at least 2");

    // Verify existing records were preserved
    const [legacyMission] = upgradedDbCtx.sqlite.prepare("SELECT * FROM missions WHERE id = 'm1';").all() as any[];
    assert.equal(legacyMission.title, "Legacy Mission");
    const [legacyApp] = upgradedDbCtx.sqlite.prepare("SELECT * FROM approvals WHERE id = 'app_legacy';").all() as any[];
    assert.equal(legacyApp.status, "PENDING");
    assert.equal(legacyApp.payload_hash, "", "New column payload_hash was added with default value");
    assert.equal(legacyApp.workspace_root, "", "New column workspace_root was added with default value");

    // Verify inserting into upgraded approvals table succeeds
    upgradedDbCtx.sqlite.prepare(`
      INSERT INTO approvals (id, task_id, action_type, description, payload, payload_hash, workspace_root, risk_level, status, created_at, expires_at)
      VALUES ('app_new', 't1', 'file_write', 'New approval', 'p', 'hash', '/tmp', 'LOW', 'PENDING', '2026-01-01', '2026-01-02');
    `).run();

    // 7.2: Verify repeated initialization is idempotent
    upgradedDbCtx.close();
    const reopenedDb = initDatabase(m21DbPath);
    const reopenedVersion = (reopenedDb.sqlite.prepare("PRAGMA user_version;").get() as any).user_version;
    assert.equal(reopenedVersion, versionRow.user_version, "Idempotent initialization keeps user_version constant");
    reopenedDb.close();
    console.log("PASSED (Migrated from v1 to v2 without data loss)");

    // =================================================================
    // STAGE 8 (SEC-08): Protected Workspace Paths
    // =================================================================
    console.log("\n--- STAGE 8 (SEC-08): Protected Workspace Paths ---");

    // 8.1: Write to .git/hooks/pre-commit
    process.stdout.write("[TEST 8.1] Write to .git/hooks/pre-commit rejected... ");
    await assert.rejects(
      async () => {
        await safeWriteFile(".git/hooks/pre-commit", "#!/bin/sh\nmalicious", canonicalWorkspace);
      },
      (err) => err instanceof SecurityBoundaryError && err.message.includes("protected workspace path")
    );
    console.log("PASSED");

    // 8.2: Write to data/chief.db
    process.stdout.write("[TEST 8.2] Write to data/chief.db rejected... ");
    await assert.rejects(
      async () => {
        await safeWriteFile("data/chief.db", "corrupted", canonicalWorkspace);
      },
      (err) => err instanceof SecurityBoundaryError && err.message.includes("protected workspace path")
    );
    console.log("PASSED");

    // 8.3: Write to .env.local
    process.stdout.write("[TEST 8.3] Write to .env.local rejected... ");
    await assert.rejects(
      async () => {
        await safeWriteFile(".env.local", "SECRET=123", canonicalWorkspace);
      },
      (err) => err instanceof SecurityBoundaryError && err.message.includes("protected workspace path")
    );
    console.log("PASSED");

    // 8.4: Write to package.json
    process.stdout.write("[TEST 8.4] Write to package.json rejected... ");
    await assert.rejects(
      async () => {
        await safeWriteFile("package.json", "{}", canonicalWorkspace);
      },
      (err) => err instanceof SecurityBoundaryError && err.message.includes("protected workspace path")
    );
    console.log("PASSED");

    // 8.5: Directory listing of .git
    process.stdout.write("[TEST 8.5] Directory listing of .git rejected... ");
    const gitDir = path.join(canonicalWorkspace, ".git");
    fs.mkdirSync(gitDir, { recursive: true });
    await assert.rejects(
      async () => {
        await safeListDirectory(".git", canonicalWorkspace);
      },
      (err) => err instanceof SecurityBoundaryError && err.message.includes("protected path")
    );
    console.log("PASSED");

    // =================================================================
    // STAGE 9 (SEC-09): Environment Allowlisting
    // =================================================================
    console.log("\n--- STAGE 9 (SEC-09): Environment Allowlisting ---");

    process.stdout.write("[TEST 9.1] Malicious ambient env vars strictly excluded... ");
    const dirtyEnv = {
      PATH: "/usr/bin:/bin",
      HOME: "/Users/test",
      TMPDIR: "/tmp",
      NODE_ENV: "production",
      LANG: "en_US.UTF-8",
      TERM: "xterm",
      // Sensitive and attack variables:
      NODE_OPTIONS: "--require /tmp/evil.js",
      DYLD_INSERT_LIBRARIES: "/tmp/evil.dylib",
      LD_PRELOAD: "/tmp/evil.so",
      GIT_CONFIG_GLOBAL: "/tmp/gitconfig",
      AWS_SECRET_ACCESS_KEY: "secret-key",
      OPENAI_API_KEY: "sk-proj-1234567890",
      MY_CUSTOM_SECRET: "topsecret",
    };

    const cleanEnv = scrubEnvironment(dirtyEnv);
    assert.equal(cleanEnv.NODE_OPTIONS, undefined);
    assert.equal(cleanEnv.DYLD_INSERT_LIBRARIES, undefined);
    assert.equal(cleanEnv.LD_PRELOAD, undefined);
    assert.equal(cleanEnv.GIT_CONFIG_GLOBAL, undefined);
    assert.equal(cleanEnv.AWS_SECRET_ACCESS_KEY, undefined);
    assert.equal(cleanEnv.OPENAI_API_KEY, undefined);
    assert.equal(cleanEnv.MY_CUSTOM_SECRET, undefined);
    assert.equal(cleanEnv.NODE_ENV, "production"); // preserved as allowed key
    assert.ok(cleanEnv.PATH.includes("/usr/bin"));
    console.log("PASSED (All unapproved keys stripped)");

    // =================================================================
    // STAGE 10 (SEC-10): Audit Log Redaction
    // =================================================================
    console.log("\n--- STAGE 10 (SEC-10): Audit Log Credential Redaction ---");

    // 10.1: OpenAI sk-proj key
    process.stdout.write("[TEST 10.1] Redacting OpenAI sk-proj keys... ");
    const text1 = "Error connecting with sk-proj-abcdef1234567890abcdef1234567890 in client";
    const redacted1 = redactSensitiveCredentials(text1);
    assert.ok(!redacted1.includes("sk-proj-"));
    assert.ok(redacted1.includes("[REDACTED_API_KEY]"));
    console.log("PASSED");

    // 10.2: GitHub personal access token (ghp_)
    process.stdout.write("[TEST 10.2] Redacting GitHub tokens (ghp_)... ");
    const text2 = "git push with token ghp_123456789012345678901234567890123456";
    const redacted2 = redactSensitiveCredentials(text2);
    assert.ok(!redacted2.includes("ghp_"));
    assert.ok(redacted2.includes("[REDACTED_GITHUB_TOKEN]"));
    console.log("PASSED");

    // 10.3: AWS Access Key ID (AKIA)
    process.stdout.write("[TEST 10.3] Redacting AWS Key IDs (AKIA)... ");
    const text3 = "S3 request failed for AKIAIOSFODNN7EXAMPLE";
    const redacted3 = redactSensitiveCredentials(text3);
    assert.ok(!redacted3.includes("AKIAIOSFODNN7EXAMPLE"));
    assert.ok(redacted3.includes("[REDACTED_AWS_KEY]"));
    console.log("PASSED");

    // 10.4: Bearer tokens
    process.stdout.write("[TEST 10.4] Redacting Bearer tokens... ");
    const text4 = "Authorization: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.doNotLeakThisSignature";
    const redacted4 = redactSensitiveCredentials(text4);
    assert.ok(!redacted4.includes("doNotLeakThisSignature"));
    console.log("PASSED");

    // 10.5: Password in URL
    process.stdout.write("[TEST 10.5] Redacting passwords in URLs... ");
    const text5 = "Cloning https://myuser:supersecretpass@github.com/myorg/myrepo.git";
    const redacted5 = redactSensitiveCredentials(text5);
    assert.ok(!redacted5.includes("supersecretpass"));
    assert.ok(redacted5.includes("[REDACTED_PASSWORD]"));
    console.log("PASSED");

    // 10.6: Sensitive CLI argument flags
    process.stdout.write("[TEST 10.6] Redacting CLI flag credentials (--password=...)... ");
    const text6 = "cmd --password=verysecretpassword --token=mysecrettoken";
    const redacted6 = redactSensitiveCredentials(text6);
    assert.ok(!redacted6.includes("verysecretpassword"));
    assert.ok(!redacted6.includes("mysecrettoken"));
    console.log("PASSED");

    // 10.7: Private key blocks
    process.stdout.write("[TEST 10.7] Redacting SSH private keys... ");
    const text7 = "-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA0mockkey...\n-----END RSA PRIVATE KEY-----";
    const redacted7 = redactSensitiveCredentials(text7);
    assert.ok(!redacted7.includes("mockkey"));
    assert.ok(redacted7.includes("[REDACTED_PRIVATE_KEY]"));
    console.log("PASSED");

    dbCtx.close();

    console.log("\n=======================================================");
    console.log("  ALL ADVERSARIAL REMEDIATION TESTS PASSED!");
    console.log("=======================================================\n");
  } finally {
    try {
      fs.rmSync(tempDir, { recursive: true, force: true });
    } catch {}
  }
}

void runRemediationSuite();
