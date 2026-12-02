import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Worker } from "node:worker_threads";
import { initDatabase } from "./db/client.js";
import { SecurityBoundaryError } from "./security/jail.js";
import { executeControlledCommand, ProcessExecutionError } from "./security/process.js";

async function waitForFile(filePath: string, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fs.existsSync(filePath)) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`Timed out waiting for marker file: ${filePath}`);
}

async function runStage57Inc1Tests() {
  console.log("\n=======================================================");
  console.log("  CHIEF Milestone 4 — Stage 5.7 Increment 1 Tests");
  console.log("  Process Abort Hardening & SQLite Contention");
  console.log("=======================================================\n");

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "chief-stage57-inc1-"));
  const workspaceRoot = path.join(tempDir, "workspace");
  fs.mkdirSync(workspaceRoot, { recursive: true });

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
    // 1. Signal already aborted before spawn
    await runTest(
      "executeControlledCommand rejects before spawn when AbortSignal is already aborted",
      async () => {
        const marker = path.join(workspaceRoot, "preaborted.marker");
        fs.writeFileSync(
          path.join(workspaceRoot, "test-verification.ts"),
          `const fs = require("node:fs"); fs.writeFileSync(${JSON.stringify(marker)}, "ran");\n`,
          "utf8"
        );

        const controller = new AbortController();
        controller.abort();

        await assert.rejects(
          () =>
            executeControlledCommand({
              executable: "node",
              args: ["test-verification.ts"],
              workspaceRoot,
              signal: controller.signal,
            }),
          (err: unknown) =>
            err instanceof ProcessExecutionError &&
            err.message.includes("aborted before start") &&
            err.exitCode === null
        );

        assert.strictEqual(fs.existsSync(marker), false, "child must not have spawned");
        assert.strictEqual(
          getEventListeners(controller.signal, "abort").length,
          0,
          "no abort listeners left on signal"
        );
      }
    );

    // 2. Abort during child execution rejects and never resolves exitCode 0
    await runTest(
      "executeControlledCommand rejects with ProcessExecutionError on mid-run AbortSignal and cleans up listener",
      async () => {
        const startedMarker = path.join(workspaceRoot, "started.marker");
        fs.writeFileSync(
          path.join(workspaceRoot, "test-verification.ts"),
          `const fs = require("node:fs");\nfs.writeFileSync(${JSON.stringify(startedMarker)}, "1");\nsetTimeout(() => {}, 10000);\n`,
          "utf8"
        );

        const controller = new AbortController();
        const promise = executeControlledCommand({
          executable: "node",
          args: ["test-verification.ts"],
          workspaceRoot,
          timeoutMs: 10000,
          signal: controller.signal,
        });

        await waitForFile(startedMarker);
        assert.strictEqual(
          getEventListeners(controller.signal, "abort").length,
          1,
          "abort listener is attached while child is running"
        );

        controller.abort();

        await assert.rejects(
          () => promise,
          (err: unknown) =>
            err instanceof ProcessExecutionError &&
            err.message.includes("aborted") &&
            err.exitCode !== 0
        );

        assert.strictEqual(
          getEventListeners(controller.signal, "abort").length,
          0,
          "abort listener is removed after child closes"
        );
      }
    );

    // 3. Abort listener removed on normal exit and setup/validation failure
    await runTest(
      "executeControlledCommand removes AbortSignal listener on normal exit and setup/validation failure",
      async () => {
        fs.writeFileSync(
          path.join(workspaceRoot, "test-verification.ts"),
          `console.log("ok");\n`,
          "utf8"
        );
        const controller = new AbortController();

        const okRes = await executeControlledCommand({
          executable: "node",
          args: ["test-verification.ts"],
          workspaceRoot,
          signal: controller.signal,
        });
        assert.strictEqual(okRes.exitCode, 0);
        assert.strictEqual(
          getEventListeners(controller.signal, "abort").length,
          0,
          "abort listener removed after normal exit"
        );

        await assert.rejects(
          () =>
            executeControlledCommand({
              executable: "rm",
              args: ["-rf", "."],
              workspaceRoot,
              signal: controller.signal,
            }),
          (err: unknown) => err instanceof SecurityBoundaryError
        );
        assert.strictEqual(
          getEventListeners(controller.signal, "abort").length,
          0,
          "abort listener not leaked on validation/setup failure"
        );
      }
    );

    // 4. Timeout retains existing ProcessExecutionError behavior
    await runTest(
      "executeControlledCommand timeout retains ProcessExecutionError and cleans up AbortSignal listener",
      async () => {
        fs.writeFileSync(
          path.join(workspaceRoot, "test-verification.ts"),
          `setTimeout(() => {}, 10000);\n`,
          "utf8"
        );

        const controller = new AbortController();
        await assert.rejects(
          () =>
            executeControlledCommand({
              executable: "node",
              args: ["test-verification.ts"],
              workspaceRoot,
              timeoutMs: 150,
              signal: controller.signal,
            }),
          (err: unknown) =>
            err instanceof ProcessExecutionError && err.message.includes("timed out after 150ms")
        );

        assert.strictEqual(
          getEventListeners(controller.signal, "abort").length,
          0,
          "abort listener removed after timeout"
        );
      }
    );

    // 5. PRAGMA busy_timeout = 5000 tolerates brief concurrent SQLite write contention
    await runTest(
      "initDatabase configures PRAGMA busy_timeout = 5000 and tolerates brief concurrent write contention",
      async () => {
        const dbPath = path.join(tempDir, "busy-test.db");
        const dbCtx = initDatabase(dbPath);
        try {
          const timeoutRow = dbCtx.sqlite.prepare("PRAGMA busy_timeout;").get() as Record<
            string,
            unknown
          >;
          assert.strictEqual(
            Number(Object.values(timeoutRow)[0]),
            5000,
            "PRAGMA busy_timeout must be 5000"
          );

          // Hold a brief write lock (~120ms) in a worker thread while main connection writes
          const workerReady = new Promise<void>((resolveReady, rejectReady) => {
            const worker = new Worker(
              `
              const { parentPort, workerData } = require("node:worker_threads");
              const { DatabaseSync } = require("node:sqlite");
              const conn = new DatabaseSync(workerData.dbPath);
              conn.exec("BEGIN IMMEDIATE TRANSACTION;");
              conn
                .prepare("INSERT INTO missions (id, title, objective, status, created_at) VALUES (?, ?, ?, 'DRAFT', ?)")
                .run("m_lock_1", "Lock Holder", "Hold brief write lock", new Date().toISOString());
              parentPort.postMessage("locked");
              setTimeout(() => {
                conn.exec("COMMIT;");
                conn.close();
                parentPort.postMessage("committed");
              }, 120);
              `,
              { eval: true, workerData: { dbPath } }
            );
            worker.on("message", (msg) => {
              if (msg === "locked") resolveReady();
            });
            worker.on("error", rejectReady);
          });

          await workerReady;

          // Main connection waits via busy_timeout = 5000 instead of throwing SQLITE_BUSY immediately
          dbCtx.sqlite.exec("BEGIN IMMEDIATE TRANSACTION;");
          dbCtx.sqlite
            .prepare(
              "INSERT INTO missions (id, title, objective, status, created_at) VALUES (?, ?, ?, 'DRAFT', ?)"
            )
            .run("m_waiter_2", "Contending Writer", "Wait cleanly for lock", new Date().toISOString());
          dbCtx.sqlite.exec("COMMIT;");

          const countRow = dbCtx.sqlite
            .prepare("SELECT COUNT(*) AS cnt FROM missions")
            .get() as { cnt: number };
          assert.strictEqual(countRow.cnt, 2, "both concurrent writes committed cleanly");
        } finally {
          dbCtx.close();
        }
      }
    );

    console.log(`\nStage 5.7 Increment 1 Results: ${passed}/${total} tests passed\n`);
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

runStage57Inc1Tests().catch((err) => {
  console.error("Stage 5.7 Increment 1 test suite failed:", err);
  process.exit(1);
});
