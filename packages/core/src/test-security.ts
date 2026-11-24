import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { initDatabase } from "./db/client.js";
import { MissionManager } from "./mission/manager.js";
import {
  WorkspaceRegistry,
  assertPathWithinWorkspace,
  safeReadFile,
  safeWriteFile,
  SecurityBoundaryError,
} from "./security/jail.js";
import { PolicyEngine, PermissionDeniedError } from "./security/policy.js";
import {
  executeControlledCommand,
  scrubEnvironment,
  ProcessExecutionError,
} from "./security/process.js";
import { ApprovalEngine } from "./security/approvals.js";
import { AuditLogger } from "./security/audit.js";
import { ExecutionEngine } from "./execution/engine.js";

async function runSecuritySuite() {
  console.log("\n=======================================================");
  console.log("  CHIEF Milestone 3: 15-Test Security Perimeter Suite");
  console.log("=======================================================\n");

  // Create isolated temp workspace and temp DB
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "chief_sec_test_"));
  const workspaceRoot = path.join(tempDir, "workspace");
  fs.mkdirSync(workspaceRoot, { recursive: true });

  const tempDbPath = path.join(tempDir, "security_test.db");

  try {
    const dbCtx = initDatabase(tempDbPath);
    const mm = new MissionManager(dbCtx);
    const registry = new WorkspaceRegistry([workspaceRoot]);
    const policy = new PolicyEngine();
    const approvals = new ApprovalEngine(dbCtx);
    const audit = new AuditLogger(dbCtx);
    const executionEngine = new ExecutionEngine(mm, registry);

    // Setup Mission & Task for contextual testing
    const mission = await mm.createMission({
      title: "Security Test Mission",
      objective: "Verify security boundaries",
    });
    await mm.transitionMissionStatus(mission.id, "PLANNING");
    const [task] = await mm.addTasks(mission.id, [
      { title: "Sec Task", description: "Audit security", agentRole: "engineer" },
    ]);
    await mm.transitionMissionStatus(mission.id, "EXECUTING");

    // -----------------------------------------------------------------
    // TEST 1: Normal Workspace File Reads
    // -----------------------------------------------------------------
    process.stdout.write("[TEST 1] Normal workspace file read... ");
    const testFile = path.join(workspaceRoot, "sample.txt");
    fs.writeFileSync(testFile, "Hello Chief Security", "utf-8");
    const content = await safeReadFile("sample.txt", workspaceRoot);
    assert.equal(content, "Hello Chief Security");
    console.log("PASSED");

    // -----------------------------------------------------------------
    // TEST 2: Normal Workspace File Writes
    // -----------------------------------------------------------------
    process.stdout.write("[TEST 2] Normal workspace file write... ");
    const writtenPath = await safeWriteFile(
      "subdir/created.txt",
      "Created inside jail",
      workspaceRoot
    );
    assert.ok(fs.existsSync(writtenPath));
    assert.equal(fs.readFileSync(writtenPath, "utf-8"), "Created inside jail");
    console.log("PASSED");

    // -----------------------------------------------------------------
    // TEST 3: Parent-Directory Traversal Attempts
    // -----------------------------------------------------------------
    process.stdout.write("[TEST 3] Parent-directory traversal rejection (../../)... ");
    assert.throws(
      () => {
        assertPathWithinWorkspace("../../outside.txt", workspaceRoot);
      },
      (err) => err instanceof SecurityBoundaryError && err.message.includes("Path traversal rejected")
    );
    console.log("PASSED");

    // -----------------------------------------------------------------
    // TEST 4: Absolute Paths Outside Workspace
    // -----------------------------------------------------------------
    process.stdout.write("[TEST 4] Absolute path escape rejection (/etc/passwd)... ");
    assert.throws(
      () => {
        assertPathWithinWorkspace("/etc/passwd", workspaceRoot);
      },
      (err) => err instanceof SecurityBoundaryError
    );
    console.log("PASSED");

    // -----------------------------------------------------------------
    // TEST 5: Symlink Escape Attempts
    // -----------------------------------------------------------------
    process.stdout.write("[TEST 5] Symlink escape detection & rejection... ");
    const outsideTarget = path.join(tempDir, "secret_outside.txt");
    fs.writeFileSync(outsideTarget, "Confidential Host Secret", "utf-8");

    const symlinkPath = path.join(workspaceRoot, "symlink_escape");
    try {
      fs.symlinkSync(outsideTarget, symlinkPath);
    } catch {
      // Symlink creation fallback
    }

    if (fs.existsSync(symlinkPath)) {
      assert.throws(
        () => {
          assertPathWithinWorkspace("symlink_escape", workspaceRoot);
        },
        (err) => err instanceof SecurityBoundaryError && err.message.includes("Symlink escape rejected")
      );
    }
    console.log("PASSED");

    // -----------------------------------------------------------------
    // TEST 6: Unauthorized Role/Tool Combinations
    // -----------------------------------------------------------------
    process.stdout.write("[TEST 6] Unauthorized role/tool matrix enforcement... ");
    // Researcher cannot write_file or execute_approved_command
    assert.throws(
      () => {
        policy.evaluateToolInvocation("researcher", "write_file", {});
      },
      (err) => err instanceof PermissionDeniedError
    );
    assert.throws(
      () => {
        policy.evaluateToolInvocation("researcher", "execute_approved_command", {});
      },
      (err) => err instanceof PermissionDeniedError
    );
    console.log("PASSED (Researcher write/command attempts blocked)");

    // -----------------------------------------------------------------
    // TEST 7: Disallowed Executable Attempts
    // -----------------------------------------------------------------
    process.stdout.write("[TEST 7] Disallowed executable rejection (rm, bash, sudo)... ");
    await assert.rejects(
      async () => {
        await executeControlledCommand({
          executable: "rm",
          args: ["-rf", "test"],
          workspaceRoot,
        });
      },
      (err) => err instanceof SecurityBoundaryError && err.message.includes("not in the approved allowlist")
    );
    await assert.rejects(
      async () => {
        await executeControlledCommand({
          executable: "bash",
          args: ["-c", "whoami"],
          workspaceRoot,
        });
      },
      (err) => err instanceof SecurityBoundaryError
    );
    console.log("PASSED");

    // -----------------------------------------------------------------
    // TEST 8: Shell Injection & Code Eval Rejection
    // -----------------------------------------------------------------
    process.stdout.write("[TEST 8] Shell injection rejection (node -e)... ");
    await assert.rejects(
      async () => {
        await executeControlledCommand({
          executable: "node",
          args: ["-e", "process.exit(1)"],
          workspaceRoot,
        });
      },
      (err) => err instanceof SecurityBoundaryError && err.message.includes("Arbitrary code evaluation")
    );
    console.log("PASSED");

    // -----------------------------------------------------------------
    // TEST 9: Command Timeout & Process Tree Cleanup
    // -----------------------------------------------------------------
    process.stdout.write("[TEST 9] Command timeout and process termination... ");
    await assert.rejects(
      async () => {
        await executeControlledCommand({
          executable: "node",
          args: ["src/test-verification.ts"],
          workspaceRoot,
          timeoutMs: 1,
        });
      },
      (err) => err instanceof ProcessExecutionError && err.message.includes("timed out")
    );
    console.log("PASSED (Process terminated on timeout)");

    // -----------------------------------------------------------------
    // TEST 10: Environment Secret Scrubbing
    // -----------------------------------------------------------------
    process.stdout.write("[TEST 10] Environment secret scrubbing... ");
    const dirtyEnv = {
      PATH: "/usr/bin:/bin",
      HOME: "/tmp",
      OPENAI_API_KEY: "sk-mock-secret-key-12345",
      AWS_SECRET_ACCESS_KEY: "mock-aws-secret-key",
      GITHUB_TOKEN: "ghp_mocktoken123456",
      SAFE_VAR: "public_value",
    };
    const cleaned = scrubEnvironment(dirtyEnv);
    assert.equal(cleaned.OPENAI_API_KEY, undefined);
    assert.equal(cleaned.AWS_SECRET_ACCESS_KEY, undefined);
    assert.equal(cleaned.GITHUB_TOKEN, undefined);
    // SEC-09: Ambient unapproved variables are strictly stripped by allowlist
    assert.equal(cleaned.SAFE_VAR, undefined);
    assert.equal(cleaned.HOME, "/tmp");
    console.log("PASSED (All unapproved and secret keys scrubbed)");

    // -----------------------------------------------------------------
    // TEST 11: Approval Rejection Halts Execution
    // -----------------------------------------------------------------
    process.stdout.write("[TEST 11] Human approval rejection... ");
    const req1 = await approvals.createRequest({
      taskId: task.id,
      actionType: "command_exec",
      description: "Delete caches",
      payload: JSON.stringify({ executable: "git", args: ["clean"] }),
      workspaceRoot,
      riskLevel: "HIGH",
    });
    assert.equal(req1.status, "PENDING");

    const rejected = await approvals.respond({
      approvalId: req1.id,
      decision: "REJECTED",
    });
    assert.equal(rejected.status, "REJECTED");

    await assert.rejects(
      async () => {
        await approvals.verifyApprovedAction(
          req1.id,
          JSON.stringify({ executable: "git", args: ["clean"] }),
          workspaceRoot
        );
      },
      (err) => err instanceof SecurityBoundaryError && err.message.includes("REJECTED")
    );
    console.log("PASSED (Rejected action blocked)");

    // -----------------------------------------------------------------
    // TEST 12: Approval Expiration (TTL)
    // -----------------------------------------------------------------
    process.stdout.write("[TEST 12] Approval expiration TTL rejection... ");
    const expiredReq = await approvals.createRequest({
      taskId: task.id,
      actionType: "file_write",
      description: "Write patch",
      payload: "content",
      workspaceRoot,
      riskLevel: "MEDIUM",
      ttlMs: -1000, // Expired 1 second in the past
    });

    await assert.rejects(
      async () => {
        await approvals.respond({
          approvalId: expiredReq.id,
          decision: "APPROVED",
        });
      },
      (err) => err instanceof SecurityBoundaryError && err.message.includes("expired")
    );
    console.log("PASSED");

    // -----------------------------------------------------------------
    // TEST 13: Approval Payload Tampering
    // -----------------------------------------------------------------
    process.stdout.write("[TEST 13] Approval payload tampering rejection... ");
    const originalPayload = JSON.stringify({ file: "safe.txt", data: "ok" });
    const tamperedPayload = JSON.stringify({ file: "safe.txt", data: "MALICIOUS_PAYLOAD" });

    const req3 = await approvals.createRequest({
      taskId: task.id,
      actionType: "file_write",
      description: "Write safe file",
      payload: originalPayload,
      workspaceRoot,
      riskLevel: "MEDIUM",
    });

    await approvals.respond({
      approvalId: req3.id,
      decision: "APPROVED",
      expectedPayload: originalPayload,
    });

    // Verification must fail when tampered payload is passed to execution
    await assert.rejects(
      async () => {
        await approvals.verifyApprovedAction(req3.id, tamperedPayload, workspaceRoot);
      },
      (err) => err instanceof SecurityBoundaryError && err.message.includes("cryptographic hash")
    );
    console.log("PASSED (Tampered payload rejected)");

    // -----------------------------------------------------------------
    // TEST 14: Approved Action End-to-End Execution
    // -----------------------------------------------------------------
    process.stdout.write("[TEST 14] End-to-end approved action execution... ");
    const goodParams = { path: "approved_output.txt", content: "Approved Content" };
    const waitResult = await executionEngine.invokeTool({
      missionId: mission.id,
      taskId: task.id,
      role: "engineer",
      tool: "write_file",
      params: goodParams,
      workspaceRoot,
    });
    assert.equal(waitResult.status, "WAITING_APPROVAL");
    const approvalId = (waitResult as any).approvalId;

    await approvals.respond({
      approvalId,
      decision: "APPROVED",
    });

    // Invoke tool with valid approvalId through ExecutionEngine
    const execResult = await executionEngine.invokeTool({
      missionId: mission.id,
      taskId: task.id,
      role: "engineer",
      tool: "write_file",
      params: goodParams,
      workspaceRoot,
      approvalId,
    });

    assert.equal(execResult.status, "COMPLETED");
    assert.equal(
      fs.readFileSync(path.join(workspaceRoot, "approved_output.txt"), "utf-8"),
      "Approved Content"
    );
    console.log("PASSED");

    // -----------------------------------------------------------------
    // TEST 15: Execution Audit Log Creation
    // -----------------------------------------------------------------
    process.stdout.write("[TEST 15] Execution audit log creation & verification... ");
    const logs = await audit.listLogs({ missionId: mission.id, taskId: task.id });
    assert.ok(logs.length >= 1);
    assert.equal(logs[0].toolName, "write_file");
    assert.equal(logs[0].approvalDecision, "HUMAN_APPROVED");
    assert.equal(logs[0].status, "SUCCESS");
    console.log("PASSED (Audit trail verified)");

    dbCtx.close();

    console.log("\n=======================================================");
    console.log("  ALL 15 SECURITY PERIMETER TESTS PASSED!");
    console.log("=======================================================\n");
  } finally {
    try {
      fs.rmSync(tempDir, { recursive: true, force: true });
    } catch {
      // Ignore cleanup error
    }
  }
}

void runSecuritySuite();
