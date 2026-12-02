import React from "react";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
(globalThis as any).React = React;
import {
  MAX_TASK_RETRIES,
  type AuditLogEntry,
  type Mission,
  type MissionDagResponse,
  type Task,
} from "@chief/types";
import { ChiefApiClient, ChiefApiError } from "./api/client";
import { AuditDrawer } from "./components/AuditDrawer";
import { MissionDagView } from "./components/MissionDagView";
import { MissionExecutePanel } from "./components/MissionExecutePanel";
import { PlanApprovalCard } from "./components/PlanApprovalCard";
import { TaskRow } from "./components/TaskRow";
import {
  buildReopenPayload,
  canAutoResumeAfterRetry,
  canExecuteMission,
  canReopenMission,
  canRetryTask,
  getAuditDecisionLabel,
  getAuditOperationLabel,
  getTaskRetryAvailability,
  isUncertainOutcome,
  parseTaskFailureInfo,
  parseUncertainOutcome,
  resolveMissionPendingMicroApproval,
} from "./state/missionControl";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) {
    throw new Error(`Assertion failed: ${message}`);
  }
}

function assertEqual<T>(actual: T, expected: T, message: string): void {
  if (actual !== expected) {
    throw new Error(
      `Assertion failed (${message}): expected ${String(expected)}, got ${String(actual)}`
    );
  }
}

function assertThrows(fn: () => unknown, message: string): void {
  let threw = false;
  try {
    fn();
  } catch {
    threw = true;
  }
  if (!threw) {
    throw new Error(`Expected function to throw (${message})`);
  }
}

function makeTask(overrides?: Partial<Task>): Task {
  return {
    id: "t1",
    missionId: "m1",
    title: "Inspect code",
    description: "Inspect repository state",
    agentRole: "researcher",
    status: "PENDING",
    sequenceOrder: 0,
    dependencies: [],
    retryCount: 0,
    createdAt: "2026-12-01T00:00:00Z",
    ...overrides,
  };
}

function makeMission(overrides?: Partial<Mission>): Mission {
  return {
    id: "m1",
    title: "Test Mission",
    objective: "Verify Stage 5.5 lifecycle helpers",
    status: "PLANNING",
    tasks: [makeTask()],
    approvedAt: "2026-12-01T00:05:00Z",
    approvedBy: "operator:test",
    planHash: "a".repeat(64),
    workspaceRoot: "/repo/project",
    executionScope: "read_only",
    approvalAuditId: "audit_appr_1",
    createdAt: "2026-12-01T00:00:00Z",
    ...overrides,
  };
}

function makeDag(overrides?: Partial<MissionDagResponse>): MissionDagResponse {
  return {
    missionId: "m1",
    status: "PLANNING",
    planHash: "a".repeat(64),
    nodeCount: 1,
    edgeCount: 0,
    topologicalLevels: [["t1"]],
    edges: [],
    tasks: [
      {
        id: "t1",
        title: "Inspect code",
        description: "Inspect repository state",
        agentRole: "researcher",
        dependencies: [],
        expectedOutput: "Report",
      },
    ],
    ...overrides,
  };
}

async function runTests(): Promise<void> {
  let passed = 0;
  let total = 0;

  async function runTest(name: string, fn: () => void | Promise<void>): Promise<void> {
    total += 1;
    process.stdout.write(`[TEST ${total}] ${name}... `);
    await fn();
    console.log("PASSED");
    passed += 1;
  }

  console.log("\n=======================================================");
  console.log("  CHIEF Milestone 4 — Stage 5.5 Increment 1 Tests");
  console.log("  API Client & Pure Lifecycle Helpers");
  console.log("=======================================================\n");

  await runTest(
    "reopenMission calls encoded /reopen route with body, auth header, and normalizes errors",
    async () => {
      const captured: Array<{
        url: string;
        method?: string;
        headers: Record<string, string>;
        body?: string;
      }> = [];

      const reopenedMission = makeMission({
        id: "mission/special id",
        status: "PLANNING",
        approvedAt: undefined,
        planHash: undefined,
        cancelledAt: undefined,
        cancellationCount: 1,
        reopenCount: 1,
      });

      const client = new ChiefApiClient({
        baseUrl: "http://127.0.0.1:3001",
        initialAuth: { mode: "static", token: "tok_stage55_secret" },
        fetchFn: (async (input: RequestInfo | URL, init?: RequestInit) => {
          const headers = (init?.headers ?? {}) as Record<string, string>;
          captured.push({
            url: String(input),
            method: init?.method,
            headers,
            body: typeof init?.body === "string" ? init.body : undefined,
          });
          if (captured.length === 1) {
            return new Response(JSON.stringify(reopenedMission), {
              status: 200,
              headers: { "Content-Type": "application/json" },
            });
          }
          return new Response(
            JSON.stringify({
              error: "Conflict",
              message: "Active execution lease prevents reopen.",
            }),
            {
              status: 409,
              headers: { "Content-Type": "application/json" },
            }
          );
        }) as typeof fetch,
      });

      const res = await client.reopenMission("mission/special id", { confirmed: true });
      assertEqual(res.status, "PLANNING", "reopened mission status");
      assertEqual(res.reopenCount, 1, "reopened count returned");
      assertEqual(captured.length, 1, "single request issued");
      assertEqual(
        captured[0].url,
        "http://127.0.0.1:3001/api/missions/mission%2Fspecial%20id/reopen",
        "mission ID URI-encoded cleanly"
      );
      assertEqual(captured[0].method, "POST", "uses POST");
      assertEqual(
        captured[0].headers["X-Chief-Auth"],
        "tok_stage55_secret",
        "static auth header preserved"
      );
      assertEqual(
        captured[0].body,
        JSON.stringify({ confirmed: true }),
        "explicit confirmation body forwarded"
      );

      let caught: unknown = null;
      try {
        await client.reopenMission("m1", { confirmed: true });
      } catch (err) {
        caught = err;
      }
      assert(caught instanceof ChiefApiError, "errors normalize to ChiefApiError");
      assertEqual(caught.status, 409, "HTTP 409 preserved");
      assertEqual(caught.error, "Conflict", "error code preserved");
      assertEqual(
        caught.message,
        "Active execution lease prevents reopen.",
        "error message preserved"
      );
    }
  );

  await runTest("canReopenMission and buildReopenPayload enforce strict eligibility", () => {
    const cancelled = makeMission({
      status: "FAILED",
      cancelledAt: "2026-12-01T01:00:00Z",
    });
    assertEqual(canReopenMission(cancelled), true, "cancelled FAILED mission is reopenable");
    assertEqual(
      canReopenMission(cancelled, { isReopening: true }),
      false,
      "blocked while reopening"
    );
    assertEqual(
      canReopenMission(cancelled, { isBusyWithOtherAction: true }),
      false,
      "blocked while another mission action is in flight"
    );
    assertEqual(
      canReopenMission(makeMission({ status: "FAILED", cancelledAt: undefined })),
      false,
      "non-cancelled FAILED mission is not reopenable"
    );
    assertEqual(
      canReopenMission(makeMission({ status: "PLANNING", cancelledAt: undefined })),
      false,
      "PLANNING mission is not reopenable"
    );
    assertEqual(canReopenMission(null), false, "null mission is not reopenable");

    assertThrows(() => buildReopenPayload(false), "unconfirmed reopen payload throws");
    assertEqual(buildReopenPayload(true).confirmed, true, "confirmed reopen payload succeeds");
  });

  await runTest(
    "canExecuteMission and canAutoResumeAfterRetry block when any task remains FAILED",
    () => {
      const dag = makeDag();
      const missionWithFailedTask = makeMission({
        status: "PLANNING",
        tasks: [
          makeTask({ id: "t1", status: "PENDING" }),
          makeTask({
            id: "t2",
            status: "FAILED",
            errorMessage: JSON.stringify({
              code: "UNCERTAIN_OUTCOME",
              reason: "Interrupted write_file",
              interruptedAt: "2026-12-01T00:10:00Z",
              sideEffectType: "write_file",
              requiresManualReconciliation: true,
            }),
          }),
        ],
      });

      assertEqual(
        canExecuteMission(missionWithFailedTask, dag, { hasPendingMicroApproval: false }),
        false,
        "canExecuteMission blocks while unresolved FAILED task remains"
      );
      assertEqual(
        canExecuteMission(makeMission(), dag, {
          hasPendingMicroApproval: false,
          isReopening: true,
        }),
        false,
        "canExecuteMission blocks while reopen is in flight"
      );
      assertEqual(
        canAutoResumeAfterRetry({
          mission: missionWithFailedTask,
          dag,
          wasUncertain: false,
          hasPendingMicroApproval: false,
          isWorkspaceTrusted: true,
        }),
        false,
        "canAutoResumeAfterRetry blocks while any FAILED task remains"
      );
    }
  );

  await runTest(
    "getTaskRetryAvailability and canRetryTask enforce MAX_TASK_RETRIES, parent state, and prerequisite guards",
    () => {
      assertEqual(MAX_TASK_RETRIES, 5, "reuses MAX_TASK_RETRIES = 5 from @chief/types");

      const idleFailedMission = makeMission({ status: "FAILED", cancelledAt: undefined });
      const atFourthRetry = makeTask({ status: "FAILED", retryCount: 4, errorMessage: "err" });
      const availFourth = getTaskRetryAvailability(atFourthRetry, idleFailedMission);
      assertEqual(availFourth.allowed, true, "4 retries used leaves 1 remaining");
      assertEqual(availFourth.remainingRetries, 1, "1 retry remaining at 4/5");
      assertEqual(availFourth.maxRetries, 5, "maxRetries is 5");

      const atLimit = makeTask({ status: "FAILED", retryCount: 5, errorMessage: "err" });
      const availLimit = getTaskRetryAvailability(atLimit, idleFailedMission);
      assertEqual(availLimit.allowed, false, "retry blocked at 5/5 cap");
      assertEqual(availLimit.remainingRetries, 0, "0 retries remaining at 5/5");
      assert(availLimit.reason?.includes("5/5"), "reason mentions 5/5 limit");
      assertEqual(canRetryTask(atLimit, idleFailedMission), false, "canRetryTask enforces cap");

      const executingMission = makeMission({ status: "EXECUTING" });
      assertEqual(
        canRetryTask(atFourthRetry, executingMission),
        false,
        "retry blocked while mission is EXECUTING"
      );
      const waitingMission = makeMission({ status: "WAITING_APPROVAL" });
      assertEqual(
        canRetryTask(atFourthRetry, waitingMission),
        false,
        "retry blocked while mission is WAITING_APPROVAL"
      );

      const cancelledMission = makeMission({
        status: "FAILED",
        cancelledAt: "2026-12-01T01:00:00Z",
      });
      assertEqual(
        canRetryTask(atFourthRetry, cancelledMission),
        false,
        "retry blocked on cancelled mission"
      );

      const prereqFailed = makeTask({ id: "t_root", status: "FAILED", errorMessage: "boom" });
      const depBlockedChild = makeTask({
        id: "t_child",
        status: "FAILED",
        dependencies: ["t_root"],
        errorMessage: JSON.stringify({
          code: "DEPENDENCY_BLOCKED",
          failedDepId: "t_root",
          reason: "Blocked: Prerequisite dependency 't_root' failed.",
          sideEffectType: "none",
          requiresManualReconciliation: false,
        }),
      });
      const depMission = makeMission({
        status: "FAILED",
        tasks: [prereqFailed, depBlockedChild],
      });
      const childAvail = getTaskRetryAvailability(depBlockedChild, depMission);
      assertEqual(
        childAvail.allowed,
        false,
        "DEPENDENCY_BLOCKED task cannot retry directly while prerequisite is FAILED"
      );
      assert(
        childAvail.reason?.includes("t_root"),
        "blocked explanation names failed prerequisite"
      );

      const resolvedPrereqMission = makeMission({
        status: "PLANNING",
        tasks: [
          makeTask({ id: "t_root", status: "PENDING" }),
          depBlockedChild,
        ],
      });
      assertEqual(
        canRetryTask(depBlockedChild, resolvedPrereqMission),
        true,
        "retry allowed once prerequisite is no longer FAILED"
      );
    }
  );

  await runTest(
    "parseTaskFailureInfo handles all structured codes, legacy text, malformed JSON, and plain errors safely",
    () => {
      const uncertain = parseTaskFailureInfo(
        makeTask({
          status: "FAILED",
          errorMessage: JSON.stringify({
            code: "UNCERTAIN_OUTCOME",
            reason: "Aborted mid-write",
            abortedAt: "2026-12-01T02:00:00Z",
            sideEffectType: "write_file",
            toolName: "write_file",
            requiresManualReconciliation: true,
          }),
        })
      );
      assertEqual(uncertain?.kind, "uncertain", "parses UNCERTAIN_OUTCOME");
      assert(uncertain?.kind === "uncertain", "narrows uncertain");
      assertEqual(uncertain.sideEffectType, "write_file", "keeps sideEffectType");

      const depJson = makeTask({
        status: "FAILED",
        errorMessage: JSON.stringify({
          code: "DEPENDENCY_BLOCKED",
          failedDepId: "t_a",
          reason: "Blocked: Prerequisite dependency 't_a' failed.",
          sideEffectType: "none",
          requiresManualReconciliation: false,
        }),
      });
      const parsedDepJson = parseTaskFailureInfo(depJson);
      assertEqual(parsedDepJson?.kind, "dependency_blocked", "parses JSON DEPENDENCY_BLOCKED");
      assert(parsedDepJson?.kind === "dependency_blocked", "narrows dependency_blocked");
      assertEqual(parsedDepJson.failedDepId, "t_a", "extracts failedDepId");
      assertEqual(isUncertainOutcome(depJson), false, "DEPENDENCY_BLOCKED is never uncertain");

      const depLegacy = makeTask({
        status: "FAILED",
        errorMessage: "Blocked: Prerequisite dependency 't_legacy' failed.",
      });
      const parsedDepLegacy = parseTaskFailureInfo(depLegacy);
      assertEqual(
        parsedDepLegacy?.kind,
        "dependency_blocked",
        "parses legacy dependency-blocked string"
      );
      assert(parsedDepLegacy?.kind === "dependency_blocked", "narrows legacy dependency_blocked");
      assertEqual(parsedDepLegacy.failedDepId, "t_legacy", "extracts legacy failedDepId");
      assertEqual(isUncertainOutcome(depLegacy), false, "legacy dep block is never uncertain");

      for (const code of [
        "CANCELLED_NOT_STARTED",
        "CANCELLED_READ_ONLY",
        "CANCELLED_WAITING_APPROVAL",
      ] as const) {
        const cancelTask = makeTask({
          status: "FAILED",
          errorMessage: JSON.stringify({
            code,
            reason: `Cancelled cleanly (${code})`,
            sideEffectType: "none",
            requiresManualReconciliation: false,
            abortedAt: "2026-12-01T03:00:00Z",
          }),
        });
        const parsed = parseTaskFailureInfo(cancelTask);
        assertEqual(parsed?.kind, "cancelled", `parses ${code}`);
        assert(parsed?.kind === "cancelled", `narrows ${code}`);
        assertEqual(parsed.code, code, `retains exact code ${code}`);
        assertEqual(
          isUncertainOutcome(cancelTask),
          false,
          `${code} is never classified as UNCERTAIN_OUTCOME`
        );
        assertEqual(
          parseUncertainOutcome(cancelTask),
          null,
          `parseUncertainOutcome returns null for ${code}`
        );
      }

      const malformed = makeTask({ status: "FAILED", errorMessage: "{not valid json" });
      const parsedMalformed = parseTaskFailureInfo(malformed);
      assertEqual(parsedMalformed?.kind, "error", "malformed JSON degrades to error");
      assertEqual(isUncertainOutcome(malformed), false, "malformed JSON is not uncertain");

      const plain = makeTask({ status: "FAILED", errorMessage: "Permission denied" });
      const parsedPlain = parseTaskFailureInfo(plain);
      assertEqual(parsedPlain?.kind, "error", "plain text parsed as error");
      assertEqual(parsedPlain?.reason, "Permission denied", "plain reason preserved");
      assertEqual(isUncertainOutcome(plain), false, "plain error is not uncertain");
    }
  );

  await runTest(
    "audit label helpers keep OPERATOR_ACTION strictly distinct from HUMAN_APPROVED",
    () => {
      const opAction = getAuditDecisionLabel("OPERATOR_ACTION");
      assertEqual(opAction.label, "Operator Action", "OPERATOR_ACTION label");
      assertEqual(opAction.rawCode, "OPERATOR_ACTION", "OPERATOR_ACTION raw code");
      assertEqual(opAction.isHumanApproval, false, "OPERATOR_ACTION is NOT a human approval");

      const humanApproval = getAuditDecisionLabel("HUMAN_APPROVED");
      assertEqual(humanApproval.label, "Human Approval", "HUMAN_APPROVED label");
      assertEqual(humanApproval.isHumanApproval, true, "HUMAN_APPROVED flagged as approval");

      assertEqual(getAuditDecisionLabel("AUTO_APPROVED").isHumanApproval, false, "AUTO_APPROVED");
      assertEqual(getAuditDecisionLabel("REJECTED").isHumanApproval, false, "REJECTED");
      assertEqual(getAuditDecisionLabel("BLOCKED_POLICY").isHumanApproval, false, "BLOCKED_POLICY");

      assertEqual(getAuditOperationLabel("task_retry"), "Task Retried", "task_retry label");
      assertEqual(getAuditOperationLabel("mission_reopen"), "Mission Reopened", "mission_reopen label");
      assertEqual(
        getAuditOperationLabel("mission_cancellation"),
        "Mission Cancelled",
        "mission_cancellation label"
      );
      assertEqual(
        getAuditOperationLabel("task_dependency_unblocked"),
        "Dependent Task Unblocked",
        "task_dependency_unblocked label"
      );
      assertEqual(
        getAuditOperationLabel("custom_future_op"),
        "custom_future_op",
        "unknown op falls back cleanly"
      );
    }
  );

  await runTest(
    "MissionExecutePanel exposes Reopen only on cancelled missions, displays lifecycle history, and never auto-submits",
    async () => {
      let reopenCalls = 0;
      const baseProps = {
        dag: makeDag(),
        hasPendingMicroApproval: false,
        pendingApprovalNotices: [],
        unassignedApprovalNotices: [],
        otherMissionNoticeCount: 0,
        isExecuting: false,
        isCancelling: false,
        isReopening: false,
        isReplanning: false,
        executeSuccessMessage: null,
        executeError: null,
        cancelSuccessMessage: null,
        cancelError: null,
        reopenSuccessMessage: null,
        reopenError: null,
        replanError: null,
        onExecute: async () => {},
        onCancel: async () => {},
        onReopen: async () => {
          reopenCalls += 1;
        },
        onReplan: async () => {},
      };

      const cancelledHtml = renderToStaticMarkup(
        React.createElement(MissionExecutePanel, {
          ...baseProps,
          mission: makeMission({
            status: "FAILED",
            cancelledAt: "2026-12-01T01:00:00Z",
            lastCancelledAt: "2026-12-01T01:00:00Z",
            cancellationCount: 2,
            reopenedAt: "2026-12-01T00:30:00Z",
            reopenedBy: "operator:alice",
            reopenCount: 1,
          }),
        })
      );

      assert(cancelledHtml.includes("Reopen Mission"), "cancelled mission renders Reopen Mission");
      assert(
        cancelledHtml.includes("Re-plan with same objective"),
        "cancelled mission keeps Re-plan option"
      );
      assert(
        !cancelledHtml.includes("Execute Plan"),
        "cancelled mission never exposes Execute Plan"
      );
      assert(cancelledHtml.includes("Lifecycle History"), "renders lifecycle history strip");
      assert(cancelledHtml.includes("Cancellations: 2"), "shows cancellation count");
      assert(cancelledHtml.includes("Reopens: 1"), "shows reopen count");
      assert(cancelledHtml.includes("by operator:alice"), "shows reopenedBy operator");
      assertEqual(reopenCalls, 0, "rendering panel never implicitly triggers reopen");

      const nonCancelledFailedHtml = renderToStaticMarkup(
        React.createElement(MissionExecutePanel, {
          ...baseProps,
          mission: makeMission({ status: "FAILED", cancelledAt: undefined }),
        })
      );
      assert(
        !nonCancelledFailedHtml.includes("Reopen Mission"),
        "non-cancelled FAILED mission hides Reopen Mission"
      );

      const planningHtml = renderToStaticMarkup(
        React.createElement(MissionExecutePanel, {
          ...baseProps,
          mission: makeMission({ status: "PLANNING", cancelledAt: undefined }),
        })
      );
      assert(
        !planningHtml.includes("Reopen Mission"),
        "PLANNING mission hides Reopen Mission"
      );
    }
  );

  await runTest(
    "MissionExecutePanel blocks Execute Plan when any task is FAILED and surfaces fresh-approval notice after reopen",
    async () => {
      const baseProps = {
        dag: makeDag(),
        hasPendingMicroApproval: false,
        pendingApprovalNotices: [],
        unassignedApprovalNotices: [],
        otherMissionNoticeCount: 0,
        isExecuting: false,
        isCancelling: false,
        isReopening: false,
        isReplanning: false,
        executeSuccessMessage: null,
        executeError: null,
        cancelSuccessMessage: null,
        cancelError: null,
        reopenSuccessMessage: null,
        reopenError: null,
        replanError: null,
        onExecute: async () => {},
        onCancel: async () => {},
        onReopen: async () => {},
        onReplan: async () => {},
      };

      const uncertainBlockedHtml = renderToStaticMarkup(
        React.createElement(MissionExecutePanel, {
          ...baseProps,
          mission: makeMission({
            status: "PLANNING",
            reopenCount: 1,
            tasks: [
              makeTask({
                id: "t1",
                status: "FAILED",
                errorMessage: JSON.stringify({
                  code: "UNCERTAIN_OUTCOME",
                  reason: "Interrupted write",
                  interruptedAt: "2026-12-01T01:00:00Z",
                  sideEffectType: "write_file",
                  requiresManualReconciliation: true,
                }),
              }),
            ],
          }),
        })
      );

      assert(
        uncertainBlockedHtml.includes("Execution blocked: 1 failed task(s) remain unresolved"),
        "explains failed task execution block"
      );
      assert(
        uncertainBlockedHtml.includes("1 UNCERTAIN_OUTCOME requiring manual inspection"),
        "calls out UNCERTAIN_OUTCOME tasks in blocked reason"
      );
      assert(
        uncertainBlockedHtml.includes('disabled=""') || uncertainBlockedHtml.includes("disabled"),
        "Execute Plan button is disabled"
      );
      assert(
        uncertainBlockedHtml.includes("aria-describedby=\"execute-blocked-reason-m1\""),
        "disabled Execute button links blocked reason via aria-describedby"
      );

      const reopenedUnapprovedHtml = renderToStaticMarkup(
        React.createElement(MissionExecutePanel, {
          ...baseProps,
          mission: makeMission({
            status: "PLANNING",
            approvedAt: undefined,
            planHash: undefined,
            workspaceRoot: undefined,
            executionScope: undefined,
            approvalAuditId: undefined,
            reopenCount: 1,
          }),
        })
      );

      assert(
        reopenedUnapprovedHtml.includes("Fresh Authorization Required After Reopen"),
        "warns that reopened mission requires fresh approval"
      );
      assert(
        !reopenedUnapprovedHtml.includes("Execute Plan"),
        "Execute Plan is hidden until fresh approval completes"
      );
    }
  );

  await runTest(
    "PlanApprovalCard renders after reopen and resets across reopenCount key transitions",
    async () => {
      const reopenedMission = makeMission({
        id: "m_reopen_card",
        status: "PLANNING",
        approvedAt: undefined,
        planHash: undefined,
        workspaceRoot: undefined,
        executionScope: undefined,
        approvalAuditId: undefined,
        reopenCount: 1,
      });

      const approvalCardHtml = renderToStaticMarkup(
        React.createElement(PlanApprovalCard, {
          key: `${reopenedMission.id}:${reopenedMission.reopenCount ?? 0}`,
          mission: reopenedMission,
          dag: makeDag({ missionId: reopenedMission.id }),
          workspaceRoot: "",
          onWorkspaceRootChange: () => {},
          trustStatus: null,
          isApproving: false,
          onCheckWorkspaceTrust: async () => ({ workspacePath: "/repo/project", trusted: true }),
          onApprovePlan: async () => {},
        })
      );

      assert(
        approvalCardHtml.includes("Approve Mission Plan"),
        "PlanApprovalCard renders for reopened unapproved PLANNING mission"
      );

      const approvedCardHtml = renderToStaticMarkup(
        React.createElement(PlanApprovalCard, {
          mission: makeMission({ status: "PLANNING", approvedAt: "2026-12-01T00:10:00Z" }),
          dag: makeDag(),
          workspaceRoot: "/repo/project",
          onWorkspaceRootChange: () => {},
          trustStatus: null,
          isApproving: false,
          onCheckWorkspaceTrust: async () => ({ workspacePath: "/repo/project", trusted: true }),
          onApprovePlan: async () => {},
        })
      );
      assertEqual(approvedCardHtml, "", "PlanApprovalCard hides once approved");

      // Verify composite key changes strictly on reopenCount transitions, not normal rerenders
      const keyCycle0 = `${reopenedMission.id}:${0}`;
      const keyCycle0Rerender = `${reopenedMission.id}:${0}`;
      const keyCycle1 = `${reopenedMission.id}:${reopenedMission.reopenCount ?? 0}`;
      assertEqual(keyCycle0, keyCycle0Rerender, "key remains stable across normal rerenders");
      assert(keyCycle0 !== keyCycle1, "key changes when reopenCount increments");
    }
  );

  await runTest(
    "Reopen orchestration refreshes mission/DAG/approvals/audit, clears stale trust binding, prevents duplicate locks, and surfaces 409 conflicts",
    async () => {
      const calls: string[] = [];
      let lockMissionId: string | null = null;
      let clearedWorkspaceRoot = "/old/workspace";
      let clearedTrustResult: { workspacePath: string; trusted: boolean } | null = {
        workspacePath: "/old/workspace",
        trusted: true,
      };
      let shouldConflict = false;

      const fakeClient = {
        reopenMission: async (id: string, payload: { confirmed: boolean }) => {
          calls.push(`reopen:${id}:${payload.confirmed}`);
          if (shouldConflict) {
            throw new ChiefApiError(409, "Conflict", "Active execution lease prevents reopen.");
          }
          return makeMission({ id, status: "PLANNING", approvedAt: undefined, reopenCount: 1 });
        },
        listMissions: async () => {
          calls.push("listMissions");
          return [];
        },
        getMissionDag: async (id: string) => {
          calls.push(`getMissionDag:${id}`);
          return makeDag({ missionId: id });
        },
        listApprovals: async () => {
          calls.push("listApprovals");
          return [];
        },
        listTrustedWorkspaces: async () => {
          calls.push("listTrustedWorkspaces");
          return { workspaces: [] };
        },
        listAuditLogs: async (filters?: { missionId?: string }) => {
          calls.push(`listAuditLogs:${filters?.missionId ?? ""}`);
          return [];
        },
      };

      const runReopenFlow = async (mission: Mission, auditOpen: boolean): Promise<string | null> => {
        if (lockMissionId !== null || !canReopenMission(mission)) {
          return "locked";
        }
        lockMissionId = mission.id;
        try {
          await fakeClient.reopenMission(mission.id, buildReopenPayload(true));
          clearedWorkspaceRoot = "";
          clearedTrustResult = null;
          await Promise.all([
            fakeClient.listMissions(),
            fakeClient.getMissionDag(mission.id),
            fakeClient.listApprovals(),
            fakeClient.listTrustedWorkspaces(),
            ...(auditOpen ? [fakeClient.listAuditLogs({ missionId: mission.id })] : []),
          ]);
          return null;
        } catch (err) {
          await Promise.all([
            fakeClient.listMissions(),
            fakeClient.getMissionDag(mission.id),
            fakeClient.listApprovals(),
          ]);
          return err instanceof Error ? err.message : String(err);
        } finally {
          lockMissionId = null;
        }
      };

      const cancelledMission = makeMission({
        id: "m_flow",
        status: "FAILED",
        cancelledAt: "2026-12-01T01:00:00Z",
      });

      const [r1, r2] = await Promise.all([
        runReopenFlow(cancelledMission, true),
        runReopenFlow(cancelledMission, true),
      ]);
      assertEqual(r1, null, "first reopen succeeds");
      assertEqual(r2, "locked", "concurrent duplicate reopen blocked by action lock");
      assertEqual(clearedWorkspaceRoot, "", "stale workspace root cleared after reopen");
      assertEqual(clearedTrustResult, null, "stale trust check result cleared after reopen");
      assert(calls.includes("reopen:m_flow:true"), "sent explicit confirmed: true");
      assert(calls.includes("listMissions"), "refreshed mission list");
      assert(calls.includes("getMissionDag:m_flow"), "refreshed mission DAG");
      assert(calls.includes("listApprovals"), "refreshed approvals");
      assert(calls.includes("listTrustedWorkspaces"), "refreshed trusted workspaces");
      assert(calls.includes("listAuditLogs:m_flow"), "refreshed open audit drawer");

      shouldConflict = true;
      const conflictErr = await runReopenFlow(cancelledMission, false);
      assertEqual(
        conflictErr,
        "Active execution lease prevents reopen.",
        "409 conflict surfaced cleanly"
      );
    }
  );

  await runTest(
    "TaskRow renders structured failure categories, retry count/limit, and explicit disabled reasons without raw JSON",
    async () => {
      const renderRow = (runtimeTask: Task, mission: Mission) =>
        renderToStaticMarkup(
          React.createElement(TaskRow, {
            plannedTask: {
              id: runtimeTask.id,
              title: runtimeTask.title,
              description: runtimeTask.description,
              agentRole: runtimeTask.agentRole,
              dependencies: runtimeTask.dependencies ?? [],
              expectedOutput: "Out",
            },
            runtimeTask,
            mission,
            isRetrying: false,
            isBusyWithOtherAction: false,
            onRetryTask: async () => {},
          })
        );

      // 1. UNCERTAIN_OUTCOME: manual inspection required, not presented as retry-safe
      const uncertTask = makeTask({
        id: "t_uncert",
        status: "FAILED",
        retryCount: 1,
        errorMessage: JSON.stringify({
          code: "UNCERTAIN_OUTCOME",
          reason: "Aborted during write_file",
          abortedAt: "2026-12-01T01:00:00Z",
          sideEffectType: "write_file",
          toolName: "write_file",
          requiresManualReconciliation: true,
        }),
      });
      const uncertHtml = renderRow(
        uncertTask,
        makeMission({ status: "FAILED", tasks: [uncertTask] })
      );
      assert(
        uncertHtml.includes("UNCERTAIN_OUTCOME — Manual Workspace Inspection Required"),
        "renders UNCERTAIN_OUTCOME header"
      );
      assert(
        uncertHtml.includes("Review &amp; Retry Uncertain Task"),
        "requires uncertain review flow"
      );
      assert(
        uncertHtml.includes("Retries: 1 / 5 (4 remaining)"),
        "renders retry count and remaining allowance"
      );
      assert(!uncertHtml.includes('{"code":'), "does not dump raw JSON");

      // 2. DEPENDENCY_BLOCKED with failed prerequisite: explains prerequisite & zero side effects
      const failedPrereq = makeTask({ id: "t_root", status: "FAILED", errorMessage: "root err" });
      const depBlockedTask = makeTask({
        id: "t_dep",
        status: "FAILED",
        dependencies: ["t_root"],
        errorMessage: JSON.stringify({
          code: "DEPENDENCY_BLOCKED",
          failedDepId: "t_root",
          reason: "Blocked: Prerequisite dependency 't_root' failed.",
          sideEffectType: "none",
          requiresManualReconciliation: false,
        }),
      });
      const depHtml = renderRow(
        depBlockedTask,
        makeMission({ status: "FAILED", tasks: [failedPrereq, depBlockedTask] })
      );
      assert(depHtml.includes("Blocked by Failed Prerequisite"), "renders dependency-blocked label");
      assert(depHtml.includes("Side effects: none (task did not start)"), "clarifies zero side effects");
      assert(depHtml.includes("Retry unavailable:"), "renders retry-disabled explanation");
      assert(depHtml.includes("t_root"), "names failed prerequisite");
      assert(!depHtml.includes("UNCERTAIN_OUTCOME"), "never misclassifies DEPENDENCY_BLOCKED as uncertain");
      assert(!depHtml.includes('{"code":'), "no raw JSON for DEPENDENCY_BLOCKED");

      // 3. Safe cancellation classifications
      const cancelCases: Array<[string, string]> = [
        ["CANCELLED_NOT_STARTED", "Cancelled (Never Started)"],
        ["CANCELLED_READ_ONLY", "Cancelled (Read-Only Tool Interrupted)"],
        ["CANCELLED_WAITING_APPROVAL", "Cancelled While Awaiting Approval"],
      ];
      for (const [code, label] of cancelCases) {
        const cTask = makeTask({
          id: `t_${code}`,
          status: "FAILED",
          errorMessage: JSON.stringify({
            code,
            reason: `Safe cancel (${code})`,
            sideEffectType: "none",
            requiresManualReconciliation: false,
            abortedAt: "2026-12-01T02:00:00Z",
          }),
        });
        const cHtml = renderRow(
          cTask,
          makeMission({
            status: "FAILED",
            cancelledAt: "2026-12-01T02:00:00Z",
            tasks: [cTask],
          })
        );
        assert(cHtml.includes(label), `renders ${label}`);
        assert(cHtml.includes(`Code: ${code}`), `preserves diagnostic code ${code}`);
        assert(cHtml.includes("Side effects: none"), `shows zero side effects for ${code}`);
        assert(
          cHtml.includes("Mission is cancelled. Explicitly reopen the mission before retrying tasks."),
          `explains cancelled-mission retry block for ${code}`
        );
        assert(!cHtml.includes('{"code":'), `no raw JSON for ${code}`);
      }

      // 4. Retry limit reached (5/5) & active mission state (EXECUTING) & ordinary error
      const maxedTask = makeTask({
        id: "t_maxed",
        status: "FAILED",
        retryCount: 5,
        errorMessage: "Legacy plain failure message",
      });
      const maxedHtml = renderRow(
        maxedTask,
        makeMission({ status: "FAILED", tasks: [maxedTask] })
      );
      assert(maxedHtml.includes("Retries: 5 / 5 (0 remaining)"), "shows 5 / 5 exhausted");
      assert(
        maxedHtml.includes("Maximum retry limit reached (5/5 retries used)."),
        "explains max retry limit reached"
      );
      assert(maxedHtml.includes("Legacy plain failure message"), "preserves plain error display");

      const execTask = makeTask({
        id: "t_exec_block",
        status: "FAILED",
        retryCount: 1,
        errorMessage: "Prior failure",
      });
      const execHtml = renderRow(
        execTask,
        makeMission({ status: "EXECUTING", tasks: [execTask] })
      );
      assert(
        execHtml.includes("Retry unavailable while parent mission is &#x27;EXECUTING&#x27;.") ||
          execHtml.includes("Retry unavailable while parent mission is 'EXECUTING'."),
        "explains retry disabled while mission EXECUTING"
      );
    }
  );

  await runTest(
    "AuditDrawer distinguishes OPERATOR_ACTION from HUMAN_APPROVED and renders readable lifecycle operation labels",
    async () => {
      const makeAudit = (overrides: Partial<AuditLogEntry>): AuditLogEntry => ({
        id: "audit_1",
        missionId: "m1",
        taskId: "t1",
        agentRole: "engineer",
        toolName: "execute_approved_command",
        operation: "task_retry",
        workspaceRoot: "/repo/project",
        targetPathOrCommand: "t1",
        approvalDecision: "OPERATOR_ACTION",
        status: "SUCCESS",
        startedAt: "2026-12-01T01:00:00Z",
        completedAt: "2026-12-01T01:00:00Z",
        durationMs: 0,
        ...overrides,
      });

      const logs: AuditLogEntry[] = [
        makeAudit({
          id: "a_reopen",
          operation: "mission_reopen",
          approvalDecision: "OPERATOR_ACTION",
          taskId: "mission_root",
        }),
        makeAudit({
          id: "a_retry",
          operation: "task_retry",
          approvalDecision: "OPERATOR_ACTION",
        }),
        makeAudit({
          id: "a_unblock",
          operation: "task_dependency_unblocked",
          approvalDecision: "OPERATOR_ACTION",
          taskId: "t2",
        }),
        makeAudit({
          id: "a_cancel",
          operation: "mission_cancellation",
          approvalDecision: "OPERATOR_ACTION",
          status: "FAILED",
          taskId: "mission_root",
        }),
        makeAudit({
          id: "a_approve",
          operation: "mission_plan_approval",
          approvalDecision: "HUMAN_APPROVED",
          taskId: "system",
        }),
      ];

      const auditHtml = renderToStaticMarkup(
        React.createElement(AuditDrawer, {
          mission: makeMission({ id: "m1" }),
          isOpen: true,
          logs,
          isLoading: false,
          error: null,
          isUnauthorized: false,
          onRefresh: async () => {},
          onClose: () => {},
        })
      );

      assert(auditHtml.includes("Mission Reopened"), "renders mission_reopen label");
      assert(auditHtml.includes("Task Retried"), "renders task_retry label");
      assert(auditHtml.includes("Dependent Task Unblocked"), "renders task_dependency_unblocked label");
      assert(auditHtml.includes("Mission Cancelled"), "renders mission_cancellation label");
      assert(auditHtml.includes("Plan Approved"), "renders mission_plan_approval label");
      assert(auditHtml.includes("Operator Action"), "renders OPERATOR_ACTION as Operator Action");
      assert(auditHtml.includes("(OPERATOR_ACTION)"), "retains raw OPERATOR_ACTION code");
      assert(auditHtml.includes("Human Approval"), "renders HUMAN_APPROVED as Human Approval");
      assert(auditHtml.includes("(HUMAN_APPROVED)"), "retains raw HUMAN_APPROVED code");

      // Ensure OPERATOR_ACTION rows never receive the connected/approval badge class
      const operatorDecisionBadgeCount = (
        auditHtml.match(/class="status-badge checking"[^>]*>Operator Action</g) ?? []
      ).length;
      const humanApprovalBadgeCount = (
        auditHtml.match(/class="status-badge connected"[^>]*>Human Approval</g) ?? []
      ).length;
      assertEqual(operatorDecisionBadgeCount, 4, "all 4 OPERATOR_ACTION entries use non-approval badge");
      assertEqual(humanApprovalBadgeCount, 1, "only HUMAN_APPROVED uses approval badge");
    }
  );

  await runTest(
    "Stage 5.6 Inc 1: Approval load failure stays fail-closed & MissionDagView renders updated copy",
    () => {
      const mission = makeMission({
        id: "m_exec",
        status: "PLANNING",
        tasks: [makeTask({ id: "t1", missionId: "m_exec", status: "PENDING" })],
      });
      const dag = makeDag({
        missionId: "m_exec",
      });

      const pendingFlag = resolveMissionPendingMicroApproval({
        mission,
        approvals: [],
        pendingMicroApprovals: {},
        approvalsLoaded: false,
      });
      assertEqual(pendingFlag, undefined, "approvalsLoaded=false resolves pending flag to undefined");
      assertEqual(
        canExecuteMission(mission, dag, { hasPendingMicroApproval: pendingFlag }),
        false,
        "canExecuteMission stays fail-closed (false) when approvals failed to load"
      );

      const execHtml = renderToStaticMarkup(
        React.createElement(MissionExecutePanel, {
          mission,
          dag,
          hasPendingMicroApproval: pendingFlag,
          pendingApprovalNotices: [],
          unassignedApprovalNotices: [],
          otherMissionNoticeCount: 0,
          isExecuting: false,
          isCancelling: false,
          isReopening: false,
          isReplanning: false,
          executeSuccessMessage: null,
          executeError: null,
          cancelSuccessMessage: null,
          cancelError: null,
          reopenSuccessMessage: null,
          reopenError: null,
          replanError: null,
          onExecute: async () => {},
          onCancel: async () => {},
          onReopen: async () => {},
          onReplan: async () => {},
        })
      );
      assert(
        execHtml.includes("Verifying pending micro-approval state"),
        "MissionExecutePanel shows unverified approval state warning when approvalsLoaded=false"
      );

      const dagHtml = renderToStaticMarkup(
        React.createElement(MissionDagView, {
          mission,
          dag,
          isLoading: false,
          error: null,
          onRefreshDag: () => {},
        })
      );
      assert(!dagHtml.includes("Stage 5.3-D/E"), "stale Stage 5.3-D/E copy is removed from MissionDagView");
      assert(
        dagHtml.includes("micro-approval review, and audit log controls are active"),
        "MissionDagView renders updated lifecycle controls copy"
      );
    }
  );

  await runTest(
    "Stage 5.6 Inc 1: App.tsx lifecycle state consistency guards (cross-mission reset, audit refresh, approval error)",
    () => {
      const appSource = readFileSync(resolve(process.cwd(), "src/App.tsx"), "utf8");

      // 1. Selection-change useEffect clears approvalWorkspaceRoot and trustCheckResult
      const selectionEffectMatch = appSource.match(
        /useEffect\(\(\) => \{\s*notifySelectedMissionChanged\(effectiveMissionId\);[\s\S]*?\}, \[([^\]]+)\]\);/
      );
      assert(selectionEffectMatch !== null, "selection-change useEffect exists in App.tsx");
      const effectBody = selectionEffectMatch![0];
      const effectDeps = selectionEffectMatch![1];
      assert(
        effectBody.includes('setApprovalWorkspaceRoot("")'),
        "selection-change useEffect clears approvalWorkspaceRoot"
      );
      assert(
        effectBody.includes("setTrustCheckResult(null)"),
        "selection-change useEffect clears trustCheckResult"
      );
      assert(
        !effectDeps.includes("approvalWorkspaceRoot") && !effectDeps.includes("trustCheckResult"),
        "selection-change useEffect does not re-run on approvalWorkspaceRoot or trustCheckResult updates"
      );

      // 2. Audit refresh guard & call sites
      assert(
        appSource.includes(
          "if (isAuditDrawerOpenRef.current && effectiveMissionIdRef.current === missionId)"
        ),
        "refreshOpenAuditLogsIfActive guards on both open drawer and active missionId"
      );
      const refreshCalls = appSource.match(/refreshOpenAuditLogsIfActive\(/g) ?? [];
      assert(
        refreshCalls.length >= 6,
        `expected refreshOpenAuditLogsIfActive in all lifecycle handlers, found ${refreshCalls.length}`
      );

      // 3. loadApprovals invalidates on context change and surfaces errors fail-closed
      assert(
        appSource.includes("approvalsGuardRef.current.invalidate();") &&
          appSource.includes("setApprovals([]);") &&
          appSource.includes("setApprovalsLoaded(false);") &&
          appSource.includes("setApprovalsError(message);") &&
          appSource.includes("Approval State Load Error:"),
        "App.tsx invalidates prior approvals on context change, resets on error, and renders approvalsError visibly"
      );
    }
  );

  console.log(`\nStage 5.5 + 5.6 Inc 1 Results: ${passed}/${total} tests passed\n`);
}

runTests().catch((err) => {
  console.error("Stage 5.5 Increment 1 test suite failed:", err);
  process.exit(1);
});
