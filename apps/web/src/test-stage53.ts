import type { ApprovalRequest, AuditLogEntry, Mission, MissionDagResponse, Task } from "@chief/types";
import { ChiefApiError } from "./api/client";
import {
  MAX_AUDIT_METADATA_PREVIEW_CHARS,
  MICRO_APPROVAL_PREVIEW_CHARS,
  buildMicroApprovalDecisionPayload,
  buildReplanPayload,
  buildRetryPayload,
  canApproveMicroApproval,
  canAutoResumeAfterRetry,
  canCancelMission,
  canExecuteMission,
  canRejectMicroApproval,
  canRetryTask,
  classifyAuditLoadError,
  createLatestRequestGuard,
  extractAuditActor,
  filterAuditLogsForMission,
  formatApprovalPayloadPreview,
  formatAuditTextPreview,
  getMicroApprovalLifecycleStatus,
  getStaleResolvedApprovalIds,
  hasValidApprovalPayload,
  isMissionCancelled,
  isStaleApprovalDecisionError,
  isUncertainOutcome,
  parseUncertainOutcome,
  resolveMissionPendingMicroApproval,
  resolveReplanCompletionSelection,
  sanitizeAuditMetadataText,
  shouldApplyApprovalDecisionFeedback,
} from "./state/missionControl";
import {
  createInitialSessionState,
  getOtherMissionMicroApprovals,
  getPendingMicroApprovalsForMission,
  getUnassignedMicroApprovals,
  sessionReducer,
} from "./state/session";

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
    title: "Inspect repo",
    description: "Inspect files",
    agentRole: "researcher",
    status: "PENDING",
    sequenceOrder: 0,
    dependencies: [],
    expectedOutput: "Report",
    createdAt: "2026-11-29T00:00:00Z",
    ...overrides,
  };
}

function makeMission(overrides?: Partial<Mission>): Mission {
  return {
    id: "m1",
    title: "Test Mission",
    objective: "Inspect repository files",
    summary: "Summary",
    status: "PLANNING",
    tasks: [makeTask()],
    workspaceRoot: "/repo/project",
    planHash: "a".repeat(64),
    approvedAt: "2026-11-29T00:00:00Z",
    approvedBy: "static:local-operator",
    executionScope: "read_only",
    approvalAuditId: "audit_appr_1",
    createdAt: "2026-11-29T00:00:00Z",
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
        title: "Inspect repo",
        description: "Inspect files",
        agentRole: "researcher",
        dependencies: [],
        expectedOutput: "Report",
      },
    ],
    ...overrides,
  };
}

async function runStage53Tests() {
  console.log("\n=======================================================");
  console.log("  CHIEF Milestone 4 — Phase 4.4 Stage 5.3-A Helper Tests");
  console.log("  Execution, Cancel, Uncertain Retry, Micro-Approval");
  console.log("=======================================================\n");

  let passed = 0;
  let total = 0;

  async function runTest(name: string, fn: () => Promise<void> | void) {
    total++;
    const label = `[TEST ${total}] ${name}... `;
    try {
      await fn();
      console.log(`${label}PASSED`);
      passed++;
    } catch (err) {
      console.log(`${label}FAILED`);
      console.error(err);
      throw err;
    }
  }

  await runTest("canExecuteMission, canCancelMission, isMissionCancelled, and buildReplanPayload enforce preconditions", () => {
    const approvedMission = makeMission();
    const matchingDag = makeDag();

    assertEqual(
      canExecuteMission(approvedMission, matchingDag),
      false,
      "PLANNING blocked when hasPendingMicroApproval is undefined (fail-closed)"
    );
    assertEqual(
      canExecuteMission(approvedMission, matchingDag, { hasPendingMicroApproval: true }),
      false,
      "PLANNING blocked when hasPendingMicroApproval is true"
    );
    assertEqual(
      canExecuteMission(approvedMission, matchingDag, { hasPendingMicroApproval: false }),
      true,
      "PLANNING executes only when hasPendingMicroApproval is explicitly false"
    );
    assertEqual(
      canExecuteMission(approvedMission, matchingDag, {
        isExecuting: true,
        hasPendingMicroApproval: false,
      }),
      false,
      "duplicate execute blocked while in-flight"
    );
    assertEqual(
      canExecuteMission(approvedMission, makeDag({ planHash: "b".repeat(64) }), {
        hasPendingMicroApproval: false,
      }),
      false,
      "stale planHash blocks execution"
    );
    assertEqual(
      canExecuteMission(approvedMission, makeDag({ missionId: "m2" }), {
        hasPendingMicroApproval: false,
      }),
      false,
      "cross-mission DAG blocks execution"
    );
    assertEqual(
      canExecuteMission(makeMission({ approvedAt: undefined, planHash: undefined }), matchingDag, {
        hasPendingMicroApproval: false,
      }),
      false,
      "unapproved mission cannot execute"
    );

    const executingMission = makeMission({ status: "EXECUTING" });
    assertEqual(
      canExecuteMission(executingMission, matchingDag, { hasPendingMicroApproval: false }),
      false,
      "already EXECUTING cannot duplicate-execute"
    );
    assertEqual(canCancelMission(executingMission), true, "EXECUTING can be cancelled");
    const waitingMission = makeMission({
      status: "WAITING_APPROVAL",
      tasks: [makeTask({ status: "WAITING_APPROVAL", currentApprovalId: "appr_1" })],
    });
    assertEqual(
      canExecuteMission(waitingMission, matchingDag),
      false,
      "WAITING_APPROVAL blocked when hasPendingMicroApproval is undefined (fail-closed)"
    );
    assertEqual(
      canExecuteMission(waitingMission, matchingDag, { hasPendingMicroApproval: true }),
      false,
      "WAITING_APPROVAL blocked when hasPendingMicroApproval is true"
    );
    assertEqual(
      canExecuteMission(waitingMission, matchingDag, { hasPendingMicroApproval: false }),
      true,
      "WAITING_APPROVAL allowed only when hasPendingMicroApproval is explicitly false"
    );
    assertEqual(canCancelMission(waitingMission), true, "WAITING_APPROVAL can be cancelled");
    assertEqual(canCancelMission(makeMission({ status: "COMPLETED" })), false, "COMPLETED cannot be cancelled");
    assertEqual(canCancelMission(executingMission, { isCancelling: true }), false, "duplicate cancel blocked");

    const cancelledMission = makeMission({
      status: "FAILED",
      cancelledAt: "2026-11-29T01:00:00Z",
    });
    assertEqual(isMissionCancelled(cancelledMission), true, "cancelled FAILED mission detected");
    assertEqual(
      canExecuteMission(cancelledMission, matchingDag, { hasPendingMicroApproval: false }),
      false,
      "cancelled mission cannot execute"
    );

    assertEqual(
      resolveMissionPendingMicroApproval({
        mission: approvedMission,
        approvals: [],
        pendingMicroApprovals: {},
        approvalsLoaded: false,
      }),
      undefined,
      "unloaded approvals returns undefined (fail-closed)"
    );
    assertEqual(
      resolveMissionPendingMicroApproval({
        mission: approvedMission,
        approvals: [],
        pendingMicroApprovals: {},
        approvalsLoaded: true,
      }),
      false,
      "loaded empty approvals returns false"
    );
    assertEqual(
      resolveMissionPendingMicroApproval({
        mission: approvedMission,
        approvals: [],
        pendingMicroApprovals: {
          appr_sse: {
            approvalId: "appr_sse",
            taskId: "t1",
            missionId: "m1",
            actionType: "file_write",
            description: "Write",
            riskLevel: "MEDIUM",
            timestamp: "2026-11-29T12:00:00Z",
          },
        },
        approvalsLoaded: false,
      }),
      true,
      "SSE notice immediately returns true even before listApprovals finishes"
    );

    const replan = buildReplanPayload(cancelledMission);
    assertEqual(replan.objective, cancelledMission.objective, "replan preserves objective");
    assertEqual(replan.title, cancelledMission.title, "replan preserves title");
    assert(!("workspaceRoot" in replan), "replan does not carry workspaceRoot");
    assert(!("planHash" in replan), "replan does not carry planHash");
    assert(!("approvedAt" in replan), "replan does not carry approvedAt");
    assert(!("executionScope" in replan), "replan does not carry executionScope");
  });

  await runTest("parseUncertainOutcome, isUncertainOutcome, and canRetryTask handle both abortedAt and interruptedAt payloads", () => {
    const cancelUncertainTask = makeTask({
      status: "FAILED",
      errorMessage: JSON.stringify({
        code: "UNCERTAIN_OUTCOME",
        reason: "Task aborted due to mission cancellation while in-flight.",
        sideEffectType: "write_file",
        requiresManualReconciliation: true,
        abortedAt: "2026-11-29T01:00:00Z",
      }),
    });

    const parsedCancel = parseUncertainOutcome(cancelUncertainTask);
    assert(parsedCancel !== null, "parses cancellation UNCERTAIN_OUTCOME");
    assertEqual(parsedCancel.sideEffectType, "write_file", "extracts sideEffectType");
    assertEqual(parsedCancel.interruptedAt, "2026-11-29T01:00:00Z", "falls back to abortedAt");
    assertEqual(isUncertainOutcome(cancelUncertainTask), true, "isUncertainOutcome true");

    const rebootUncertainTask = makeTask({
      status: "FAILED",
      errorMessage: JSON.stringify({
        code: "UNCERTAIN_OUTCOME",
        reason: "Server terminated abruptly.",
        interruptedAt: "2026-11-29T02:00:00Z",
        sideEffectType: "run_approved_verification",
        requiresManualReconciliation: true,
      }),
    });
    assertEqual(
      parseUncertainOutcome(rebootUncertainTask)?.interruptedAt,
      "2026-11-29T02:00:00Z",
      "extracts interruptedAt"
    );

    const normalFailedTask = makeTask({
      status: "FAILED",
      errorMessage: "Command exited with code 1",
    });
    assertEqual(parseUncertainOutcome(normalFailedTask), null, "normal failure is not uncertain");
    assertEqual(isUncertainOutcome(normalFailedTask), false, "isUncertainOutcome false");

    assertEqual(canRetryTask(normalFailedTask, makeMission({ status: "FAILED" })), true, "normal failed task retryable");
    assertEqual(
      canRetryTask(
        normalFailedTask,
        makeMission({ status: "FAILED", cancelledAt: "2026-11-29T01:00:00Z" })
      ),
      false,
      "tasks on cancelled terminal mission are not retryable"
    );
    assertEqual(canRetryTask(makeTask({ status: "DONE" })), false, "DONE task not retryable");
  });

  await runTest("buildRetryPayload and canAutoResumeAfterRetry enforce safe retry and auto-execute rules", () => {
    const normalFailed = makeTask({ id: "t_norm", status: "FAILED", errorMessage: "Lint failed" });
    const normalPayload = buildRetryPayload(normalFailed, { confirmed: true });
    assertEqual(normalPayload.confirmed, true, "normal retry confirmed");
    assert(!("acknowledgedUncertainSideEffects" in normalPayload), "normal retry omits uncertain flag");

    assertThrows(() => buildRetryPayload(normalFailed, { confirmed: false }), "requires confirmed: true");

    const uncertainFailed = makeTask({
      id: "t_unc",
      status: "FAILED",
      errorMessage: JSON.stringify({
        code: "UNCERTAIN_OUTCOME",
        reason: "Interrupted write",
        sideEffectType: "write_file",
        requiresManualReconciliation: true,
        interruptedAt: "2026-11-29T00:00:00Z",
      }),
    });

    assertThrows(
      () => buildRetryPayload(uncertainFailed, { confirmed: true }),
      "uncertain retry rejects missing acknowledgments"
    );
    assertThrows(
      () =>
        buildRetryPayload(uncertainFailed, {
          confirmed: true,
          acknowledgedTaskId: "wrong_id",
          acknowledgedUncertainSideEffects: true,
        }),
      "uncertain retry rejects mismatched task ID"
    );

    const uncertainPayload = buildRetryPayload(uncertainFailed, {
      confirmed: true,
      acknowledgedTaskId: "t_unc",
      acknowledgedUncertainSideEffects: true,
    });
    assertEqual(uncertainPayload.confirmed, true, "uncertain confirmed");
    assertEqual(uncertainPayload.acknowledgedTaskId, "t_unc", "uncertain task ID bound");
    assertEqual(
      uncertainPayload.acknowledgedUncertainSideEffects,
      true,
      "uncertain side-effect flag set"
    );

    const mission = makeMission();
    const dag = makeDag();
    assertEqual(
      canAutoResumeAfterRetry({ mission, dag, wasUncertain: false }),
      false,
      "fail-closed when hasPendingMicroApproval and isWorkspaceTrusted are undefined"
    );
    assertEqual(
      canAutoResumeAfterRetry({
        mission,
        dag,
        wasUncertain: false,
        hasPendingMicroApproval: false,
        isWorkspaceTrusted: false,
      }),
      false,
      "untrusted workspace blocks auto-resume"
    );
    assertEqual(
      canAutoResumeAfterRetry({
        mission,
        dag,
        wasUncertain: false,
        hasPendingMicroApproval: false,
        isWorkspaceTrusted: true,
      }),
      true,
      "normal retry on approved, trusted mission with matching planHash and no pending micro-approval may auto-resume"
    );
    assertEqual(
      canAutoResumeAfterRetry({
        mission,
        dag,
        wasUncertain: true,
        hasPendingMicroApproval: false,
        isWorkspaceTrusted: true,
      }),
      false,
      "uncertain retry never auto-calls /execute"
    );
    assertEqual(
      canAutoResumeAfterRetry({
        mission: makeMission({ approvedAt: undefined }),
        dag,
        wasUncertain: false,
        hasPendingMicroApproval: false,
        isWorkspaceTrusted: true,
      }),
      false,
      "missing approval blocks auto-resume"
    );
    assertEqual(
      canAutoResumeAfterRetry({
        mission,
        dag: makeDag({ planHash: "f".repeat(64) }),
        wasUncertain: false,
        hasPendingMicroApproval: false,
        isWorkspaceTrusted: true,
      }),
      false,
      "stale planHash blocks auto-resume"
    );
    assertEqual(
      canAutoResumeAfterRetry({
        mission: makeMission({ cancelledAt: "2026-11-29T01:00:00Z" }),
        dag,
        wasUncertain: false,
        hasPendingMicroApproval: false,
        isWorkspaceTrusted: true,
      }),
      false,
      "cancelled mission blocks auto-resume"
    );
    assertEqual(
      canAutoResumeAfterRetry({
        mission,
        dag,
        wasUncertain: false,
        hasPendingMicroApproval: true,
        isWorkspaceTrusted: true,
      }),
      false,
      "pending micro-approval blocks auto-resume"
    );
    assertEqual(
      canAutoResumeAfterRetry({
        mission: makeMission({
          status: "PLANNING",
          tasks: [makeTask({ status: "WAITING_APPROVAL", currentApprovalId: "appr_1" })],
        }),
        dag,
        wasUncertain: false,
        hasPendingMicroApproval: false,
        isWorkspaceTrusted: true,
      }),
      false,
      "task in WAITING_APPROVAL blocks auto-resume"
    );
    assertEqual(
      canAutoResumeAfterRetry({
        mission: makeMission({ status: "WAITING_APPROVAL" }),
        dag,
        wasUncertain: false,
        hasPendingMicroApproval: false,
        isWorkspaceTrusted: true,
      }),
      false,
      "WAITING_APPROVAL mission status blocks auto-resume"
    );
  });

  await runTest("micro-approval payload preview, full-payload review gate, and reject behavior", () => {
    const longPayload = JSON.stringify({ path: "src/app.ts", content: "x".repeat(700) });
    const preview = formatApprovalPayloadPreview(longPayload);
    assertEqual(preview.isTruncated, true, "long payload is truncated");
    assertEqual(preview.preview.length, MICRO_APPROVAL_PREVIEW_CHARS, "truncated to 500 chars");

    const shortPreview = formatApprovalPayloadPreview('{"path":"a.ts"}');
    assertEqual(shortPreview.isTruncated, false, "short payload not truncated");

    const nowMs = Date.parse("2026-11-29T12:00:00Z");
    const activeApproval: ApprovalRequest = {
      id: "approval_1",
      taskId: "t1",
      actionType: "file_write",
      description: "Write src/app.ts",
      payload: longPayload,
      payloadHash: "c".repeat(64),
      workspaceRoot: "/repo/project",
      riskLevel: "MEDIUM",
      status: "PENDING",
      createdAt: "2026-11-29T11:55:00Z",
      expiresAt: "2026-11-29T12:05:00Z",
    };

    assertEqual(
      canApproveMicroApproval({ approval: activeApproval, fullPayloadReviewed: false, nowMs }),
      false,
      "Approve disabled until full payload reviewed"
    );
    assertEqual(
      canRejectMicroApproval({ approval: activeApproval, nowMs }),
      true,
      "Reject enabled without full-payload checkbox"
    );
    assertEqual(
      canApproveMicroApproval({ approval: activeApproval, fullPayloadReviewed: true, nowMs }),
      true,
      "Approve enabled once full payload reviewed"
    );

    const expiredApproval: ApprovalRequest = {
      ...activeApproval,
      expiresAt: "2026-11-29T11:59:00Z",
    };
    assertEqual(
      canApproveMicroApproval({ approval: expiredApproval, fullPayloadReviewed: true, nowMs }),
      false,
      "Expired approval cannot be approved"
    );
    assertEqual(
      canRejectMicroApproval({ approval: expiredApproval, nowMs }),
      false,
      "Expired approval cannot be rejected"
    );

    assertThrows(
      () =>
        buildMicroApprovalDecisionPayload({
          decision: "APPROVED",
          approval: activeApproval,
          fullPayloadReviewed: false,
        }),
      "blocks APPROVED payload build without review checkbox"
    );

    const approveBody = buildMicroApprovalDecisionPayload({
      decision: "APPROVED",
      approval: activeApproval,
      fullPayloadReviewed: true,
    });
    assertEqual(approveBody.decision, "APPROVED", "approve decision");
    assertEqual(approveBody.expectedPayload, longPayload, "binds full expectedPayload");

    const rejectBody = buildMicroApprovalDecisionPayload({
      decision: "REJECTED",
      approval: activeApproval,
      fullPayloadReviewed: false,
    });
    assertEqual(rejectBody.decision, "REJECTED", "reject decision allowed without review checkbox");
    assertEqual(rejectBody.expectedPayload, undefined, "reject does not require expectedPayload");
  });

  await runTest("sessionReducer preserves concurrent pending micro-approvals, enforces mission-scoped drawer, and clears on auth teardown", () => {
    let state = createInitialSessionState();
    state = sessionReducer(state, {
      type: "BOOTSTRAP_SUCCESS",
      payload: { authMode: "static", token: "tok-123" },
    });

    // 1. Event for another mission -> notice recorded, drawer stays closed
    state = sessionReducer(state, {
      type: "MICRO_APPROVAL_PENDING",
      selectedMissionId: "m1",
      approval: {
        approvalId: "appr_other",
        taskId: "t_other",
        missionId: "m2",
        actionType: "command_exec",
        description: "Run verification",
        riskLevel: "HIGH",
        timestamp: "2026-11-29T12:00:00Z",
      },
    });
    assertEqual(state.pendingMicroApprovals["appr_other"]?.approvalId, "appr_other", "other-mission notice stored");
    assertEqual(state.isMicroApprovalDrawerOpen, false, "drawer does not auto-open for other mission");
    assertEqual(getOtherMissionMicroApprovals(state.pendingMicroApprovals, "m1").length, 1, "1 other-mission notice");

    // 2. Event for selected mission -> drawer auto-opens without overwriting appr_other
    state = sessionReducer(state, {
      type: "MICRO_APPROVAL_PENDING",
      selectedMissionId: "m1",
      approval: {
        approvalId: "appr_selected",
        taskId: "t1",
        missionId: "m1",
        actionType: "file_write",
        description: "Write file",
        riskLevel: "MEDIUM",
        timestamp: "2026-11-29T12:01:00Z",
      },
    });
    assertEqual(Object.keys(state.pendingMicroApprovals).length, 2, "both concurrent approvals preserved");
    assertEqual(state.activeMicroApprovalId, "appr_selected", "selected-mission approval active");
    assertEqual(state.isMicroApprovalDrawerOpen, true, "drawer auto-opens for selected mission");
    assertEqual(getPendingMicroApprovalsForMission(state.pendingMicroApprovals, "m1").length, 1, "m1 has 1 pending approval");

    // 3. Another event for m2 arrives while m1's drawer is open -> preserved without closing/hijacking m1's drawer
    state = sessionReducer(state, {
      type: "MICRO_APPROVAL_PENDING",
      selectedMissionId: "m1",
      approval: {
        approvalId: "appr_m2_b",
        taskId: "t_m2_b",
        missionId: "m2",
        actionType: "file_write",
        description: "Write m2 file",
        riskLevel: "LOW",
        timestamp: "2026-11-29T12:01:30Z",
      },
    });
    assertEqual(Object.keys(state.pendingMicroApprovals).length, 3, "third concurrent approval preserved");
    assertEqual(state.activeMicroApprovalId, "appr_selected", "m1 drawer stays on m1 approval");
    assertEqual(state.isMicroApprovalDrawerOpen, true, "m1 drawer stays open");

    // 3b. Another event for m1 arrives while m1's drawer is ALREADY open -> preserved, does NOT silently replace activeMicroApprovalId
    state = sessionReducer(state, {
      type: "MICRO_APPROVAL_PENDING",
      selectedMissionId: "m1",
      approval: {
        approvalId: "appr_m1_second",
        taskId: "t2",
        missionId: "m1",
        actionType: "command_exec",
        description: "Second m1 approval",
        riskLevel: "HIGH",
        timestamp: "2026-11-29T12:01:45Z",
      },
    });
    assertEqual(Object.keys(state.pendingMicroApprovals).length, 4, "fourth concurrent approval preserved");
    assertEqual(
      state.activeMicroApprovalId,
      "appr_selected",
      "incoming approval does not silently replace already-open active approval"
    );
    assertEqual(state.isMicroApprovalDrawerOpen, true, "drawer remains open");

    // Explicit switch to appr_m1_second updates activeMicroApprovalId
    state = sessionReducer(state, {
      type: "MICRO_APPROVAL_DRAWER_SET_OPEN",
      open: true,
      approvalId: "appr_m1_second",
      selectedMissionId: "m1",
    });
    assertEqual(state.activeMicroApprovalId, "appr_m1_second", "explicit switch updates active approval");

    // 4. Switching selected mission to m2 closes m1's drawer while preserving all notices
    state = sessionReducer(state, {
      type: "SELECTED_MISSION_CHANGED",
      selectedMissionId: "m2",
    });
    assertEqual(state.isMicroApprovalDrawerOpen, false, "switching away from m1 closes m1 drawer");
    assertEqual(state.activeMicroApprovalId, null, "active approval cleared on mission switch");
    assertEqual(Object.keys(state.pendingMicroApprovals).length, 4, "all pending notices preserved after switch");

    // 5. Cannot open m1's approval drawer while m2 is selected
    state = sessionReducer(state, {
      type: "MICRO_APPROVAL_DRAWER_SET_OPEN",
      open: true,
      approvalId: "appr_selected",
      selectedMissionId: "m2",
    });
    assertEqual(state.isMicroApprovalDrawerOpen, false, "cannot open drawer for non-selected mission");

    // 6. Can open m2's approval drawer while m2 is selected; closing preserves notices
    state = sessionReducer(state, {
      type: "MICRO_APPROVAL_DRAWER_SET_OPEN",
      open: true,
      approvalId: "appr_other",
      selectedMissionId: "m2",
    });
    assertEqual(state.isMicroApprovalDrawerOpen, true, "opens drawer for matching selected mission m2");
    assertEqual(state.activeMicroApprovalId, "appr_other", "active approval set to appr_other");

    state = sessionReducer(state, {
      type: "MICRO_APPROVAL_DRAWER_SET_OPEN",
      open: false,
    });
    assertEqual(state.isMicroApprovalDrawerOpen, false, "closing drawer hides it");
    assertEqual(Object.keys(state.pendingMicroApprovals).length, 4, "closing drawer preserves notices");

    // 7. Resolving one approval removes only that approval and leaves others intact
    state = sessionReducer(state, {
      type: "MICRO_APPROVAL_DRAWER_SET_OPEN",
      open: true,
      approvalId: "appr_other",
      selectedMissionId: "m2",
    });
    state = sessionReducer(state, {
      type: "MICRO_APPROVAL_RESOLVED",
      approvalId: "appr_other",
    });
    assertEqual(Object.keys(state.pendingMicroApprovals).length, 3, "resolved only removes target approval");
    assertEqual(state.pendingMicroApprovals["appr_selected"]?.approvalId, "appr_selected", "m1 notice still intact");
    assertEqual(state.isMicroApprovalDrawerOpen, false, "resolving active approval closes drawer");

    // 8. Auth teardown (401) clears all pending notices and closes drawer
    state = sessionReducer(state, { type: "AUTH_EXPIRED_401", message: "Expired" });
    assertEqual(Object.keys(state.pendingMicroApprovals).length, 0, "401 clears pendingMicroApprovals");
    assertEqual(state.activeMicroApprovalId, null, "401 clears activeMicroApprovalId");
    assertEqual(state.isMicroApprovalDrawerOpen, false, "401 closes drawer");
  });

  await runTest("stale loadApprovals() response never resolves a newer SSE approval_required notice", () => {
    const approvalsGuard = createLatestRequestGuard();
    let sessionState = sessionReducer(createInitialSessionState(), {
      type: "BOOTSTRAP_SUCCESS",
      payload: { authMode: "static", token: "tok-123" },
    });

    const mission = makeMission();
    const dag = makeDag();

    // 1. Start loadApprovals() #1 with empty snapshot
    const seq1 = approvalsGuard.next();
    const snapshot1 = new Set(Object.keys(sessionState.pendingMicroApprovals));
    assertEqual(snapshot1.size, 0, "initial snapshot empty");

    // 2. SSE approval_required arrives while #1 is still in flight
    sessionState = sessionReducer(sessionState, {
      type: "MICRO_APPROVAL_PENDING",
      selectedMissionId: "m1",
      approval: {
        approvalId: "appr_new",
        taskId: "t1",
        missionId: "m1",
        actionType: "file_write",
        description: "Write file",
        riskLevel: "MEDIUM",
        timestamp: "2026-11-29T12:10:00Z",
      },
    });

    // 3. Older request #1 resolves with [] (does not contain appr_new)
    assertEqual(approvalsGuard.isCurrent(seq1), true, "seq1 is still current if #2 has not started");
    const staleResolved1 = getStaleResolvedApprovalIds({
      snapshotNoticeIds: snapshot1,
      fetchedApprovals: [],
    });
    assertEqual(staleResolved1.length, 0, "appr_new did not exist at seq1 start, so it is NOT resolved");
    assertEqual(
      sessionState.pendingMicroApprovals["appr_new"]?.approvalId,
      "appr_new",
      "appr_new remains pending"
    );
    const pendingFlagAfter1 = resolveMissionPendingMicroApproval({
      mission,
      approvals: [],
      pendingMicroApprovals: sessionState.pendingMicroApprovals,
      approvalsLoaded: true,
    });
    assertEqual(pendingFlagAfter1, true, "mission remains blocked");
    assertEqual(
      canExecuteMission(mission, dag, { hasPendingMicroApproval: pendingFlagAfter1 }),
      false,
      "execution remains blocked"
    );

    // 4. Subsequent fresh request #2 starts with appr_new in snapshot and resolves with [appr_new]
    const seq2 = approvalsGuard.next();
    assertEqual(approvalsGuard.isCurrent(seq1), false, "out-of-order seq1 invalidated once seq2 starts");
    assertEqual(approvalsGuard.isCurrent(seq2), true, "seq2 is current");
    const snapshot2 = new Set(Object.keys(sessionState.pendingMicroApprovals));
    const fetched2: ApprovalRequest[] = [
      {
        id: "appr_new",
        taskId: "t1",
        actionType: "file_write",
        description: "Write file",
        payload: "{}",
        payloadHash: "d".repeat(64),
        workspaceRoot: "/repo/project",
        riskLevel: "MEDIUM",
        status: "PENDING",
        createdAt: "2026-11-29T12:10:00Z",
        expiresAt: "2026-11-29T12:20:00Z",
      },
    ];
    assertEqual(
      getStaleResolvedApprovalIds({ snapshotNoticeIds: snapshot2, fetchedApprovals: fetched2 }).length,
      0,
      "appr_new present in seq2 response so still pending"
    );

    // 5. Fresh request #3 after backend resolves appr_new returns [] -> appr_new cleanly resolved
    approvalsGuard.next();
    const snapshot3 = new Set(Object.keys(sessionState.pendingMicroApprovals));
    const resolved3 = getStaleResolvedApprovalIds({
      snapshotNoticeIds: snapshot3,
      fetchedApprovals: [],
    });
    assertEqual(resolved3.length, 1, "seq3 detects appr_new is resolved");
    assertEqual(resolved3[0], "appr_new", "resolved ID is appr_new");
    sessionState = sessionReducer(sessionState, {
      type: "MICRO_APPROVAL_RESOLVED",
      approvalId: resolved3[0],
    });
    assertEqual(
      resolveMissionPendingMicroApproval({
        mission,
        approvals: [],
        pendingMicroApprovals: sessionState.pendingMicroApprovals,
        approvalsLoaded: true,
      }),
      false,
      "after seq3 reconciliation, mission is no longer blocked"
    );
  });

  await runTest("resolveReplanCompletionSelection prevents switching selection when user changed missions mid-flight", () => {
    assertEqual(
      resolveReplanCompletionSelection({
        originMissionId: "m_cancelled",
        currentSelectedMissionId: "m_other",
        newMissionId: "m_replanned",
      }),
      null,
      "does not switch away from m_other if user switched during re-plan"
    );
    assertEqual(
      resolveReplanCompletionSelection({
        originMissionId: "m_cancelled",
        currentSelectedMissionId: "m_cancelled",
        newMissionId: "m_replanned",
      }),
      "m_replanned",
      "selects new mission when origin mission is still active"
    );
  });

  await runTest("unresolved approval_required notices remain fail-closed and reconcile once mission/task loads", () => {
    let state = sessionReducer(createInitialSessionState(), {
      type: "BOOTSTRAP_SUCCESS",
      payload: { authMode: "static", token: "tok-123" },
    });

    // 1. approval_required arrives before mission is in missionsRef -> missionId: null
    state = sessionReducer(state, {
      type: "MICRO_APPROVAL_PENDING",
      selectedMissionId: "m1",
      approval: {
        approvalId: "appr_early",
        taskId: "t_late",
        missionId: null,
        actionType: "command_exec",
        description: "Early event",
        riskLevel: "HIGH",
        timestamp: "2026-11-29T12:15:00Z",
      },
    });

    assertEqual(state.isMicroApprovalDrawerOpen, false, "does not guess or open drawer when missionId is null");
    assertEqual(getUnassignedMicroApprovals(state.pendingMicroApprovals).length, 1, "unassigned notice preserved");
    assertEqual(getOtherMissionMicroApprovals(state.pendingMicroApprovals, "m1").length, 0, "not misclassified as other mission");

    const m1 = makeMission({ id: "m1", tasks: [makeTask({ id: "t1", missionId: "m1" })] });
    const dag1 = makeDag({ missionId: "m1" });
    const unresolvedFlag = resolveMissionPendingMicroApproval({
      mission: m1,
      approvals: [],
      pendingMicroApprovals: state.pendingMicroApprovals,
      approvalsLoaded: true,
    });
    assertEqual(unresolvedFlag, undefined, "unresolved notice keeps execution fail-closed (undefined)");
    assertEqual(
      canExecuteMission(m1, dag1, { hasPendingMicroApproval: unresolvedFlag }),
      false,
      "cannot execute while unresolved approval notice exists"
    );

    // 2. loadMissions() arrives with t_late belonging to m1 -> reconciles notice and opens drawer for m1
    const m1Updated = makeMission({
      id: "m1",
      tasks: [makeTask({ id: "t1", missionId: "m1" }), makeTask({ id: "t_late", missionId: "m1" })],
    });
    state = sessionReducer(state, {
      type: "MICRO_APPROVAL_RECONCILE_MISSIONS",
      missions: [m1Updated],
      selectedMissionId: "m1",
    });

    assertEqual(getUnassignedMicroApprovals(state.pendingMicroApprovals).length, 0, "unassigned list cleared after reconciliation");
    assertEqual(getPendingMicroApprovalsForMission(state.pendingMicroApprovals, "m1").length, 1, "notice attached to m1");
    assertEqual(state.isMicroApprovalDrawerOpen, true, "drawer opens for reconciled selected mission m1");
    assertEqual(
      resolveMissionPendingMicroApproval({
        mission: m1Updated,
        approvals: [],
        pendingMicroApprovals: state.pendingMicroApprovals,
        approvalsLoaded: true,
      }),
      true,
      "reconciled notice blocks m1 execution"
    );
  });

  await runTest("Stage 5.3-D micro-approval drawer fails closed on missing payload, handles stale/expired errors, and scopes decision feedback", () => {
    const nowMs = Date.parse("2026-11-29T12:00:00Z");
    const validApproval: ApprovalRequest = {
      id: "appr_d1",
      taskId: "t1",
      actionType: "file_write",
      description: "Write file",
      payload: '{"path":"a.ts","content":"hello"}',
      payloadHash: "e".repeat(64),
      workspaceRoot: "/repo/project",
      riskLevel: "MEDIUM",
      status: "PENDING",
      createdAt: "2026-11-29T11:55:00Z",
      expiresAt: "2026-11-29T12:05:00Z",
    };

    // Missing / empty payload fails closed for Approve, while Reject remains available
    const emptyPayloadApproval: ApprovalRequest = { ...validApproval, payload: "" };
    assertEqual(hasValidApprovalPayload(null), false, "null approval has no valid payload");
    assertEqual(hasValidApprovalPayload(emptyPayloadApproval), false, "empty payload fails closed");
    assertEqual(
      canApproveMicroApproval({ approval: null, fullPayloadReviewed: true, nowMs }),
      false,
      "Approve disabled when approval record is unavailable"
    );
    assertEqual(
      canApproveMicroApproval({
        approval: emptyPayloadApproval,
        fullPayloadReviewed: true,
        nowMs,
      }),
      false,
      "Approve disabled when payload is empty"
    );
    assertEqual(
      canRejectMicroApproval({ approval: emptyPayloadApproval, nowMs }),
      true,
      "Reject remains available even without payload review"
    );
    assertThrows(
      () =>
        buildMicroApprovalDecisionPayload({
          decision: "APPROVED",
          approval: emptyPayloadApproval,
          fullPayloadReviewed: true,
        }),
      "throws when trying to build APPROVED payload without valid payload"
    );

    // Lifecycle classification: pending, expired, resolved, unavailable
    assertEqual(getMicroApprovalLifecycleStatus(validApproval, nowMs), "pending", "active pending status");
    assertEqual(
      getMicroApprovalLifecycleStatus(
        { ...validApproval, expiresAt: "2026-11-29T11:59:00Z" },
        nowMs
      ),
      "expired",
      "expired status"
    );
    assertEqual(
      getMicroApprovalLifecycleStatus({ ...validApproval, status: "APPROVED" }, nowMs),
      "resolved",
      "resolved status"
    );
    assertEqual(getMicroApprovalLifecycleStatus(null, nowMs), "unavailable", "unavailable status");

    // Stale / expired / resolved error detection
    assertEqual(
      isStaleApprovalDecisionError(new ChiefApiError(404, "NotFound", "ApprovalRequest not found")),
      true,
      "404 detected as stale"
    );
    assertEqual(
      isStaleApprovalDecisionError(
        new ChiefApiError(400, "SecurityError", "Approval request 'appr_d1' expired at ...")
      ),
      true,
      "expired SecurityError detected as stale"
    );
    assertEqual(
      isStaleApprovalDecisionError(
        new ChiefApiError(400, "SecurityError", "Approval request cannot be resolved; status is 'APPROVED'")
      ),
      true,
      "already resolved SecurityError detected as stale"
    );
    assertEqual(
      isStaleApprovalDecisionError(new ChiefApiError(403, "Forbidden", "Not authorized")),
      false,
      "403 authorization error is not treated as stale"
    );

    // Mission switching during in-flight decision does not leak feedback
    assertEqual(
      shouldApplyApprovalDecisionFeedback({
        originMissionId: "m1",
        currentSelectedMissionId: "m2",
      }),
      false,
      "feedback suppressed when operator switched missions mid-flight"
    );
    assertEqual(
      shouldApplyApprovalDecisionFeedback({
        originMissionId: "m1",
        currentSelectedMissionId: "m1",
      }),
      true,
      "feedback applied when origin mission is still selected"
    );
  });

  await runTest("Stage 5.3-E audit drawer filters strictly by mission, redacts metadata, and never infers RESOLVED from PENDING-only absence", () => {
    const m1ApprovalLog: AuditLogEntry = {
      id: "audit_1",
      missionId: "m1",
      taskId: "system",
      agentRole: "reviewer",
      toolName: "read_file",
      operation: "mission_plan_approval",
      workspaceRoot: "/repo/project",
      targetPathOrCommand: "a".repeat(64),
      approvalDecision: "HUMAN_APPROVED",
      status: "SUCCESS",
      outputSummary: JSON.stringify({
        planHash: "a".repeat(64),
        approvedBy: "idp:alice",
        credentialSessionRef: "sess_secret_ref_123",
      }),
      startedAt: "2026-11-29T12:00:00Z",
      completedAt: "2026-11-29T12:00:00Z",
      durationMs: 0,
    };

    const m2Log: AuditLogEntry = {
      ...m1ApprovalLog,
      id: "audit_2",
      missionId: "m2",
      outputSummary: "Bearer tok_should_not_appear",
    };

    const systemLog: AuditLogEntry = {
      ...m1ApprovalLog,
      id: "audit_sys",
      missionId: "system",
      operation: "grant_workspace_trust",
      outputSummary: undefined,
    };

    // 1. Strict mission filtering (excludes m2 and system)
    const filtered = filterAuditLogsForMission([m1ApprovalLog, m2Log, systemLog], "m1");
    assertEqual(filtered.length, 1, "only m1 audit log retained");
    assertEqual(filtered[0].id, "audit_1", "exact m1 log matched");
    assertEqual(filterAuditLogsForMission([m1ApprovalLog], null).length, 0, "null mission returns empty");

    // 2. Actor extraction (never fabricated)
    assertEqual(extractAuditActor(m1ApprovalLog), "idp:alice", "extracts approvedBy actor");
    assertEqual(extractAuditActor(systemLog), null, "missing actor returns null");

    // 3. Defense-in-depth metadata sanitization & bounded preview
    const sanitized = sanitizeAuditMetadataText(m1ApprovalLog.outputSummary);
    assert(sanitized !== null, "sanitized summary returned");
    assert(!sanitized.includes("sess_secret_ref_123"), "credentialSessionRef redacted");
    assert(sanitized.includes("[REDACTED]"), "redaction marker present");

    const sanitizedToken = sanitizeAuditMetadataText("Bearer mySecretToken12345");
    assert(
      sanitizedToken !== null && !sanitizedToken.includes("mySecretToken12345"),
      "Bearer token redacted"
    );

    const longSummary = "z".repeat(MAX_AUDIT_METADATA_PREVIEW_CHARS + 50);
    const bounded = formatAuditTextPreview(longSummary);
    assertEqual(bounded.isTruncated, true, "long audit metadata truncated");
    assertEqual(bounded.preview.length, MAX_AUDIT_METADATA_PREVIEW_CHARS, "preview bounded");

    // 4. Error classification
    assertEqual(
      classifyAuditLoadError(new ChiefApiError(403, "Forbidden", "Denied")).kind,
      "unauthorized",
      "403 classified as unauthorized"
    );
    assertEqual(
      classifyAuditLoadError(new ChiefApiError(500, "InternalError", "DB error")).kind,
      "error",
      "500 classified as general error"
    );

    // 5. Approval lifecycle never infers RESOLVED solely from absence in PENDING-only list
    assertEqual(
      getMicroApprovalLifecycleStatus(null, Date.parse("2026-11-29T12:00:00Z")),
      "unavailable",
      "missing record from PENDING-only list is unavailable, never resolved"
    );
  });

  console.log(`\n=======================================================`);
  console.log(`  Stage 5.3-A Results: ${passed}/${total} tests passed`);
  console.log(`=======================================================\n`);
}

runStage53Tests().catch((err) => {
  console.error("Stage 5.3-A test suite failed:", err);
  process.exit(1);
});

