import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildServer } from "./index.js";
import { computePlanHash } from "./execution/plan-hash.js";
import { ExecutionEngine } from "./execution/engine.js";
import { MAX_SPECIALIST_STEPS, SpecialistRunner } from "./execution/specialist.js";
import { MockLlmProvider } from "./llm/index.js";

async function runStage58Inc1Tests() {
  console.log("\n=======================================================");
  console.log("  CHIEF Milestone 4 — Stage 5.8 Increment 1 Tests");
  console.log("  Bounded Specialist Execution Runtime");
  console.log("=======================================================\n");

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "chief-stage58-inc1-"));
  const testAuthToken = "test_auth_token_stage58_inc1_secure_32c";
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
    // 1. Multi-step specialist DAG (researcher -> engineer -> reviewer) with upstream context
    //    and WAITING_APPROVAL exact-payload resumption
    await runTest(
      "Multi-step specialist DAG executes governed tools, passes upstream context, and resumes WAITING_APPROVAL exact payload",
      async () => {
        const subDir = path.join(tempDir, "dag-e2e");
        const ws = path.join(subDir, "ws");
        fs.mkdirSync(ws, { recursive: true });
        fs.writeFileSync(path.join(ws, "notes.txt"), "upstream-secret-marker=ok\n", "utf8");
        const dbPath = path.join(subDir, "dag-e2e.db");

        const mockLlm = new MockLlmProvider();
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
            title: "Specialist Multi-Step DAG",
            objective: "Read notes.txt, write result.txt, and verify result.txt",
            summary: "Three-stage specialist workflow",
            tasks: [
              {
                id: "t_res",
                title: "Research notes",
                description: "Inspect workspace and read notes.txt",
                agentRole: "researcher",
                dependencies: [],
                expectedOutput: "Summary of notes.txt",
              },
              {
                id: "t_eng",
                title: "Write result",
                description: "Write result.txt based on research",
                agentRole: "engineer",
                dependencies: ["t_res"],
                expectedOutput: "result.txt written",
              },
              {
                id: "t_rev",
                title: "Review output",
                description: "Read result.txt to verify",
                agentRole: "reviewer",
                dependencies: ["t_eng"],
                expectedOutput: "Verification report",
              },
            ],
          });

          const planHash = computePlanHash(mission);
          await inst.missionManager.approveMissionPlan({
            missionId: mission.id,
            workspaceRoot: ws,
            executionScope: "full_execution",
            approvedBy: "human_test_operator",
            credentialSessionRef: "cred_58_1",
            workspaceRegistry: inst.workspaceRegistry,
            expectedPlanHash: planHash,
          });

          // Researcher: step 1 list_directory, step 2 read_file, step 3 complete
          mockLlm.queueResponse(
            JSON.stringify({ type: "tool_call", tool: "list_directory", params: { path: "." } })
          );
          mockLlm.queueResponse(
            JSON.stringify({ type: "tool_call", tool: "read_file", params: { path: "notes.txt" } })
          );
          mockLlm.queueResponse(
            JSON.stringify({
              type: "complete",
              outputSummary: "Found notes.txt with upstream-secret-marker=ok",
            })
          );

          // Engineer: step 1 write_file (triggers WAITING_APPROVAL)
          mockLlm.queueResponse(
            JSON.stringify({
              type: "tool_call",
              tool: "write_file",
              params: { path: "result.txt", content: "verified-write\n" },
            })
          );

          const paused = await inst.executionEngine.executeMission({
            missionId: mission.id,
            operatorSubject: "human_test_operator",
            credentialSessionRef: "cred_58_1",
          });

          assert.strictEqual(paused.status, "WAITING_APPROVAL");
          assert.strictEqual(paused.tasks.find((t) => t.id === "t_res")?.status, "DONE");
          assert.strictEqual(
            paused.tasks.find((t) => t.id === "t_eng")?.status,
            "WAITING_APPROVAL"
          );

          // Verify engineer prompt received researcher's upstream DONE summary
          const callsBeforePause = mockLlm.getRecordedCalls();
          assert.strictEqual(callsBeforePause.length, 4);
          const engPrompt = callsBeforePause[3].messages[0].content;
          assert.ok(
            engPrompt.includes("Found notes.txt with upstream-secret-marker=ok"),
            "engineer received upstream researcher outputSummary"
          );

          // Approve micro-approval; on resume, engineer must execute the exact persisted write_file
          // WITHOUT calling LLM to regenerate it, then call LLM for post-approval completion
          const pendingApprovals = await inst.executionEngine
            .getApprovalEngine()
            .listPending("t_eng");
          assert.strictEqual(pendingApprovals.length, 1);
          await inst.executionEngine.getApprovalEngine().respond({
            approvalId: pendingApprovals[0].id,
            decision: "APPROVED",
            expectedPayload: pendingApprovals[0].payload,
          });

          // Queue post-approval completion for engineer + reviewer steps
          mockLlm.queueResponse(
            JSON.stringify({
              type: "complete",
              outputSummary: "Wrote result.txt after human approval",
            })
          );
          mockLlm.queueResponse(
            JSON.stringify({ type: "tool_call", tool: "read_file", params: { path: "result.txt" } })
          );
          mockLlm.queueResponse(
            JSON.stringify({
              type: "complete",
              outputSummary: "Verified result.txt contains verified-write",
            })
          );

          const finished = await inst.executionEngine.executeMission({
            missionId: mission.id,
            operatorSubject: "human_test_operator",
            credentialSessionRef: "cred_58_1",
          });

          assert.strictEqual(finished.status, "COMPLETED");
          assert.ok(finished.tasks.every((t) => t.status === "DONE"));
          assert.strictEqual(
            fs.readFileSync(path.join(ws, "result.txt"), "utf8"),
            "verified-write\n"
          );

          // Verify reviewer prompt received engineer's upstream summary
          const allCalls = mockLlm.getRecordedCalls();
          assert.strictEqual(allCalls.length, 7);
          const revPrompt = allCalls[5].messages[0].content;
          assert.ok(
            revPrompt.includes("Wrote result.txt after human approval"),
            "reviewer received upstream engineer outputSummary"
          );
        } finally {
          await inst.server.close();
        }
      }
    );

    // 2. Schema validation fails closed on invalid tool parameters without invoking invokeTool
    await runTest(
      "Invalid tool parameters from model fail closed before invokeTool",
      async () => {
        const subDir = path.join(tempDir, "invalid-params");
        const ws = path.join(subDir, "ws");
        fs.mkdirSync(ws, { recursive: true });
        const dbPath = path.join(subDir, "invalid-params.db");

        const mockLlm = new MockLlmProvider();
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
            title: "Invalid Params Test",
            objective: "Ensure invalid tool params fail closed",
            summary: "Single task",
            tasks: [
              {
                id: "t_bad",
                title: "Bad tool call",
                description: "Model returns missing content param",
                agentRole: "engineer",
                dependencies: [],
                expectedOutput: "Failure",
              },
            ],
          });
          await inst.missionManager.approveMissionPlan({
            missionId: mission.id,
            workspaceRoot: ws,
            executionScope: "full_execution",
            approvedBy: "human_test_operator",
            credentialSessionRef: "cred_58_2",
            workspaceRegistry: inst.workspaceRegistry,
            expectedPlanHash: computePlanHash(mission),
          });

          // write_file missing required 'content'
          mockLlm.queueResponse(
            JSON.stringify({
              type: "tool_call",
              tool: "write_file",
              params: { path: "bad.txt" },
            })
          );

          const failed = await inst.executionEngine.executeMission({
            missionId: mission.id,
            operatorSubject: "human_test_operator",
            credentialSessionRef: "cred_58_2",
          });

          assert.strictEqual(failed.status, "FAILED");
          assert.strictEqual(failed.tasks[0].status, "FAILED");
          assert.ok(failed.tasks[0].errorMessage?.includes("Invalid parameters for tool 'write_file'"));
          assert.strictEqual(fs.existsSync(path.join(ws, "bad.txt")), false);
        } finally {
          await inst.server.close();
        }
      }
    );

    // 3. 8-step budget enforcement
    await runTest(
      "Specialist enforces MAX_SPECIALIST_STEPS (8) budget and fails closed on exhaustion",
      async () => {
        const subDir = path.join(tempDir, "budget");
        const ws = path.join(subDir, "ws");
        fs.mkdirSync(ws, { recursive: true });
        const dbPath = path.join(subDir, "budget.db");

        const mockLlm = new MockLlmProvider();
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
            title: "Budget Exhaustion Test",
            objective: "Verify 8-step limit",
            summary: "Single researcher task",
            tasks: [
              {
                id: "t_loop",
                title: "Looping task",
                description: "Never completes within budget",
                agentRole: "researcher",
                dependencies: [],
                expectedOutput: "Failure",
              },
            ],
          });
          await inst.missionManager.approveMissionPlan({
            missionId: mission.id,
            workspaceRoot: ws,
            executionScope: "read_only",
            approvedBy: "human_test_operator",
            credentialSessionRef: "cred_58_3",
            workspaceRegistry: inst.workspaceRegistry,
            expectedPlanHash: computePlanHash(mission),
          });

          for (let i = 0; i < MAX_SPECIALIST_STEPS + 2; i++) {
            mockLlm.queueResponse(
              JSON.stringify({ type: "tool_call", tool: "list_directory", params: { path: "." } })
            );
          }

          const failed = await inst.executionEngine.executeMission({
            missionId: mission.id,
            operatorSubject: "human_test_operator",
            credentialSessionRef: "cred_58_3",
          });

          assert.strictEqual(failed.status, "FAILED");
          assert.strictEqual(failed.tasks[0].status, "FAILED");
          assert.ok(failed.tasks[0].errorMessage?.includes("maximum step budget (8 steps)"));
          assert.strictEqual(mockLlm.getRecordedCalls().length, MAX_SPECIALIST_STEPS);
        } finally {
          await inst.server.close();
        }
      }
    );

    // 4. Lease fencing & AbortSignal checked between specialist steps
    await runTest(
      "Lease fencing loss between specialist steps aborts execution before next step",
      async () => {
        const subDir = path.join(tempDir, "fencing");
        const ws = path.join(subDir, "ws");
        fs.mkdirSync(ws, { recursive: true });
        const dbPath = path.join(subDir, "fencing.db");

        const mockLlm = new MockLlmProvider();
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
            title: "Fencing Between Steps",
            objective: "Verify lease fencing aborts step 2",
            summary: "Single researcher task",
            tasks: [
              {
                id: "t_fence",
                title: "Fenced task",
                description: "Checks lease before step 2",
                agentRole: "researcher",
                dependencies: [],
                expectedOutput: "Aborted",
              },
            ],
          });
          await inst.missionManager.approveMissionPlan({
            missionId: mission.id,
            workspaceRoot: ws,
            executionScope: "read_only",
            approvedBy: "human_test_operator",
            credentialSessionRef: "cred_58_4",
            workspaceRegistry: inst.workspaceRegistry,
            expectedPlanHash: computePlanHash(mission),
          });

          mockLlm.queueResponse(
            JSON.stringify({ type: "tool_call", tool: "list_directory", params: { path: "." } })
          );
          mockLlm.queueResponse(
            JSON.stringify({ type: "complete", outputSummary: "Should never reach step 2" })
          );

          // Sabotage lease token right after step 1 invokes list_directory
          const origInvoke = inst.executionEngine.invokeTool.bind(inst.executionEngine);
          inst.executionEngine.invokeTool = async (ctx) => {
            const out = await origInvoke(ctx);
            inst.dbCtx.sqlite
              .prepare("UPDATE missions SET execution_lease_token = execution_lease_token + 99 WHERE id = ?")
              .run(mission.id);
            return out;
          };

          const abortedMission = await inst.executionEngine.executeMission({
            missionId: mission.id,
            operatorSubject: "human_test_operator",
            credentialSessionRef: "cred_58_4",
          });
          assert.notStrictEqual(abortedMission.status, "COMPLETED", "fenced mission did not complete");
          assert.notStrictEqual(abortedMission.tasks[0].status, "DONE", "fenced task did not finish");
          assert.strictEqual(mockLlm.getRecordedCalls().length, 1, "stopped before step 2 model call");
        } finally {
          await inst.server.close();
        }
      }
    );

    // 5. Rejected / Expired approval cannot reuse pending invocation
    await runTest(
      "Rejected or expired approval fails closed and clears pending tool/approval state",
      async () => {
        const subDir = path.join(tempDir, "approval-fail");
        const ws = path.join(subDir, "ws");
        fs.mkdirSync(ws, { recursive: true });
        const dbPath = path.join(subDir, "approval-fail.db");

        const mockLlm = new MockLlmProvider();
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
            title: "Rejected Approval Test",
            objective: "Ensure rejected approval clears pending state",
            summary: "Single write task",
            tasks: [
              {
                id: "t_rej",
                title: "Write blocked file",
                description: "Write file",
                agentRole: "engineer",
                dependencies: [],
                expectedOutput: "Rejected",
              },
            ],
          });
          await inst.missionManager.approveMissionPlan({
            missionId: mission.id,
            workspaceRoot: ws,
            executionScope: "full_execution",
            approvedBy: "human_test_operator",
            credentialSessionRef: "cred_58_5",
            workspaceRegistry: inst.workspaceRegistry,
            expectedPlanHash: computePlanHash(mission),
          });

          mockLlm.queueResponse(
            JSON.stringify({
              type: "tool_call",
              tool: "write_file",
              params: { path: "nope.txt", content: "nope" },
            })
          );

          const paused = await inst.executionEngine.executeMission({
            missionId: mission.id,
            operatorSubject: "human_test_operator",
            credentialSessionRef: "cred_58_5",
          });
          assert.strictEqual(paused.status, "WAITING_APPROVAL");

          const [approval] = await inst.executionEngine.getApprovalEngine().listPending("t_rej");
          await inst.executionEngine.getApprovalEngine().respond({
            approvalId: approval.id,
            decision: "REJECTED",
            expectedPayload: approval.payload,
          });

          const failed = await inst.executionEngine.executeMission({
            missionId: mission.id,
            operatorSubject: "human_test_operator",
            credentialSessionRef: "cred_58_5",
          });

          assert.strictEqual(failed.status, "FAILED");
          assert.strictEqual(failed.tasks[0].status, "FAILED");
          assert.strictEqual(failed.tasks[0].currentApprovalId, undefined);
          assert.strictEqual(failed.tasks[0].currentTool, undefined);
          assert.strictEqual(fs.existsSync(path.join(ws, "nope.txt")), false);
        } finally {
          await inst.server.close();
        }
      }
    );

    // 6. Compatibility: explicit taskActions & no-LLM fallback still work without calling LLM
    await runTest(
      "Explicit taskActions override and no-LLM fallback preserve deterministic behavior",
      async () => {
        const subDir = path.join(tempDir, "compat");
        const ws = path.join(subDir, "ws");
        fs.mkdirSync(ws, { recursive: true });
        fs.writeFileSync(path.join(ws, "hello.txt"), "hi\n", "utf8");
        const dbPath = path.join(subDir, "compat.db");

        const mockLlm = new MockLlmProvider();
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
            title: "TaskActions Compat Test",
            objective: "Verify taskActions skips LLM",
            summary: "Single read task",
            tasks: [
              {
                id: "t_compat",
                title: "Read hello.txt",
                description: "Read file",
                agentRole: "researcher",
                dependencies: [],
                expectedOutput: "hi",
              },
            ],
          });
          await inst.missionManager.approveMissionPlan({
            missionId: mission.id,
            workspaceRoot: ws,
            executionScope: "read_only",
            approvedBy: "human_test_operator",
            credentialSessionRef: "cred_58_6",
            workspaceRegistry: inst.workspaceRegistry,
            expectedPlanHash: computePlanHash(mission),
          });

          const done = await inst.executionEngine.executeMission({
            missionId: mission.id,
            operatorSubject: "human_test_operator",
            credentialSessionRef: "cred_58_6",
            taskActions: {
              t_compat: { tool: "read_file", params: { path: "hello.txt" } },
            },
          });

          assert.strictEqual(done.status, "COMPLETED");
          assert.strictEqual(mockLlm.getRecordedCalls().length, 0, "taskActions bypassed LLM");

          // Verify ExecutionEngine without llmProvider still uses resolveDefaultTaskAction
          const noLlmEngine = new ExecutionEngine(inst.missionManager, inst.workspaceRegistry);
          const m2 = await inst.missionManager.createMissionWithPlan({
            title: "No-LLM Fallback Test",
            objective: "Verify fallback without LLM provider",
            summary: "Single researcher task",
            tasks: [
              {
                id: "t_fallback",
                title: "List dir",
                description: "List workspace",
                agentRole: "researcher",
                dependencies: [],
                expectedOutput: "Listing",
              },
            ],
          });
          await inst.missionManager.approveMissionPlan({
            missionId: m2.id,
            workspaceRoot: ws,
            executionScope: "read_only",
            approvedBy: "human_test_operator",
            credentialSessionRef: "cred_58_6",
            workspaceRegistry: inst.workspaceRegistry,
            expectedPlanHash: computePlanHash(m2),
          });

          const done2 = await noLlmEngine.executeMission({
            missionId: m2.id,
            operatorSubject: "human_test_operator",
            credentialSessionRef: "cred_58_6",
          });
          assert.strictEqual(done2.status, "COMPLETED");
        } finally {
          await inst.server.close();
        }
      }
    );

    // 7. Approval restart durability across full buildServer reconstruction
    await runTest(
      "Approval restart durability: WAITING_APPROVAL survives buildServer restart and resumes exact stored invocation without LLM regeneration",
      async () => {
        const subDir = path.join(tempDir, "restart-durability");
        const ws = path.join(subDir, "ws");
        fs.mkdirSync(ws, { recursive: true });
        const dbPath = path.join(subDir, "durability.db");

        const mockLlm1 = new MockLlmProvider();
        const inst1 = await buildServer({
          dbPath,
          workspaceRoots: [ws],
          authToken: testAuthToken,
          llmProvider: mockLlm1,
          dataDir: subDir,
        });

        let missionId: string;
        let approvalId: string;
        let approvalPayload: string;
        try {
          inst1.workspaceRegistry.grantVerificationTrust(ws, "human_test_operator");
          const mission = await inst1.missionManager.createMissionWithPlan({
            title: "Restart Durability Test",
            objective: "Write durable.txt across server restart",
            summary: "Single write task",
            tasks: [
              {
                id: "t_durable",
                title: "Write durable file",
                description: "Write durable.txt",
                agentRole: "engineer",
                dependencies: [],
                expectedOutput: "durable.txt written",
              },
            ],
          });
          missionId = mission.id;
          await inst1.missionManager.approveMissionPlan({
            missionId,
            workspaceRoot: ws,
            executionScope: "full_execution",
            approvedBy: "human_test_operator",
            credentialSessionRef: "cred_58_7",
            workspaceRegistry: inst1.workspaceRegistry,
            expectedPlanHash: computePlanHash(mission),
          });

          mockLlm1.queueResponse(
            JSON.stringify({
              type: "tool_call",
              tool: "write_file",
              params: { path: "durable.txt", content: "persisted-across-restart\n" },
            })
          );

          const paused = await inst1.executionEngine.executeMission({
            missionId,
            operatorSubject: "human_test_operator",
            credentialSessionRef: "cred_58_7",
          });
          assert.strictEqual(paused.status, "WAITING_APPROVAL");
          assert.strictEqual(paused.tasks[0].currentTool, "write_file");
          approvalId = paused.tasks[0].currentApprovalId!;
          assert.ok(approvalId);

          const [pending] = await inst1.executionEngine
            .getApprovalEngine()
            .listPending("t_durable");
          approvalPayload = pending.payload;
        } finally {
          await inst1.server.close();
        }

        // Reconstruct a brand-new server instance against the same DB
        const mockLlm2 = new MockLlmProvider();
        const inst2 = await buildServer({
          dbPath,
          workspaceRoots: [ws],
          authToken: testAuthToken,
          llmProvider: mockLlm2,
          dataDir: subDir,
        });

        try {
          const recovered = await inst2.missionManager.getMission(missionId);
          assert.strictEqual(recovered?.status, "WAITING_APPROVAL");
          assert.strictEqual(recovered?.tasks[0].status, "WAITING_APPROVAL");
          assert.strictEqual(recovered?.tasks[0].currentApprovalId, approvalId);
          assert.strictEqual(recovered?.tasks[0].currentTool, "write_file");

          await inst2.executionEngine.getApprovalEngine().respond({
            approvalId,
            decision: "APPROVED",
            expectedPayload: approvalPayload,
          });

          // Queue ONLY the post-approval completion; write_file must execute from stored payload
          mockLlm2.queueResponse(
            JSON.stringify({
              type: "complete",
              outputSummary: "Durable write completed after restart",
            })
          );

          const finished = await inst2.executionEngine.executeMission({
            missionId,
            operatorSubject: "human_test_operator",
            credentialSessionRef: "cred_58_7",
          });
          assert.strictEqual(finished.status, "COMPLETED");
          assert.strictEqual(
            fs.readFileSync(path.join(ws, "durable.txt"), "utf8"),
            "persisted-across-restart\n"
          );
          assert.strictEqual(
            mockLlm2.getRecordedCalls().length,
            1,
            "LLM was not called to regenerate approved write_file"
          );
        } finally {
          await inst2.server.close();
        }
      }
    );

    // 8. Approval fail-closed matrix: EXPIRED, CONSUMED, missing, mismatched task, invalid stored schema
    await runTest(
      "Fail-closed matrix: EXPIRED, CONSUMED, missing, mismatched-task, and schema-invalid stored approvals cannot execute",
      async () => {
        const subDir = path.join(tempDir, "fail-closed-matrix");
        const ws = path.join(subDir, "ws");
        fs.mkdirSync(ws, { recursive: true });
        const dbPath = path.join(subDir, "matrix.db");

        const mockLlm = new MockLlmProvider();
        const inst = await buildServer({
          dbPath,
          workspaceRoots: [ws],
          authToken: testAuthToken,
          llmProvider: mockLlm,
          dataDir: subDir,
        });

        try {
          inst.workspaceRegistry.grantVerificationTrust(ws, "human_test_operator");

          const setupWaitingMission = async (suffix: string) => {
            const m = await inst.missionManager.createMissionWithPlan({
              title: `Matrix ${suffix}`,
              objective: `Verify ${suffix}`,
              summary: "Matrix task",
              tasks: [
                {
                  id: `t_${suffix}`,
                  title: "Write blocked",
                  description: "Write file",
                  agentRole: "engineer",
                  dependencies: [],
                  expectedOutput: "Blocked",
                },
              ],
            });
            await inst.missionManager.approveMissionPlan({
              missionId: m.id,
              workspaceRoot: ws,
              executionScope: "full_execution",
              approvedBy: "human_test_operator",
              credentialSessionRef: "cred_58_8",
              workspaceRegistry: inst.workspaceRegistry,
              expectedPlanHash: computePlanHash(m),
            });
            mockLlm.queueResponse(
              JSON.stringify({
                type: "tool_call",
                tool: "write_file",
                params: { path: `${suffix}.txt`, content: "should-not-write" },
              })
            );
            const paused = await inst.executionEngine.executeMission({
              missionId: m.id,
              operatorSubject: "human_test_operator",
              credentialSessionRef: "cred_58_8",
            });
            assert.strictEqual(paused.status, "WAITING_APPROVAL");
            return {
              missionId: m.id,
              taskId: `t_${suffix}`,
              approvalId: paused.tasks[0].currentApprovalId!,
            };
          };

          // Case A: EXPIRED
          const cExp = await setupWaitingMission("exp");
          inst.dbCtx.sqlite
            .prepare("UPDATE approvals SET status = 'EXPIRED' WHERE id = ?")
            .run(cExp.approvalId);
          const rExp = await inst.executionEngine.executeMission({
            missionId: cExp.missionId,
            operatorSubject: "human_test_operator",
            credentialSessionRef: "cred_58_8",
          });
          assert.strictEqual(rExp.status, "FAILED");
          assert.strictEqual(rExp.tasks[0].currentApprovalId, undefined);
          assert.strictEqual(rExp.tasks[0].currentTool, undefined);
          assert.strictEqual(fs.existsSync(path.join(ws, "exp.txt")), false);

          // Case B: CONSUMED
          const cCons = await setupWaitingMission("cons");
          inst.dbCtx.sqlite
            .prepare("UPDATE approvals SET status = 'CONSUMED' WHERE id = ?")
            .run(cCons.approvalId);
          const rCons = await inst.executionEngine.executeMission({
            missionId: cCons.missionId,
            operatorSubject: "human_test_operator",
            credentialSessionRef: "cred_58_8",
          });
          assert.strictEqual(rCons.status, "FAILED");
          assert.strictEqual(rCons.tasks[0].currentApprovalId, undefined);
          assert.strictEqual(rCons.tasks[0].currentTool, undefined);
          assert.strictEqual(fs.existsSync(path.join(ws, "cons.txt")), false);

          // Case C: Missing approval record
          const cMiss = await setupWaitingMission("miss");
          inst.dbCtx.sqlite
            .prepare("DELETE FROM approvals WHERE id = ?")
            .run(cMiss.approvalId);
          const rMiss = await inst.executionEngine.executeMission({
            missionId: cMiss.missionId,
            operatorSubject: "human_test_operator",
            credentialSessionRef: "cred_58_8",
          });
          assert.strictEqual(rMiss.status, "FAILED");
          assert.strictEqual(rMiss.tasks[0].currentApprovalId, undefined);
          assert.strictEqual(fs.existsSync(path.join(ws, "miss.txt")), false);

          // Case D: Mismatched task_id binding
          const cMis = await setupWaitingMission("mis");
          inst.dbCtx.sqlite
            .prepare("UPDATE approvals SET status = 'APPROVED', task_id = ? WHERE id = ?")
            .run(cExp.taskId, cMis.approvalId);
          const rMis = await inst.executionEngine.executeMission({
            missionId: cMis.missionId,
            operatorSubject: "human_test_operator",
            credentialSessionRef: "cred_58_8",
          });
          assert.strictEqual(rMis.status, "FAILED");
          assert.ok(rMis.tasks[0].errorMessage?.includes("bound to task"));
          assert.strictEqual(rMis.tasks[0].currentApprovalId, undefined);
          assert.strictEqual(fs.existsSync(path.join(ws, "mis.txt")), false);

          // Case E: Invalid stored tool payload schema (missing content for write_file)
          const cBadSchema = await setupWaitingMission("badschema");
          inst.dbCtx.sqlite
            .prepare("UPDATE approvals SET status = 'APPROVED', payload = ? WHERE id = ?")
            .run(JSON.stringify({ path: "badschema.txt" }), cBadSchema.approvalId);
          const rBad = await inst.executionEngine.executeMission({
            missionId: cBadSchema.missionId,
            operatorSubject: "human_test_operator",
            credentialSessionRef: "cred_58_8",
          });
          assert.strictEqual(rBad.status, "FAILED");
          assert.ok(rBad.tasks[0].errorMessage?.includes("failed validation"));
          assert.strictEqual(rBad.tasks[0].currentApprovalId, undefined);
          assert.strictEqual(fs.existsSync(path.join(ws, "badschema.txt")), false);

          // Case F: Approval ID mismatch (task.currentApprovalId points to wrong/nonexistent ID while valid APPROVED record exists)
          const cIdMis = await setupWaitingMission("idmis");
          inst.dbCtx.sqlite
            .prepare("UPDATE approvals SET status = 'APPROVED' WHERE id = ?")
            .run(cIdMis.approvalId);
          inst.dbCtx.sqlite
            .prepare("UPDATE tasks SET current_approval_id = ? WHERE id = ?")
            .run("approval_wrong_id", cIdMis.taskId);
          const rIdMis = await inst.executionEngine.executeMission({
            missionId: cIdMis.missionId,
            operatorSubject: "human_test_operator",
            credentialSessionRef: "cred_58_8",
          });
          assert.strictEqual(rIdMis.status, "FAILED");
          assert.ok(rIdMis.tasks[0].errorMessage?.includes("was not found"));
          assert.strictEqual(rIdMis.tasks[0].currentApprovalId, undefined);
          assert.strictEqual(fs.existsSync(path.join(ws, "idmis.txt")), false);

          // Case G: Expired expiresAt timestamp even when status is APPROVED
          const cExpTs = await setupWaitingMission("expts");
          inst.dbCtx.sqlite
            .prepare("UPDATE approvals SET status = 'APPROVED', expires_at = ? WHERE id = ?")
            .run("2020-01-01T00:00:00.000Z", cExpTs.approvalId);
          const rExpTs = await inst.executionEngine.executeMission({
            missionId: cExpTs.missionId,
            operatorSubject: "human_test_operator",
            credentialSessionRef: "cred_58_8",
          });
          assert.strictEqual(rExpTs.status, "FAILED");
          assert.ok(rExpTs.tasks[0].errorMessage?.includes("expired at"));
          assert.strictEqual(rExpTs.tasks[0].currentApprovalId, undefined);
          assert.strictEqual(fs.existsSync(path.join(ws, "expts.txt")), false);

          // Case H: Tool / actionType mismatch (task.currentTool mismatches approval.actionType)
          const cToolMis = await setupWaitingMission("toolmis");
          inst.dbCtx.sqlite
            .prepare("UPDATE approvals SET status = 'APPROVED' WHERE id = ?")
            .run(cToolMis.approvalId);
          inst.dbCtx.sqlite
            .prepare("UPDATE tasks SET current_tool = 'run_approved_verification' WHERE id = ?")
            .run(cToolMis.taskId);
          const rToolMis = await inst.executionEngine.executeMission({
            missionId: cToolMis.missionId,
            operatorSubject: "human_test_operator",
            credentialSessionRef: "cred_58_8",
          });
          assert.strictEqual(rToolMis.status, "FAILED");
          assert.ok(rToolMis.tasks[0].errorMessage?.includes("mismatches approval actionType"));
          assert.strictEqual(rToolMis.tasks[0].currentApprovalId, undefined);
          assert.strictEqual(fs.existsSync(path.join(ws, "toolmis.txt")), false);

          // Case I: Tampered payload (schema-valid write_file params that fail payloadHash verification)
          const cTamper = await setupWaitingMission("tamper");
          inst.dbCtx.sqlite
            .prepare("UPDATE approvals SET status = 'APPROVED', payload = ? WHERE id = ?")
            .run(
              JSON.stringify({ path: "tamper.txt", content: "tampered-evil-content" }),
              cTamper.approvalId
            );
          const rTamper = await inst.executionEngine.executeMission({
            missionId: cTamper.missionId,
            operatorSubject: "human_test_operator",
            credentialSessionRef: "cred_58_8",
          });
          assert.strictEqual(rTamper.status, "FAILED");
          assert.ok(rTamper.tasks[0].errorMessage?.includes("hash mismatch"));
          assert.strictEqual(rTamper.tasks[0].currentApprovalId, undefined);
          assert.strictEqual(fs.existsSync(path.join(ws, "tamper.txt")), false);
        } finally {
          await inst.server.close();
        }
      }
    );

    // 9. Tool execution errors fail task & AbortSignal prevents further steps
    await runTest(
      "Tool execution errors fail task (not false success) and AbortSignal stops further specialist steps",
      async () => {
        const subDir = path.join(tempDir, "err-abort");
        const ws = path.join(subDir, "ws");
        fs.mkdirSync(ws, { recursive: true });
        const dbPath = path.join(subDir, "err-abort.db");

        const mockLlm = new MockLlmProvider();
        const inst = await buildServer({
          dbPath,
          workspaceRoots: [ws],
          authToken: testAuthToken,
          llmProvider: mockLlm,
          dataDir: subDir,
        });

        try {
          inst.workspaceRegistry.grantVerificationTrust(ws, "human_test_operator");

          // Part A: Tool error (read_file on missing file) fails task cleanly
          const mErr = await inst.missionManager.createMissionWithPlan({
            title: "Tool Error Test",
            objective: "Ensure tool error fails task",
            summary: "Single read task",
            tasks: [
              {
                id: "t_tool_err",
                title: "Read missing",
                description: "Read nonexistent file",
                agentRole: "researcher",
                dependencies: [],
                expectedOutput: "Error",
              },
            ],
          });
          await inst.missionManager.approveMissionPlan({
            missionId: mErr.id,
            workspaceRoot: ws,
            executionScope: "read_only",
            approvedBy: "human_test_operator",
            credentialSessionRef: "cred_58_9",
            workspaceRegistry: inst.workspaceRegistry,
            expectedPlanHash: computePlanHash(mErr),
          });
          mockLlm.queueResponse(
            JSON.stringify({
              type: "tool_call",
              tool: "read_file",
              params: { path: "does-not-exist.txt" },
            })
          );

          const failedMission = await inst.executionEngine.executeMission({
            missionId: mErr.id,
            operatorSubject: "human_test_operator",
            credentialSessionRef: "cred_58_9",
          });
          assert.strictEqual(failedMission.status, "FAILED");
          assert.strictEqual(failedMission.tasks[0].status, "FAILED");

          // Part B: AbortSignal stops further LLM/tool steps
          mockLlm.clear();
          const mAbort = await inst.missionManager.createMissionWithPlan({
            title: "AbortSignal Test",
            objective: "Ensure abort stops step 2",
            summary: "Single researcher task",
            tasks: [
              {
                id: "t_abort",
                title: "Abort after step 1",
                description: "List dir then abort",
                agentRole: "researcher",
                dependencies: [],
                expectedOutput: "Aborted",
              },
            ],
          });
          await inst.missionManager.approveMissionPlan({
            missionId: mAbort.id,
            workspaceRoot: ws,
            executionScope: "read_only",
            approvedBy: "human_test_operator",
            credentialSessionRef: "cred_58_9",
            workspaceRegistry: inst.workspaceRegistry,
            expectedPlanHash: computePlanHash(mAbort),
          });

          mockLlm.queueResponse(
            JSON.stringify({ type: "tool_call", tool: "list_directory", params: { path: "." } })
          );
          mockLlm.queueResponse(
            JSON.stringify({ type: "complete", outputSummary: "Must not run after abort" })
          );

          const abortCtrl = new AbortController();
          const origInvoke = inst.executionEngine.invokeTool.bind(inst.executionEngine);
          inst.executionEngine.invokeTool = async (ctx) => {
            const r = await origInvoke(ctx);
            abortCtrl.abort();
            return r;
          };

          const abortedRes = await inst.executionEngine.executeMission({
            missionId: mAbort.id,
            operatorSubject: "human_test_operator",
            credentialSessionRef: "cred_58_9",
            signal: abortCtrl.signal,
          });
          assert.notStrictEqual(abortedRes.status, "COMPLETED");
          assert.strictEqual(
            mockLlm.getRecordedCalls().length,
            1,
            "AbortSignal prevented step 2 LLM call"
          );
        } finally {
          await inst.server.close();
        }
      }
    );

    // 10. Terminal task state guard prevents specialist from calling LLM or tools on DONE/FAILED task
    await runTest(
      "Specialist refuses to execute any step when task is already in terminal DONE or FAILED state",
      async () => {
        const mockLlm = new MockLlmProvider();
        const runner = new SpecialistRunner(mockLlm);
        mockLlm.queueResponse(
          JSON.stringify({ type: "complete", outputSummary: "Must not execute" })
        );

        let toolCalled = false;
        const baseMission = {
          id: "m_term",
          title: "Terminal Guard",
          objective: "Guard",
          status: "EXECUTING" as const,
          tasks: [],
          createdAt: new Date().toISOString(),
        };

        for (const terminalStatus of ["DONE", "FAILED"] as const) {
          await assert.rejects(
            () =>
              runner.runTask({
                mission: baseMission,
                task: {
                  id: `t_${terminalStatus}`,
                  missionId: "m_term",
                  title: "Terminal Task",
                  description: "Already finished",
                  agentRole: "researcher",
                  status: terminalStatus,
                  sequenceOrder: 0,
                  createdAt: new Date().toISOString(),
                },
                upstreamTasks: [],
                workspaceRoot: tempDir,
                executionScope: "read_only",
                assertFenced: () => {},
                invokeTool: async () => {
                  toolCalled = true;
                  return { status: "COMPLETED", output: "", durationMs: 0 };
                },
              }),
            /terminal status/
          );
        }

        assert.strictEqual(mockLlm.getRecordedCalls().length, 0, "LLM never called for terminal task");
        assert.strictEqual(toolCalled, false, "Tool never called for terminal task");
      }
    );

    console.log(`\nStage 5.8 Increment 1 Results: ${passed}/${total} tests passed\n`);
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

runStage58Inc1Tests().catch((err) => {
  console.error("Stage 5.8 Increment 1 test suite failed:", err);
  process.exit(1);
});
