import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type {
  ApprovalRequest,
  AuditLogEntry,
  HealthStatusResponse,
  Mission,
  MissionDagResponse,
  MissionPlan,
  MissionPlanResponse,
  Task,
} from "@chief/types";
import { buildServer } from "./index.js";
import { MockLlmProvider } from "./llm/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

interface ChiefApiClientLike {
  setAuth(auth: { mode: "static" | "idp"; token: string } | null): void;
  getHealth(): Promise<HealthStatusResponse>;
  bootstrapAuth(): Promise<{ authMode: "static" | "idp"; token?: string }>;
  listMissions(): Promise<Mission[]>;
  getMission(missionId: string): Promise<Mission>;
  planMission(input: { objective: string; title?: string }): Promise<MissionPlanResponse>;
  getMissionDag(missionId: string): Promise<MissionDagResponse>;
  approveMission(
    missionId: string,
    payload: {
      workspaceRoot: string;
      executionScope: "read_only" | "write_only" | "full_execution";
      expectedPlanHash?: string;
    }
  ): Promise<Mission>;
  executeMission(
    missionId: string,
    payload?: {
      workspaceRoot?: string;
      taskActions?: Record<string, { tool: "read_file" | "write_file"; params: Record<string, unknown> }>;
    }
  ): Promise<Mission>;
  cancelMission(missionId: string): Promise<Mission>;
  reopenMission(missionId: string, payload: { confirmed: boolean }): Promise<Mission>;
  retryTask(
    taskId: string,
    payload: {
      confirmed: boolean;
      acknowledgedTaskId?: string;
      acknowledgedUncertainSideEffects?: boolean;
    }
  ): Promise<Task>;
  listApprovals(taskId?: string): Promise<ApprovalRequest[]>;
  respondApproval(
    approvalId: string,
    payload: { decision: "APPROVED" | "REJECTED"; expectedPayload?: string }
  ): Promise<ApprovalRequest>;
  checkWorkspaceTrust(workspacePath: string): Promise<{ trusted: boolean; canonicalPath: string }>;
  grantWorkspaceTrust(payload: {
    workspacePath: string;
    confirmed: boolean;
  }): Promise<{ status: string; canonicalPath: string }>;
  revokeWorkspaceTrust(payload: {
    workspacePath: string;
    reason?: string;
  }): Promise<{ status: string }>;
  listAuditLogs(filters?: { missionId?: string; taskId?: string }): Promise<AuditLogEntry[]>;
}

interface ChiefApiErrorLike extends Error {
  status: number;
  code: string;
}

async function loadChiefApiClientModule(): Promise<{
  ChiefApiClient: new (options?: { baseUrl?: string }) => ChiefApiClientLike;
  ChiefApiError: new (...args: unknown[]) => ChiefApiErrorLike;
}> {
  const clientPath = path.resolve(__dirname, "../../../apps/web/src/api/client.ts");
  return (await import(pathToFileURL(clientPath).href)) as {
    ChiefApiClient: new (options?: { baseUrl?: string }) => ChiefApiClientLike;
    ChiefApiError: new (...args: unknown[]) => ChiefApiErrorLike;
  };
}

async function expectChiefApiError(
  fn: () => Promise<unknown>,
  expectedStatus: number,
  ChiefApiErrorCtor: new (...args: unknown[]) => ChiefApiErrorLike,
  label: string
): Promise<ChiefApiErrorLike> {
  try {
    await fn();
  } catch (err) {
    assert.ok(
      err instanceof ChiefApiErrorCtor,
      `${label}: expected ChiefApiError, got ${err instanceof Error ? `${err.constructor.name}: ${err.message}` : String(err)}`
    );
    assert.strictEqual(
      err.status,
      expectedStatus,
      `${label}: expected HTTP ${expectedStatus}, got ${err.status} (${err.message})`
    );
    return err;
  }
  assert.fail(`${label}: expected HTTP ${expectedStatus} error, but call succeeded`);
}

async function runStage56E2ETests() {
  console.log("\n=======================================================");
  console.log("  CHIEF Milestone 4 — Stage 5.6 Increment 2 E2E Suite");
  console.log("  Real ChiefApiClient <-> Localhost buildServer HTTP");
  console.log("=======================================================\n");

  const { ChiefApiClient, ChiefApiError } = await loadChiefApiClientModule();

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "chief-stage56-e2e-"));
  const dbPath = path.join(tempDir, "chief-stage56-e2e.db");
  const workspaceRoot = path.join(tempDir, "workspace");
  fs.mkdirSync(workspaceRoot, { recursive: true });
  fs.writeFileSync(path.join(workspaceRoot, "readme.txt"), "stage56 initial\n", "utf8");

  const testAuthToken = "test_auth_token_stage56_e2e_secure_32c";
  const prevAuthMode = process.env.CHIEF_AUTH_MODE;
  const prevNodeEnv = process.env.NODE_ENV;
  const prevOperatorSubject = process.env.CHIEF_OPERATOR_SUBJECT;

  process.env.CHIEF_AUTH_MODE = "static";
  process.env.NODE_ENV = "test";
  delete process.env.CHIEF_OPERATOR_SUBJECT;

  const mockLlm = new MockLlmProvider();
  const serverInstance = await buildServer({
    dbPath,
    workspaceRoots: [workspaceRoot],
    authToken: testAuthToken,
    llmProvider: mockLlm,
    dataDir: tempDir,
  });

  const { server, dbCtx } = serverInstance;
  let passed = 0;
  let total = 0;

  async function runTest(name: string, fn: () => Promise<void>) {
    total++;
    process.stdout.write(`[TEST ${total}] ${name}... `);
    try {
      await fn();
      console.log("PASSED");
      passed++;
    } catch (err) {
      console.log("FAILED");
      console.error(err);
      throw err;
    }
  }

  try {
    const baseUrl = await server.listen({ port: 0, host: "127.0.0.1" });
    const client = new ChiefApiClient({ baseUrl });

    // -----------------------------------------------------------------
    // TEST 1: Health, fail-closed auth, bootstrap, plan, trust, approve,
    //         WAITING_APPROVAL, micro-approval respond, and completion
    // -----------------------------------------------------------------
    await runTest(
      "HTTP E2E: Bootstrap auth -> plan -> trust & approve -> WAITING_APPROVAL -> micro-approval -> COMPLETED",
      async () => {
        // Unauthenticated protected request fails closed with 401
        await expectChiefApiError(
          () => client.listMissions(),
          401,
          ChiefApiError,
          "unauthenticated listMissions"
        );

        // Health & static token bootstrap succeed without prior auth
        const health = await client.getHealth();
        assert.strictEqual(health.status, "ok");

        const bootstrap = await client.bootstrapAuth();
        assert.strictEqual(bootstrap.authMode, "static");
        assert.strictEqual(bootstrap.token, testAuthToken);
        client.setAuth({ mode: "static", token: bootstrap.token! });

        // Queue deterministic 3-task plan for POST /api/missions/plan
        const planFixture: MissionPlan = {
          title: "Stage 5.6 E2E Write Workflow",
          objective: "Read input, write output with micro-approval, and verify result",
          summary: "Deterministic 3-task DAG for Stage 5.6 HTTP integration test.",
          tasks: [
            {
              id: "t_e2e_read",
              title: "Read initial workspace file",
              description: "Read readme.txt from workspace",
              agentRole: "researcher",
              dependencies: [],
              expectedOutput: "Contents of readme.txt",
            },
            {
              id: "t_e2e_write",
              title: "Write output file",
              description: "Write output.txt requiring micro-approval",
              agentRole: "engineer",
              dependencies: ["t_e2e_read"],
              expectedOutput: "output.txt created",
            },
            {
              id: "t_e2e_review",
              title: "Verify written output",
              description: "Read output.txt to confirm contents",
              agentRole: "reviewer",
              dependencies: ["t_e2e_write"],
              expectedOutput: "Verified output.txt",
            },
          ],
        };
        mockLlm.queueResponse(JSON.stringify(planFixture));

        const planned = await client.planMission({
          objective: planFixture.objective,
          title: planFixture.title,
        });
        assert.strictEqual(planned.mission.status, "PLANNING");
        assert.strictEqual(planned.mission.tasks.length, 3);
        assert.ok(planned.planHash && planned.planHash.length > 0);

        const dag = await client.getMissionDag(planned.mission.id);
        assert.strictEqual(dag.missionId, planned.mission.id);
        assert.strictEqual(dag.planHash, planned.planHash);
        assert.strictEqual(dag.tasks.length, 3);

        // Approval before workspace trust must be rejected (400) and leave mission PLANNING
        await expectChiefApiError(
          () =>
            client.approveMission(planned.mission.id, {
              workspaceRoot,
              executionScope: "full_execution",
              expectedPlanHash: planned.planHash ?? undefined,
            }),
          400,
          ChiefApiError,
          "approveMission without workspace trust"
        );
        const stillPlanning = await client.getMission(planned.mission.id);
        assert.strictEqual(stillPlanning.status, "PLANNING");
        assert.strictEqual(stillPlanning.approvedAt, undefined);

        // Trust grant requires confirmed: true
        await expectChiefApiError(
          () => client.grantWorkspaceTrust({ workspacePath: workspaceRoot, confirmed: false }),
          400,
          ChiefApiError,
          "grantWorkspaceTrust without confirmation"
        );

        const trustGrant = await client.grantWorkspaceTrust({
          workspacePath: workspaceRoot,
          confirmed: true,
        });
        assert.strictEqual(trustGrant.status, "TRUSTED");

        const trustCheck = await client.checkWorkspaceTrust(workspaceRoot);
        assert.strictEqual(trustCheck.trusted, true);

        // Approve mission plan with planHash binding
        const approved = await client.approveMission(planned.mission.id, {
          workspaceRoot,
          executionScope: "full_execution",
          expectedPlanHash: planned.planHash ?? undefined,
        });
        assert.strictEqual(approved.status, "PLANNING");
        assert.ok(approved.approvedAt);
        assert.ok(approved.approvalAuditId);
        assert.strictEqual(approved.planHash, planned.planHash);

        const taskActions = {
          t_e2e_read: { tool: "read_file" as const, params: { path: "readme.txt" } },
          t_e2e_write: {
            tool: "write_file" as const,
            params: { path: "output.txt", content: "stage56 verified\n" },
          },
          t_e2e_review: { tool: "read_file" as const, params: { path: "output.txt" } },
        };

        // Execute until engineer write_file pauses in WAITING_APPROVAL
        const paused = await client.executeMission(planned.mission.id, { taskActions });
        assert.strictEqual(paused.status, "WAITING_APPROVAL");
        assert.strictEqual(
          paused.tasks.find((t) => t.id === "t_e2e_read")?.status,
          "DONE"
        );
        assert.strictEqual(
          paused.tasks.find((t) => t.id === "t_e2e_write")?.status,
          "WAITING_APPROVAL"
        );
        assert.strictEqual(
          paused.tasks.find((t) => t.id === "t_e2e_review")?.status,
          "PENDING"
        );

        // Inspect pending micro-approval over HTTP
        const pendingApprovals = await client.listApprovals("t_e2e_write");
        assert.strictEqual(pendingApprovals.length, 1);
        const approval = pendingApprovals[0];
        assert.strictEqual(approval.status, "PENDING");
        assert.strictEqual(approval.taskId, "t_e2e_write");

        // Tampered expectedPayload must be rejected and leave approval PENDING
        await expectChiefApiError(
          () =>
            client.respondApproval(approval.id, {
              decision: "APPROVED",
              expectedPayload: "{\"tampered\":true}",
            }),
          400,
          ChiefApiError,
          "respondApproval tampered payload"
        );
        const stillPending = await client.listApprovals("t_e2e_write");
        assert.strictEqual(stillPending.length, 1);
        assert.strictEqual(stillPending[0].status, "PENDING");

        // Approve micro-approval with exact payload
        const decided = await client.respondApproval(approval.id, {
          decision: "APPROVED",
          expectedPayload: approval.payload,
        });
        assert.strictEqual(decided.status, "APPROVED");

        // Resume execution to COMPLETED
        const completed = await client.executeMission(planned.mission.id, { taskActions });
        assert.strictEqual(completed.status, "COMPLETED");
        assert.ok(completed.tasks.every((t) => t.status === "DONE"));
        assert.strictEqual(
          fs.readFileSync(path.join(workspaceRoot, "output.txt"), "utf8"),
          "stage56 verified\n"
        );

        // Verify audit logs over HTTP
        const audits = await client.listAuditLogs({ missionId: planned.mission.id });
        assert.ok(audits.some((a) => a.operation === "mission_plan_approval" && a.approvalDecision === "HUMAN_APPROVED"));
        assert.ok(audits.some((a) => a.toolName === "write_file" && a.status === "SUCCESS"));
      }
    );

    // -----------------------------------------------------------------
    // TEST 2: Cancel -> Reopen -> Stale approval/scope rejection ->
    //         Fresh trust & approval -> UNCERTAIN_OUTCOME retry ->
    //         COMPLETED -> Audit OPERATOR_ACTION vs HUMAN_APPROVED
    // -----------------------------------------------------------------
    await runTest(
      "HTTP E2E: Cancel -> reopen -> stale scope rejection -> fresh approval -> UNCERTAIN_OUTCOME retry -> COMPLETED & audit distinctions",
      async () => {
        const recoveryPlan: MissionPlan = {
          title: "Stage 5.6 E2E Cancel & Reopen Recovery",
          objective: "Exercise cancel, reopen, stale scope rejection, and UNCERTAIN_OUTCOME retry",
          summary: "Two-task DAG for cancel/reopen/uncertain-retry lifecycle.",
          tasks: [
            {
              id: "t_rec_write",
              title: "Interrupted write task",
              description: "Write recovery.txt in workspace",
              agentRole: "engineer",
              dependencies: [],
              expectedOutput: "recovery.txt written",
            },
            {
              id: "t_rec_follow",
              title: "Follow-up read task",
              description: "Read readme.txt after recovery",
              agentRole: "researcher",
              dependencies: ["t_rec_write"],
              expectedOutput: "readme.txt read",
            },
          ],
        };
        mockLlm.queueResponse(JSON.stringify(recoveryPlan));

        const planned = await client.planMission({
          objective: recoveryPlan.objective,
          title: recoveryPlan.title,
        });
        const initialApproved = await client.approveMission(planned.mission.id, {
          workspaceRoot,
          executionScope: "full_execution",
          expectedPlanHash: planned.planHash ?? undefined,
        });
        const initialApprovalAuditId = initialApproved.approvalAuditId;
        assert.ok(initialApprovalAuditId);

        const writeActions = {
          t_rec_write: {
            tool: "write_file" as const,
            params: { path: "recovery.txt", content: "recovery write\n" },
          },
          t_rec_follow: {
            tool: "read_file" as const,
            params: { path: "readme.txt" },
          },
        };

        // Execute to WAITING_APPROVAL on t_rec_write
        const waiting = await client.executeMission(planned.mission.id, {
          taskActions: writeActions,
        });
        assert.strictEqual(waiting.status, "WAITING_APPROVAL");

        // Simulate an active/interrupted IN_PROGRESS task before cancellation so
        // cancellation produces a deterministic UNCERTAIN_OUTCOME alongside PENDING dependency
        dbCtx.sqlite
          .prepare("UPDATE tasks SET status = 'IN_PROGRESS', started_at = ? WHERE id = 't_rec_write'")
          .run(new Date().toISOString());

        const cancelled = await client.cancelMission(planned.mission.id);
        assert.strictEqual(cancelled.status, "FAILED");
        assert.ok(cancelled.cancelledAt);
        assert.strictEqual(cancelled.cancellationCount, 1);

        const failedUncertain = cancelled.tasks.find((t) => t.id === "t_rec_write");
        assert.strictEqual(failedUncertain?.status, "FAILED");
        assert.ok(failedUncertain?.errorMessage?.includes('"code":"UNCERTAIN_OUTCOME"'));

        // Reopen without confirmation must fail (400) and preserve cancelled FAILED state
        await expectChiefApiError(
          () => client.reopenMission(planned.mission.id, { confirmed: false }),
          400,
          ChiefApiError,
          "reopenMission without confirmation"
        );
        const stillCancelled = await client.getMission(planned.mission.id);
        assert.strictEqual(stillCancelled.status, "FAILED");
        assert.ok(stillCancelled.cancelledAt);

        // Reopen with explicit confirmation
        const reopened = await client.reopenMission(planned.mission.id, { confirmed: true });
        assert.strictEqual(reopened.status, "PLANNING");
        assert.strictEqual(reopened.reopenCount, 1);
        assert.strictEqual(reopened.cancellationCount, 1);
        assert.strictEqual(reopened.approvedAt, undefined);
        assert.strictEqual(reopened.planHash, undefined);
        assert.strictEqual(reopened.workspaceRoot, undefined);
        assert.strictEqual(reopened.executionScope, undefined);
        assert.strictEqual(reopened.approvalAuditId, undefined);
        assert.strictEqual(
          reopened.tasks.find((t) => t.id === "t_rec_write")?.status,
          "FAILED"
        );

        // Stale execution before fresh approval must be rejected (400)
        await expectChiefApiError(
          () => client.executeMission(planned.mission.id),
          400,
          ChiefApiError,
          "executeMission before re-approval"
        );

        // Revoking workspace trust must block fresh approval (400)
        await client.revokeWorkspaceTrust({
          workspacePath: workspaceRoot,
          reason: "Stage 5.6 reopen trust verification",
        });
        await expectChiefApiError(
          () =>
            client.approveMission(planned.mission.id, {
              workspaceRoot,
              executionScope: "full_execution",
            }),
          400,
          ChiefApiError,
          "approveMission after trust revocation"
        );

        // Re-grant trust and establish fresh approval
        await client.grantWorkspaceTrust({ workspacePath: workspaceRoot, confirmed: true });
        const reapproved = await client.approveMission(planned.mission.id, {
          workspaceRoot,
          executionScope: "full_execution",
        });
        assert.ok(reapproved.approvalAuditId);
        assert.notStrictEqual(reapproved.approvalAuditId, initialApprovalAuditId);

        // Execution remains blocked while UNCERTAIN_OUTCOME task is unresolved FAILED
        await expectChiefApiError(
          () => client.executeMission(planned.mission.id),
          400,
          ChiefApiError,
          "executeMission with unresolved UNCERTAIN_OUTCOME"
        );

        // Retry without UNCERTAIN_OUTCOME acknowledgement must fail (400)
        await expectChiefApiError(
          () => client.retryTask("t_rec_write", { confirmed: true }),
          400,
          ChiefApiError,
          "retryTask without uncertain acknowledgement"
        );

        // Retry with full explicit acknowledgement resets task to PENDING
        const retried = await client.retryTask("t_rec_write", {
          confirmed: true,
          acknowledgedTaskId: "t_rec_write",
          acknowledgedUncertainSideEffects: true,
        });
        assert.strictEqual(retried.status, "PENDING");
        assert.strictEqual(retried.retryCount, 1);

        // Execute through to COMPLETED using safe deterministic read_file actions
        const safeActions = {
          t_rec_write: { tool: "read_file" as const, params: { path: "readme.txt" } },
          t_rec_follow: { tool: "read_file" as const, params: { path: "readme.txt" } },
        };
        const finished = await client.executeMission(planned.mission.id, {
          taskActions: safeActions,
        });
        assert.strictEqual(finished.status, "COMPLETED");
        assert.strictEqual(finished.cancellationCount, 1);
        assert.strictEqual(finished.reopenCount, 1);
        assert.ok(finished.tasks.every((t) => t.status === "DONE"));

        // Verify audit distinctions over HTTP
        const audits = await client.listAuditLogs({ missionId: planned.mission.id });
        const planApprovals = audits.filter((a) => a.operation === "mission_plan_approval");
        const cancellations = audits.filter((a) => a.operation === "mission_cancellation");
        const reopens = audits.filter((a) => a.operation === "mission_reopen");
        const retries = audits.filter((a) => a.operation === "task_retry");

        assert.strictEqual(planApprovals.length, 2, "initial and fresh plan approvals recorded");
        assert.ok(planApprovals.every((a) => a.approvalDecision === "HUMAN_APPROVED"));
        assert.strictEqual(cancellations.length, 1);
        assert.strictEqual(cancellations[0].approvalDecision, "OPERATOR_ACTION");
        assert.strictEqual(reopens.length, 1);
        assert.strictEqual(reopens[0].approvalDecision, "OPERATOR_ACTION");
        assert.strictEqual(retries.length, 1);
        assert.strictEqual(retries[0].approvalDecision, "OPERATOR_ACTION");
      }
    );

    // -----------------------------------------------------------------
    // TEST 3: ApprovalEngine.respond transaction rollback regression
    // -----------------------------------------------------------------
    await runTest(
      "Regression: Rejected approval responses (missing, tampered, invalid status, expired, cancelled) never leak SQLite transactions",
      async () => {
        // 1. Missing approval (404)
        await expectChiefApiError(
          () =>
            client.respondApproval("approval_nonexistent_stage56", {
              decision: "APPROVED",
            }),
          404,
          ChiefApiError,
          "respondApproval missing id"
        );

        // Create a fresh mission with a write task to obtain a real PENDING approval
        const txPlan: MissionPlan = {
          title: "Stage 5.6 Transaction Regression",
          objective: "Verify ApprovalEngine.respond cleans up transactions on all error paths",
          summary: "Single write task for approval transaction lifecycle regression.",
          tasks: [
            {
              id: "t_tx_write",
              title: "Write tx check file",
              description: "Write tx-check.txt",
              agentRole: "engineer",
              dependencies: [],
              expectedOutput: "tx-check.txt written",
            },
          ],
        };
        mockLlm.queueResponse(JSON.stringify(txPlan));
        const planned = await client.planMission({
          objective: txPlan.objective,
          title: txPlan.title,
        });
        await client.approveMission(planned.mission.id, {
          workspaceRoot,
          executionScope: "full_execution",
          expectedPlanHash: planned.planHash ?? undefined,
        });

        const txActions = {
          t_tx_write: {
            tool: "write_file" as const,
            params: { path: "tx-check.txt", content: "tx clean\n" },
          },
        };
        const paused = await client.executeMission(planned.mission.id, {
          taskActions: txActions,
        });
        assert.strictEqual(paused.status, "WAITING_APPROVAL");

        const [pendingApproval] = await client.listApprovals("t_tx_write");
        assert.ok(pendingApproval);

        // 2. Tampered expectedPayload (400) -> same approval can still be approved on same DB connection
        await expectChiefApiError(
          () =>
            client.respondApproval(pendingApproval.id, {
              decision: "APPROVED",
              expectedPayload: "{\"tampered\":\"regression\"}",
            }),
          400,
          ChiefApiError,
          "respondApproval tampered payload regression"
        );
        const approved = await client.respondApproval(pendingApproval.id, {
          decision: "APPROVED",
          expectedPayload: pendingApproval.payload,
        });
        assert.strictEqual(approved.status, "APPROVED");

        // 3. Invalid status (already APPROVED -> 400)
        await expectChiefApiError(
          () =>
            client.respondApproval(pendingApproval.id, {
              decision: "REJECTED",
            }),
          400,
          ChiefApiError,
          "respondApproval already APPROVED"
        );

        // 4. Expired PENDING approval -> commits EXPIRED and throws 400; second call on EXPIRED rolls back cleanly
        const pastIso = new Date(Date.now() - 60_000).toISOString();
        const expiredId = "approval_expired_stage56_tx";
        dbCtx.sqlite
          .prepare(
            `INSERT INTO approvals (
              id, task_id, action_type, description, payload, payload_hash,
              workspace_root, risk_level, status, created_at, expires_at
            ) VALUES (?, ?, 'file_write', 'expired test', '{"path":"a"}', 'hash_a', ?, 'medium', 'PENDING', ?, ?)`
          )
          .run(expiredId, "t_tx_write", workspaceRoot, pastIso, pastIso);

        await expectChiefApiError(
          () => client.respondApproval(expiredId, { decision: "APPROVED" }),
          400,
          ChiefApiError,
          "respondApproval newly expired"
        );
        const expiredRow = dbCtx.sqlite
          .prepare("SELECT status FROM approvals WHERE id = ?")
          .get(expiredId) as { status: string };
        assert.strictEqual(expiredRow.status, "EXPIRED");

        // Second attempt hits else-branch (already EXPIRED -> ROLLBACK) without duplicate rollback error
        await expectChiefApiError(
          () => client.respondApproval(expiredId, { decision: "APPROVED" }),
          400,
          ChiefApiError,
          "respondApproval already EXPIRED"
        );

        // 5. Cancelled mission / terminal task guard (400)
        await client.cancelMission(planned.mission.id);
        const cancelledApprovalId = "approval_cancelled_stage56_tx";
        const futureIso = new Date(Date.now() + 60_000).toISOString();
        dbCtx.sqlite
          .prepare(
            `INSERT INTO approvals (
              id, task_id, action_type, description, payload, payload_hash,
              workspace_root, risk_level, status, created_at, expires_at
            ) VALUES (?, ?, 'file_write', 'cancelled test', '{"path":"b"}', 'hash_b', ?, 'medium', 'PENDING', ?, ?)`
          )
          .run(cancelledApprovalId, "t_tx_write", workspaceRoot, new Date().toISOString(), futureIso);

        await expectChiefApiError(
          () => client.respondApproval(cancelledApprovalId, { decision: "APPROVED" }),
          400,
          ChiefApiError,
          "respondApproval on cancelled mission"
        );

        // 6. Subsequent transactional operation (reopenMission) succeeds cleanly on same connection
        const reopened = await client.reopenMission(planned.mission.id, { confirmed: true });
        assert.strictEqual(reopened.status, "PLANNING");
      }
    );

    console.log(`\nStage 5.6 Increment 2 E2E Results: ${passed}/${total} tests passed\n`);
  } finally {
    await server.close().catch(() => {});
    try {
      dbCtx.sqlite.close();
    } catch {
      // Ignore if already closed
    }
    if (prevAuthMode === undefined) delete process.env.CHIEF_AUTH_MODE;
    else process.env.CHIEF_AUTH_MODE = prevAuthMode;
    if (prevNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = prevNodeEnv;
    if (prevOperatorSubject === undefined) delete process.env.CHIEF_OPERATOR_SUBJECT;
    else process.env.CHIEF_OPERATOR_SUBJECT = prevOperatorSubject;

    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

runStage56E2ETests().catch((err) => {
  console.error("Stage 5.6 Increment 2 E2E suite failed:", err);
  process.exit(1);
});
