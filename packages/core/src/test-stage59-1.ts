import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildServer } from "./index.js";
import { computePlanHash } from "./execution/plan-hash.js";
import {
  CreateArtifactInputSchema,
  computeArtifactContentHash,
  verifyArtifactIntegrity,
} from "./execution/artifacts.js";
import { MockLlmProvider } from "./llm/index.js";

async function runStage591Tests() {
  console.log("\n=======================================================");
  console.log("  CHIEF Milestone 4 — Stage 5.9.1 Tests");
  console.log("  Structured Artifacts and Provenance");
  console.log("=======================================================\n");

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "chief-stage59-1-"));
  const testAuthToken = "test_auth_token_stage59_1_secure_32ch";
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
    try {
      await fn();
      console.log(`  [PASS] ${name}`);
      passed++;
    } catch (err: any) {
      console.error(`  [FAIL] ${name}`);
      console.error(`         ${err?.stack || err}`);
      process.exitCode = 1;
    }
  }

  try {
    // 1. Schema validation & mission/task association & content hash integrity
    await runTest(
      "Artifact schema validation, mission/task association, hash integrity, and secret redaction",
      async () => {
        const subDir = path.join(tempDir, "schema-integrity");
        const ws = path.join(subDir, "ws");
        fs.mkdirSync(ws, { recursive: true });
        const dbPath = path.join(subDir, "schema-integrity.db");

        const inst = await buildServer({
          dbPath,
          workspaceRoots: [ws],
          authToken: testAuthToken,
          dataDir: subDir,
        });

        try {
          // Schema validation rejects invalid inputs
          const invalidParse = CreateArtifactInputSchema.safeParse({
            missionId: "",
            taskId: "t1",
            producingRole: "engineer",
            producingTool: "write_file",
            artifactType: "file",
            summary: "",
          });
          assert.equal(invalidParse.success, false, "Empty missionId/summary must fail Zod validation");

          const m1 = await inst.missionManager.createMissionWithPlan({
            title: "Artifact Mission 1",
            objective: "Test artifact integrity",
            summary: "Mission 1",
            tasks: [
              {
                id: "t_m1",
                title: "Task M1",
                description: "Produce artifact",
                agentRole: "engineer",
                dependencies: [],
                expectedOutput: "Artifact",
              },
              {
                id: "t_rev1",
                title: "Review M1",
                description: "Verify artifact",
                agentRole: "reviewer",
                dependencies: ["t_m1"],
                expectedOutput: "Verified",
              },
            ],
          });

          await inst.missionManager.createMissionWithPlan({
            title: "Artifact Mission 2",
            objective: "Cross-mission isolation",
            summary: "Mission 2",
            tasks: [
              {
                id: "t_m2",
                title: "Task M2",
                description: "Other mission task",
                agentRole: "engineer",
                dependencies: [],
                expectedOutput: "Artifact 2",
              },
            ],
          });

          const store = inst.executionEngine.getArtifactStore();

          // Cross-mission task association must fail
          assert.throws(
            () =>
              store.recordArtifact({
                missionId: m1.id,
                taskId: "t_m2",
                producingRole: "engineer",
                producingTool: "write_file",
                artifactType: "file",
                content: "hello",
                summary: "cross-mission",
              }),
            /Artifact mission mismatch/
          );

          // Missing task must fail
          assert.throws(
            () =>
              store.recordArtifact({
                missionId: m1.id,
                taskId: "nonexistent_task",
                producingRole: "engineer",
                producingTool: "write_file",
                artifactType: "file",
                content: "hello",
                summary: "missing task",
              }),
            /does not exist/
          );

          // Secret redaction + initial UNVERIFIED status + hash verification
          const recorded = store.recordArtifact({
            missionId: m1.id,
            taskId: "t_m1",
            producingRole: "engineer",
            producingTool: "write_file",
            artifactType: "file",
            filePath: "src/app.ts",
            content: "const key = 'sk-secretvalue1234567890abcdef';\nconst bearer = 'Bearer super_secret_token_999';",
            summary: "Updated src/app.ts with token ghp_123456789012345678901234567890123456",
            idempotencyKey: "m1:t_m1:write:1",
          });

          assert.equal(recorded.verificationStatus, "UNVERIFIED");
          assert.ok(!recorded.content?.includes("sk-secretvalue1234567890abcdef"), "OpenAI-style secret must be redacted");
          assert.ok(!recorded.content?.includes("super_secret_token_999"), "Bearer secret must be redacted");
          assert.ok(!recorded.summary.includes("ghp_123456789012345678901234567890123456"), "GitHub token must be redacted");
          assert.equal(verifyArtifactIntegrity(recorded), true);

          // Duplicate idempotencyKey returns existing artifact without duplicating
          const duplicate = store.recordArtifact({
            missionId: m1.id,
            taskId: "t_m1",
            producingRole: "engineer",
            producingTool: "write_file",
            artifactType: "file",
            filePath: "src/app.ts",
            content: "different content should not overwrite",
            summary: "duplicate",
            idempotencyKey: "m1:t_m1:write:1",
          });
          assert.equal(duplicate.artifactId, recorded.artifactId);
          assert.equal(store.listTaskArtifacts("t_m1").length, 1);

          // Tamper detection
          const tampered = { ...recorded, content: "tampered content" };
          assert.equal(verifyArtifactIntegrity(tampered), false);

          // No self-certification: producer task cannot verify its own artifact
          assert.throws(
            () =>
              store.verifyArtifact({
                artifactId: recorded.artifactId,
                verifierTaskId: "t_m1",
                verifierRole: "reviewer",
                status: "VERIFIED",
                evidenceRef: "self-check",
              }),
            /Self-certification prohibited/
          );

          // Non-reviewer role cannot verify artifact
          assert.throws(
            () =>
              store.verifyArtifact({
                artifactId: recorded.artifactId,
                verifierTaskId: "t_rev1",
                verifierRole: "engineer",
                status: "VERIFIED",
                evidenceRef: "wrong-role",
              }),
            /requires 'reviewer' role/
          );

          // Independent reviewer task CAN verify artifact
          const verified = store.verifyArtifact({
            artifactId: recorded.artifactId,
            verifierTaskId: "t_rev1",
            verifierRole: "reviewer",
            status: "VERIFIED",
            evidenceRef: "audit_test_evidence_1",
          });
          assert.equal(verified.verificationStatus, "VERIFIED");
          assert.equal(verified.evidenceRef, "audit_test_evidence_1");
          assert.equal(verifyArtifactIntegrity(verified), true);
        } finally {
          await inst.server.close();
        }
      }
    );

    // 2. Specialist DAG handoffs, HTTP GET /api/missions/:id/artifacts, and restart durability
    await runTest(
      "Specialist DAG persists artifacts, passes provenance to downstream tasks, exposes HTTP API, and survives restart",
      async () => {
        const subDir = path.join(tempDir, "dag-artifacts");
        const ws = path.join(subDir, "ws");
        fs.mkdirSync(ws, { recursive: true });
        fs.writeFileSync(path.join(ws, "input.txt"), "seed=alpha\n", "utf8");
        const dbPath = path.join(subDir, "dag-artifacts.db");

        const mockLlm = new MockLlmProvider();
        // t_res: read_file -> complete
        mockLlm.queueResponse(
          JSON.stringify({
            type: "tool_call",
            tool: "read_file",
            params: { path: "input.txt" },
            reasoning: "Read input.txt",
          })
        );
        mockLlm.queueResponse(
          JSON.stringify({
            type: "complete",
            outputSummary: "Researched input.txt containing seed=alpha",
          })
        );
        // t_eng: write_file (triggers WAITING_APPROVAL)
        mockLlm.queueResponse(
          JSON.stringify({
            type: "tool_call",
            tool: "write_file",
            params: { path: "out.txt", content: "generated=alpha\n" },
            reasoning: "Write out.txt",
          })
        );

        const inst = await buildServer({
          dbPath,
          workspaceRoots: [ws],
          authToken: testAuthToken,
          llmProvider: mockLlm,
          dataDir: subDir,
        });

        let missionId = "";
        try {
          inst.workspaceRegistry.grantVerificationTrust(ws, "human_test_operator");

          const mission = await inst.missionManager.createMissionWithPlan({
            title: "Artifact Handoff DAG",
            objective: "Research input.txt, write out.txt, review diff",
            summary: "DAG artifact handoff",
            tasks: [
              {
                id: "t_res",
                title: "Research input",
                description: "Read input.txt",
                agentRole: "researcher",
                dependencies: [],
                expectedOutput: "Research summary",
              },
              {
                id: "t_eng",
                title: "Write output",
                description: "Write out.txt",
                agentRole: "engineer",
                dependencies: ["t_res"],
                expectedOutput: "out.txt written",
              },
              {
                id: "t_rev",
                title: "Review output",
                description: "Inspect diff",
                agentRole: "reviewer",
                dependencies: ["t_eng"],
                expectedOutput: "Diff reviewed",
              },
            ],
          });
          missionId = mission.id;

          const planHash = computePlanHash(mission);
          await inst.missionManager.approveMissionPlan({
            missionId: mission.id,
            workspaceRoot: ws,
            executionScope: "full_execution",
            approvedBy: "human_test_operator",
            credentialSessionRef: "cred_59_1",
            workspaceRegistry: inst.workspaceRegistry,
            expectedPlanHash: planHash,
          });

          // Execute -> pauses for write_file approval on t_eng
          const paused = await inst.executionEngine.executeMission({
            missionId: mission.id,
            operatorSubject: "human_test_operator",
            credentialSessionRef: "cred_59_1",
          });
          assert.equal(paused.status, "WAITING_APPROVAL");

          const pendingApprovals = await inst.executionEngine
            .getApprovalEngine()
            .listPending("t_eng");
          assert.equal(pendingApprovals.length, 1);

          await inst.executionEngine.getApprovalEngine().respond({
            approvalId: pendingApprovals[0].id,
            decision: "APPROVED",
            expectedPayload: pendingApprovals[0].payload,
          });

          // Queue post-approval engineer completion + reviewer read_file -> complete
          mockLlm.queueResponse(
            JSON.stringify({
              type: "complete",
              outputSummary: "Wrote out.txt with generated=alpha",
            })
          );
          mockLlm.queueResponse(
            JSON.stringify({
              type: "tool_call",
              tool: "read_file",
              params: { path: "out.txt" },
              reasoning: "Verify out.txt",
            })
          );
          mockLlm.queueResponse(
            JSON.stringify({
              type: "complete",
              outputSummary: "Reviewed out.txt contents",
            })
          );

          const finished = await inst.executionEngine.executeMission({
            missionId: mission.id,
            operatorSubject: "human_test_operator",
            credentialSessionRef: "cred_59_1",
          });
          assert.equal(finished.status, "COMPLETED");

          const recordedCalls = mockLlm.getRecordedCalls();
          // Call index 2 is t_eng initial prompt; call index 4 is t_rev initial prompt
          const engPrompt = recordedCalls[2].messages[0].content;
          const revPrompt = recordedCalls[4].messages[0].content;

          assert.ok(
            engPrompt.includes("UPSTREAM ARTIFACTS (PROVENANCE):"),
            "Engineer prompt must include UPSTREAM ARTIFACTS section"
          );
          assert.ok(
            engPrompt.includes("producer=researcher/read_file"),
            "Engineer prompt must include researcher provenance"
          );
          assert.ok(
            revPrompt.includes("producer=engineer/write_file") &&
              revPrompt.includes("path=out.txt"),
            "Reviewer prompt must include engineer file artifact provenance"
          );

          // Verify HTTP GET /api/missions/:id/artifacts
          const res = await inst.server.inject({
            method: "GET",
            url: `/api/missions/${mission.id}/artifacts`,
            headers: { authorization: `Bearer ${testAuthToken}` },
          });
          assert.equal(res.statusCode, 200);
          const body = JSON.parse(res.body);
          assert.equal(body.missionId, mission.id);
          assert.ok(Array.isArray(body.artifacts));
          assert.ok(
            body.artifacts.some((a: any) => a.taskId === "t_eng" && a.artifactType === "file"),
            "HTTP artifacts endpoint must return file artifact"
          );
          assert.ok(
            body.artifacts.some((a: any) => a.taskId === "t_rev" && a.artifactType === "report"),
            "HTTP artifacts endpoint must return reviewer report artifact"
          );
        } finally {
          await inst.server.close();
        }

        // Restart durability: reopen server against same dbPath and verify artifacts & hashes intact
        const reopened = await buildServer({
          dbPath,
          workspaceRoots: [ws],
          authToken: testAuthToken,
          dataDir: subDir,
        });
        try {
          const persistedArtifacts = reopened.executionEngine
            .getArtifactStore()
            .listMissionArtifacts(missionId);
          assert.ok(persistedArtifacts.length >= 4);
          for (const art of persistedArtifacts) {
            assert.equal(
              verifyArtifactIntegrity(art),
              true,
              `Artifact ${art.artifactId} must pass integrity check after restart`
            );
          }
        } finally {
          await reopened.server.close();
        }
      }
    );

    // 3. Deterministic taskActions & no-LLM compatibility + retryTask supersedes artifacts
    await runTest(
      "Deterministic taskActions compatibility holds and retryTask supersedes prior task artifacts",
      async () => {
        const subDir = path.join(tempDir, "compat-retry");
        const ws = path.join(subDir, "ws");
        fs.mkdirSync(ws, { recursive: true });
        fs.writeFileSync(path.join(ws, "readme.txt"), "hello\n", "utf8");
        const dbPath = path.join(subDir, "compat-retry.db");

        const inst = await buildServer({
          dbPath,
          workspaceRoots: [ws],
          authToken: testAuthToken,
          dataDir: subDir,
        });

        try {
          inst.workspaceRegistry.grantVerificationTrust(ws, "human_test_operator");

          const mission = await inst.missionManager.createMissionWithPlan({
            title: "TaskActions & Retry Artifacts",
            objective: "Read readme with taskActions",
            summary: "Compat test",
            tasks: [
              {
                id: "t1",
                title: "Read readme",
                description: "Read readme.txt",
                agentRole: "researcher",
                dependencies: [],
                expectedOutput: "Readme contents",
              },
            ],
          });

          const planHash = computePlanHash(mission);
          await inst.missionManager.approveMissionPlan({
            missionId: mission.id,
            workspaceRoot: ws,
            executionScope: "read_only",
            approvedBy: "human_test_operator",
            credentialSessionRef: "cred_59_compat",
            workspaceRegistry: inst.workspaceRegistry,
            expectedPlanHash: planHash,
          });

          const doneMission = await inst.executionEngine.executeMission({
            missionId: mission.id,
            operatorSubject: "human_test_operator",
            credentialSessionRef: "cred_59_compat",
            taskActions: {
              t1: { tool: "read_file", params: { path: "readme.txt" } },
            },
          });
          assert.equal(doneMission.status, "COMPLETED");

          const t1Arts = inst.executionEngine.getArtifactStore().listTaskArtifacts("t1");
          assert.equal(t1Arts.length, 1);
          assert.equal(t1Arts[0].artifactType, "report");
          assert.equal(verifyArtifactIntegrity(t1Arts[0]), true);

          // Test retryTask superseding prior artifacts inside retry transaction
          const mSup = await inst.missionManager.createMissionWithPlan({
            title: "Retry Supersede Test",
            objective: "Supersede old artifacts on retry",
            summary: "Retry supersede",
            tasks: [
              {
                id: "ts_1",
                title: "Fail after artifact",
                description: "Test retry supersede",
                agentRole: "engineer",
                dependencies: [],
                expectedOutput: "Artifact",
              },
            ],
          });
          inst.executionEngine.getArtifactStore().recordArtifact({
            missionId: mSup.id,
            taskId: "ts_1",
            producingRole: "engineer",
            producingTool: "write_file",
            artifactType: "file",
            filePath: "a.txt",
            content: "old-attempt",
            summary: "Old attempt artifact",
          });
          await inst.missionManager.approveMissionPlan({
            missionId: mSup.id,
            workspaceRoot: ws,
            executionScope: "read_only",
            approvedBy: "human_test_operator",
            credentialSessionRef: "cred_59_sup",
            workspaceRegistry: inst.workspaceRegistry,
            expectedPlanHash: computePlanHash(mSup),
          });
          await inst.missionManager.transitionMissionStatus(mSup.id, "EXECUTING");
          await inst.missionManager.transitionTaskStatus("ts_1", "IN_PROGRESS");
          await inst.missionManager.transitionTaskStatus("ts_1", "FAILED", undefined, "Simulated failure");
          await inst.missionManager.transitionMissionStatus(mSup.id, "FAILED", "Simulated failure");
          await inst.executionEngine.retryTask("ts_1", { confirmed: true }, "human_test_operator");

          const activeAfterRetry = inst.executionEngine
            .getArtifactStore()
            .listTaskArtifacts("ts_1", { includeSuperseded: false });
          const allAfterRetry = inst.executionEngine
            .getArtifactStore()
            .listTaskArtifacts("ts_1", { includeSuperseded: true });
          assert.equal(activeAfterRetry.length, 0, "Retried task prior artifacts must be superseded");
          assert.equal(allAfterRetry.length, 1);
          assert.equal(allAfterRetry[0].superseded, true);
        } finally {
          await inst.server.close();
        }
      }
    );

    // 4. Tampered upstream artifact fails closed during SpecialistRunner DAG execution
    await runTest(
      "Tampered upstream artifact in SQLite fails closed before downstream specialist runs",
      async () => {
        const subDir = path.join(tempDir, "tamper-dag");
        const ws = path.join(subDir, "ws");
        fs.mkdirSync(ws, { recursive: true });
        fs.writeFileSync(path.join(ws, "seed.txt"), "ok\n", "utf8");
        const dbPath = path.join(subDir, "tamper-dag.db");

        const mockLlm = new MockLlmProvider();
        mockLlm.queueResponse(
          JSON.stringify({
            type: "complete",
            outputSummary: "Should not run",
          })
        );

        const inst = await buildServer({
          dbPath,
          workspaceRoots: [ws],
          authToken: testAuthToken,
          llmProvider: mockLlm,
          dataDir: subDir,
        });

        try {
          inst.workspaceRegistry.grantVerificationTrust(ws, "human_test_operator");
          const mission = await inst.missionManager.createMissionWithPlan({
            title: "Tamper Fail-Closed DAG",
            objective: "Verify upstream tamper halts downstream",
            summary: "Tamper guard",
            tasks: [
              {
                id: "t_up",
                title: "Upstream",
                description: "Read seed",
                agentRole: "researcher",
                dependencies: [],
                expectedOutput: "Seed",
              },
              {
                id: "t_down",
                title: "Downstream",
                description: "Consume seed",
                agentRole: "reviewer",
                dependencies: ["t_up"],
                expectedOutput: "Done",
              },
            ],
          });

          const planHash = computePlanHash(mission);
          await inst.missionManager.approveMissionPlan({
            missionId: mission.id,
            workspaceRoot: ws,
            executionScope: "read_only",
            approvedBy: "human_test_operator",
            credentialSessionRef: "cred_59_tamper",
            workspaceRegistry: inst.workspaceRegistry,
            expectedPlanHash: planHash,
          });

          inst.executionEngine.getArtifactStore().recordArtifact({
            missionId: mission.id,
            taskId: "t_up",
            producingRole: "researcher",
            producingTool: "read_file",
            artifactType: "report",
            content: "authentic upstream output",
            summary: "Authentic",
          });
          await inst.missionManager.transitionMissionStatus(mission.id, "EXECUTING");
          await inst.missionManager.transitionTaskStatus("t_up", "IN_PROGRESS");
          await inst.missionManager.transitionTaskStatus("t_up", "VERIFYING");
          await inst.missionManager.transitionTaskStatus("t_up", "DONE", "Authentic");

          const arts = inst.executionEngine.getArtifactStore().listTaskArtifacts("t_up");
          inst.dbCtx.sqlite
            .prepare("UPDATE artifacts SET content = ? WHERE id = ?")
            .run("tampered upstream output", arts[0].artifactId);

          const result = await inst.executionEngine.executeMission({
            missionId: mission.id,
            operatorSubject: "human_test_operator",
            credentialSessionRef: "cred_59_tamper",
          });
          assert.equal(result.status, "FAILED");
          const downTask = result.tasks.find((t) => t.id === "t_down");
          assert.equal(downTask?.status, "FAILED");
          assert.ok(
            downTask?.errorMessage?.includes("failed content hash integrity verification"),
            `Expected integrity verification error, got: ${downTask?.errorMessage}`
          );
          assert.equal(
            mockLlm.getRecordedCalls().length,
            0,
            "Downstream LLM must not be called when upstream artifact integrity fails"
          );
        } finally {
          await inst.server.close();
        }
      }
    );
  } finally {
    if (prevAuthMode === undefined) delete process.env.CHIEF_AUTH_MODE;
    else process.env.CHIEF_AUTH_MODE = prevAuthMode;
    if (prevNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = prevNodeEnv;
    if (prevOperatorSubject === undefined) delete process.env.CHIEF_OPERATOR_SUBJECT;
    else process.env.CHIEF_OPERATOR_SUBJECT = prevOperatorSubject;

    fs.rmSync(tempDir, { recursive: true, force: true });
  }

  console.log(`\nStage 5.9.1 Results: ${passed}/${total} tests passed.`);
  if (passed !== total) {
    process.exit(1);
  }
}

runStage591Tests().catch((err) => {
  console.error("Unhandled Stage 5.9.1 test error:", err);
  process.exit(1);
});
