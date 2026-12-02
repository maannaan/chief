import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { buildServer } from "./index.js";
import { computePlanHash } from "./execution/plan-hash.js";

async function waitForFile(filePath: string, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fs.existsSync(filePath)) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`Timed out waiting for marker file: ${filePath}`);
}

async function runStage57Inc2Tests() {
  console.log("\n=======================================================");
  console.log("  CHIEF Milestone 4 — Stage 5.7 Increment 2 Tests");
  console.log("  Graceful Shutdown, SSE Lifecycle & DB Readiness");
  console.log("=======================================================\n");

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "chief-stage57-inc2-"));
  const testAuthToken = "test_auth_token_stage57_inc2_secure_32c";
  const prevAuthMode = process.env.CHIEF_AUTH_MODE;
  const prevNodeEnv = process.env.NODE_ENV;
  const prevOperatorSubject = process.env.CHIEF_OPERATOR_SUBJECT;

  process.env.CHIEF_AUTH_MODE = "static";
  process.env.NODE_ENV = "test";
  delete process.env.CHIEF_OPERATOR_SUBJECT;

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
    // 1. Health endpoint returns 200 when DB is usable and 503 when probe fails
    await runTest(
      "/api/health returns 200 when SQLite is healthy and 503 without sensitive details when DB fails",
      async () => {
        const subDir = path.join(tempDir, "health");
        const ws = path.join(subDir, "ws");
        fs.mkdirSync(ws, { recursive: true });
        const dbPath = path.join(subDir, "health.db");

        const inst = await buildServer({
          dbPath,
          workspaceRoots: [ws],
          authToken: testAuthToken,
          dataDir: subDir,
        });

        try {
          const okRes = await inst.server.inject({
            method: "GET",
            url: "/api/health",
            headers: { host: "127.0.0.1" },
          });
          assert.strictEqual(okRes.statusCode, 200);
          const okBody = JSON.parse(okRes.body);
          assert.strictEqual(okBody.status, "ok");

          // Close SQLite handle to simulate DB unavailability
          inst.dbCtx.close();

          const failRes = await inst.server.inject({
            method: "GET",
            url: "/api/health",
            headers: { host: "127.0.0.1" },
          });
          assert.strictEqual(failRes.statusCode, 503);
          const failBody = JSON.parse(failRes.body);
          assert.strictEqual(failBody.status, "down");
          assert.ok(!failRes.body.includes(dbPath), "must not leak DB path");
          assert.ok(!failRes.body.includes("sqlite"), "must not leak internal SQLite errors");
        } finally {
          await inst.server.close().catch(() => {});
        }
      }
    );

    // 2. Graceful shutdown aborts active execution, closes DB after drain, and is idempotent
    await runTest(
      "server.close() aborts active mission execution, closes DB after drain, rejects new work, and is idempotent",
      async () => {
        const subDir = path.join(tempDir, "shutdown");
        const ws = path.join(subDir, "ws");
        fs.mkdirSync(ws, { recursive: true });
        const dbPath = path.join(subDir, "shutdown.db");
        const startedMarker = path.join(ws, "exec-started.marker");
        fs.writeFileSync(
          path.join(ws, "package.json"),
          JSON.stringify({ name: "shutdown-ws", private: true, scripts: { test: "node test-verification.ts" } }),
          "utf8"
        );
        fs.writeFileSync(
          path.join(ws, "test-verification.ts"),
          `const fs = require("node:fs");\nfs.writeFileSync(${JSON.stringify(startedMarker)}, "1");\nsetTimeout(() => {}, 10000);\n`,
          "utf8"
        );

        const inst = await buildServer({
          dbPath,
          workspaceRoots: [ws],
          authToken: testAuthToken,
          dataDir: subDir,
        });

        const eventsOrder: string[] = [];
        const origClose = inst.dbCtx.close.bind(inst.dbCtx);
        inst.dbCtx.close = () => {
          eventsOrder.push("db_close");
          origClose();
        };

        inst.workspaceRegistry.grantVerificationTrust(ws, "human_test_operator");
        const mission = await inst.missionManager.createMissionWithPlan({
          title: "Shutdown Drain Mission",
          objective: "Verify graceful shutdown aborts active child execution",
          summary: "Single slow command task",
          tasks: [
            {
              id: "t_slow",
              title: "Run slow command",
              description: "Wait until aborted by server shutdown",
              agentRole: "reviewer",
              dependencies: [],
              expectedOutput: "Aborted",
            },
          ],
        });
        const planHash = computePlanHash(mission);
        await inst.missionManager.approveMissionPlan({
          missionId: mission.id,
          workspaceRoot: ws,
          executionScope: "full_execution",
          approvedBy: "human_test_operator",
          credentialSessionRef: "cred_57_inc2",
          workspaceRegistry: inst.workspaceRegistry,
          expectedPlanHash: planHash,
        });

        const taskActions = {
          t_slow: {
            tool: "run_approved_verification" as const,
            params: { profileId: "test_suite" },
          },
        };

        // First run pauses in WAITING_APPROVAL for micro-approval
        const waiting = await inst.executionEngine.executeMission({
          missionId: mission.id,
          operatorSubject: "human_test_operator",
          credentialSessionRef: "cred_57_inc2",
          taskActions,
        });
        assert.strictEqual(waiting.status, "WAITING_APPROVAL");

        const pendingApprovals = await inst.server.inject({
          method: "GET",
          url: "/api/approvals?taskId=t_slow",
          headers: { host: "127.0.0.1", "x-chief-auth": testAuthToken },
        });
        const [approval] = JSON.parse(pendingApprovals.body) as Array<{ id: string; payload: string }>;
        assert.ok(approval, "pending micro-approval created for t_slow");

        const respondRes = await inst.server.inject({
          method: "POST",
          url: `/api/approvals/${approval.id}/respond`,
          headers: { host: "127.0.0.1", "x-chief-auth": testAuthToken },
          payload: { decision: "APPROVED", expectedPayload: approval.payload },
        });
        assert.strictEqual(respondRes.statusCode, 200);

        const execPromise = inst.executionEngine
          .executeMission({
            missionId: mission.id,
            operatorSubject: "human_test_operator",
            credentialSessionRef: "cred_57_inc2",
            taskActions,
          })
          .then((m) => {
            eventsOrder.push(`exec_settled:${m.status}`);
            return m;
          })
          .catch((err) => {
            eventsOrder.push("exec_rejected");
            throw err;
          });

        await waitForFile(startedMarker);

        const closeStart = Date.now();
        await inst.server.close();
        const closeDuration = Date.now() - closeStart;
        assert.ok(closeDuration < 4000, `server.close() took too long (${closeDuration}ms)`);

        // Execution must settle BEFORE db_close runs
        await Promise.allSettled([execPromise]);
        const execIdx = eventsOrder.findIndex((e) => e.startsWith("exec_"));
        const dbIdx = eventsOrder.indexOf("db_close");
        assert.ok(execIdx >= 0, "execution settled during shutdown");
        assert.ok(dbIdx > execIdx, `DB closed (${dbIdx}) after execution settled (${execIdx})`);

        // New executions are rejected once shutting down
        await assert.rejects(
          () =>
            inst.executionEngine.executeMission({
              missionId: mission.id,
              operatorSubject: "human_test_operator",
              credentialSessionRef: "cred_57_inc2",
            }),
          (err: unknown) =>
            err instanceof Error && err.message.includes("shutting down")
        );

        // Repeated shutdown / close calls are safe & idempotent
        const secondShutdown = await inst.executionEngine.shutdown(100);
        assert.strictEqual(secondShutdown.timedOut, false);
        await inst.server.close();

        // Startup crash-recovery still works cleanly on reboot
        const rebooted = await buildServer({
          dbPath,
          workspaceRoots: [ws],
          authToken: testAuthToken,
          dataDir: subDir,
        });
        await rebooted.server.close();
      }
    );

    // 3. server.close() with an open SSE stream completes promptly and cleans up subscriber
    await runTest(
      "server.close() terminates open /api/events SSE streams promptly and unsubscribes",
      async () => {
        const subDir = path.join(tempDir, "sse-close");
        const ws = path.join(subDir, "ws");
        fs.mkdirSync(ws, { recursive: true });
        const dbPath = path.join(subDir, "sse-close.db");

        const inst = await buildServer({
          dbPath,
          workspaceRoots: [ws],
          authToken: testAuthToken,
          dataDir: subDir,
        });

        let activeSubscribers = 0;
        const origSubscribe = inst.missionManager.subscribe.bind(inst.missionManager);
        inst.missionManager.subscribe = ((listener: Parameters<typeof origSubscribe>[0]) => {
          activeSubscribers++;
          const unsub = origSubscribe(listener);
          let unsubbed = false;
          return () => {
            if (!unsubbed) {
              unsubbed = true;
              activeSubscribers--;
            }
            unsub();
          };
        }) as typeof origSubscribe;

        const address = await inst.server.listen({ port: 0, host: "127.0.0.1" });
        const url = new URL("/api/events", address);

        let streamClosed = false;
        let resolveClosed!: () => void;
        const streamClosedPromise = new Promise<void>((res) => {
          resolveClosed = res;
        });
        const connected = new Promise<void>((resolveConn, rejectConn) => {
          const req = http.get(
            {
              hostname: url.hostname,
              port: url.port,
              path: url.pathname,
              headers: { "x-chief-auth": testAuthToken },
            },
            (res) => {
              assert.strictEqual(res.statusCode, 200);
              res.on("data", (chunk: Buffer) => {
                if (chunk.toString("utf8").includes(": connected")) {
                  resolveConn();
                }
              });
              res.on("end", () => {
                streamClosed = true;
                resolveClosed();
              });
              res.on("close", () => {
                streamClosed = true;
                resolveClosed();
              });
            }
          );
          req.on("error", rejectConn);
        });

        await connected;
        assert.strictEqual(activeSubscribers, 1, "one active SSE subscriber");

        const startClose = Date.now();
        await inst.server.close();
        const elapsed = Date.now() - startClose;
        await Promise.race([
          streamClosedPromise,
          new Promise((_, rej) => setTimeout(() => rej(new Error("SSE stream did not close")), 1000)),
        ]);

        assert.ok(elapsed < 2000, `server.close() with open SSE took too long (${elapsed}ms)`);
        assert.strictEqual(activeSubscribers, 0, "SSE subscriber cleaned up on server.close()");
        assert.strictEqual(streamClosed, true, "open SSE response stream ended");
      }
    );

    // 4. Failed SSE write invokes cleanup immediately and idempotently
    await runTest(
      "Failed SSE safeWrite invokes idempotent cleanup immediately without duplicate unsubscribe",
      async () => {
        const subDir = path.join(tempDir, "sse-fail");
        const ws = path.join(subDir, "ws");
        fs.mkdirSync(ws, { recursive: true });
        const dbPath = path.join(subDir, "sse-fail.db");

        const inst = await buildServer({
          dbPath,
          workspaceRoots: [ws],
          authToken: testAuthToken,
          dataDir: subDir,
        });

        let subscribeCount = 0;
        let unsubscribeCalls = 0;
        let capturedListener: ((evt: any) => void) | null = null;
        const origSubscribe = inst.missionManager.subscribe.bind(inst.missionManager);
        inst.missionManager.subscribe = ((listener: Parameters<typeof origSubscribe>[0]) => {
          subscribeCount++;
          capturedListener = listener;
          const unsub = origSubscribe(listener);
          return () => {
            unsubscribeCalls++;
            unsub();
          };
        }) as typeof origSubscribe;

        const address = await inst.server.listen({ port: 0, host: "127.0.0.1" });
        const url = new URL("/api/events", address);

        let clientReq: http.ClientRequest | null = null;
        const connected = new Promise<void>((resolveConn, rejectConn) => {
          clientReq = http.get(
            {
              hostname: url.hostname,
              port: url.port,
              path: url.pathname,
              headers: { "x-chief-auth": testAuthToken },
            },
            (res) => {
              res.on("data", (chunk: Buffer) => {
                if (chunk.toString("utf8").includes(": connected")) {
                  resolveConn();
                }
              });
            }
          );
          clientReq.on("error", () => {
            // Expected when client destroys socket
          });
        });

        await connected;
        assert.strictEqual(subscribeCount, 1);

        // Destroy client socket and wait briefly for server socket close/destroyed state,
        // then emit an event through the captured listener to exercise safeWrite failure
        clientReq!.destroy();
        await new Promise((r) => setTimeout(r, 50));
        capturedListener!({ type: "mission_status", missionId: "m1", status: "COMPLETED", timestamp: new Date().toISOString() });

        assert.strictEqual(unsubscribeCalls, 1, "cleanup unsubscribed exactly once");
        await inst.server.close();
        assert.strictEqual(unsubscribeCalls, 1, "subsequent server.close does not double-unsubscribe");
      }
    );

    // 5. Shutdown timeout defers SQLite close until lingering execution drains
    await runTest(
      "Shutdown timeout keeps SQLite open while active execution settles, then closes once drained",
      async () => {
        const subDir = path.join(tempDir, "timeout-defer");
        const ws = path.join(subDir, "ws");
        fs.mkdirSync(ws, { recursive: true });
        const dbPath = path.join(subDir, "timeout-defer.db");

        const inst = await buildServer({
          dbPath,
          workspaceRoots: [ws],
          authToken: testAuthToken,
          dataDir: subDir,
        });

        let dbCloseCount = 0;
        const origClose = inst.dbCtx.close.bind(inst.dbCtx);
        inst.dbCtx.close = () => {
          dbCloseCount++;
          origClose();
        };

        let releaseDrain!: () => void;
        const drainPromise = new Promise<void>((res) => {
          releaseDrain = res;
        });

        inst.executionEngine.shutdown = async () => ({
          abortedCount: 1,
          timedOut: true,
        });
        inst.executionEngine.whenDrained = async () => drainPromise;

        await inst.server.close();

        // SQLite must remain open while lingering execution has not drained
        assert.strictEqual(dbCloseCount, 0, "dbCtx.close() deferred on shutdown timeout");
        const probe = inst.dbCtx.sqlite.prepare("SELECT 1 AS ok;").get() as { ok: number };
        assert.strictEqual(probe.ok, 1, "SQLite remains usable until drain completes");

        // Once lingering execution settles, deferred close runs exactly once
        releaseDrain();
        await new Promise((r) => setImmediate(r));
        assert.strictEqual(dbCloseCount, 1, "dbCtx.close() runs after drain completes");

        await inst.server.close();
        assert.strictEqual(dbCloseCount, 1, "repeated server.close() does not double-close DB");
      }
    );

    console.log(`\nStage 5.7 Increment 2 Results: ${passed}/${total} tests passed\n`);
  } finally {
    if (prevAuthMode === undefined) delete process.env.CHIEF_AUTH_MODE;
    else process.env.CHIEF_AUTH_MODE = prevAuthMode;
    if (prevNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = prevNodeEnv;
    if (prevOperatorSubject === undefined) delete process.env.CHIEF_OPERATOR_SUBJECT;
    else process.env.CHIEF_OPERATOR_SUBJECT = prevOperatorSubject;

    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

runStage57Inc2Tests().catch((err) => {
  console.error("Stage 5.7 Increment 2 test suite failed:", err);
  process.exit(1);
});
