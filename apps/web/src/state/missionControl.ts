import {
  MAX_TASK_RETRIES,
  type ApprovalDecision,
  type ApprovalRequest,
  type AuditLogEntry,
  type CancelledLifecycleCode,
  type ExecutionScope,
  type Mission,
  type MissionApprovalPayload,
  type MissionDagResponse,
  type MissionReopenRequest,
  type PlannedTask,
  type Task,
  type TaskRetryRequest,
  type TaskStatus,
  type UncertainOutcomePayload,
} from "@chief/types";
import { ChiefApiError } from "../api/client";
import type { PendingMicroApprovalNotice } from "./session";

export interface TopologicalLevelGroup {
  levelIndex: number;
  tasks: PlannedTask[];
}

export interface ClassifiedApprovalFailure {
  workspaceRootError: string | null;
  verificationTrustError: string | null;
  planHashError: string | null;
  generalError: string | null;
}

export interface LatestRequestGuard {
  next: () => number;
  isCurrent: (seq: number) => boolean;
  invalidate: () => void;
}

export function createLatestRequestGuard(): LatestRequestGuard {
  let currentSeq = 0;
  return {
    next() {
      currentSeq += 1;
      return currentSeq;
    },
    isCurrent(seq: number) {
      return seq === currentSeq;
    },
    invalidate() {
      currentSeq += 1;
    },
  };
}

export const EXECUTION_SCOPE_OPTIONS: Array<{
  value: ExecutionScope;
  label: string;
  description: string;
}> = [
  {
    value: "read_only",
    label: "Read Only",
    description: "Inspect repository files and search code without modifications.",
  },
  {
    value: "workspace_write",
    label: "Workspace Write",
    description: "Allow bounded file writes inside the approved workspace root.",
  },
  {
    value: "verification_only",
    label: "Verification Only",
    description: "Run approved verification profiles inside a trusted workspace.",
  },
  {
    value: "full_execution",
    label: "Full Execution",
    description: "Permit specialist file writes and approved verification commands.",
  },
];

/**
 * Returns true if the mission represents a structured plan subject to Stage 4/5 approval gates.
 */
export function isPlannedMission(mission: Mission): boolean {
  if (mission.status !== "DRAFT") {
    return true;
  }
  return Boolean(
    mission.tasks.length > 0 ||
      mission.summary ||
      mission.planHash ||
      mission.approvedAt
  );
}

/**
 * Resolves the single authoritative mission from the mission list so rendered card
 * and DAG fetch ID always agree.
 */
export function resolveEffectiveMission(
  missions: Mission[],
  selectedMissionId: string | null
): Mission | null {
  if (missions.length === 0) {
    return null;
  }
  if (selectedMissionId) {
    const matched = missions.find((m) => m.id === selectedMissionId);
    if (matched) {
      return matched;
    }
  }
  return missions[0];
}

/**
 * Preserves the explicit risk confirmation checkbox when a workspace trust grant fails,
 * clearing it only after a confirmed success.
 */
export function nextTrustConfirmationState(
  currentConfirmed: boolean,
  grantSucceeded: boolean
): boolean {
  return grantSucceeded ? false : currentConfirmed;
}

/**
 * Ensures a DAG payload is used only when it belongs to the active mission.
 */
export function resolveDagForMission(
  mission: Mission | null,
  dag: MissionDagResponse | null
): MissionDagResponse | null {
  if (!mission || !dag) {
    return null;
  }
  return dag.missionId === mission.id ? dag : null;
}

/**
 * Groups planned tasks according to the server's DAG topologicalLevels.
 */
export function groupTasksByTopologicalLevels(
  dag: MissionDagResponse
): TopologicalLevelGroup[] {
  const byId = new Map<string, PlannedTask>();
  for (const task of dag.tasks) {
    byId.set(task.id, task);
  }

  return dag.topologicalLevels.map((levelIds, levelIndex) => ({
    levelIndex,
    tasks: levelIds
      .map((id) => byId.get(id))
      .filter((t): t is PlannedTask => Boolean(t)),
  }));
}

/**
 * Separates backend approval failures into workspace-root allowlist errors,
 * workspace verification trust errors, plan-hash mismatch errors, and general errors.
 */
export function classifyApprovalFailure(err: unknown): ClassifiedApprovalFailure {
  const message =
    err instanceof ChiefApiError
      ? err.message
      : err instanceof Error
      ? err.message
      : String(err);

  const lower = message.toLowerCase();

  if (lower.includes("plan hash mismatch")) {
    return {
      workspaceRootError: null,
      verificationTrustError: null,
      planHashError: message,
      generalError: null,
    };
  }

  if (
    lower.includes("not trusted for verification execution") ||
    lower.includes("explicit trust must be granted") ||
    lower.includes("workspace trust proof")
  ) {
    return {
      workspaceRootError: null,
      verificationTrustError: message,
      planHashError: null,
      generalError: null,
    };
  }

  if (
    lower.includes("approved workspace root") ||
    lower.includes("workspace path cannot be empty") ||
    lower.includes("non-existent workspace root") ||
    lower.includes("must be a directory")
  ) {
    return {
      workspaceRootError: message,
      verificationTrustError: null,
      planHashError: null,
      generalError: null,
    };
  }

  return {
    workspaceRootError: null,
    verificationTrustError: null,
    planHashError: null,
    generalError: message,
  };
}

/**
 * Builds a strict MissionApprovalPayload containing expectedPlanHash and never client identity fields.
 */
export function buildPlanApprovalPayload(input: {
  workspaceRoot: string;
  executionScope: ExecutionScope;
  expectedPlanHash: string | null | undefined;
}): MissionApprovalPayload {
  const workspaceRoot = input.workspaceRoot.trim();
  if (!workspaceRoot) {
    throw new Error("Workspace root path is required before approving a plan.");
  }

  const expectedPlanHash = input.expectedPlanHash?.trim();
  if (!expectedPlanHash) {
    throw new Error("Current plan hash is unavailable. Load the mission DAG before approving.");
  }

  return {
    workspaceRoot,
    executionScope: input.executionScope,
    expectedPlanHash,
  };
}

/**
 * Fail-closed check for whether a mission currently has a pending micro-approval.
 * Returns `undefined` when approvals have not finished loading or an unresolved
 * notice (`missionId === null`) could still belong to this mission.
 */
export function resolveMissionPendingMicroApproval(input: {
  mission: Mission | null;
  approvals: ApprovalRequest[];
  pendingMicroApprovals: Record<string, PendingMicroApprovalNotice>;
  approvalsLoaded: boolean;
}): boolean | undefined {
  if (!input.mission) {
    return undefined;
  }
  const taskIds = new Set(input.mission.tasks.map((t) => t.id));
  const notices = Object.values(input.pendingMicroApprovals);
  const hasMatchedNotice = notices.some(
    (notice) => notice.missionId === input.mission!.id || taskIds.has(notice.taskId)
  );
  if (hasMatchedNotice) {
    return true;
  }
  const hasUnresolvedNotice = notices.some((notice) => notice.missionId === null);
  if (!input.approvalsLoaded || hasUnresolvedNotice) {
    return undefined;
  }
  return input.approvals.some(
    (a) => a.status === "PENDING" && taskIds.has(a.taskId)
  );
}

/**
 * Returns only the pending-approval notice IDs that existed when a `listApprovals()`
 * request started and are absent from that request's response. Notices that arrived
 * after the request started are never resolved by an older snapshot.
 */
export function getStaleResolvedApprovalIds(input: {
  snapshotNoticeIds: ReadonlySet<string>;
  fetchedApprovals: ApprovalRequest[];
}): string[] {
  const activeIds = new Set(input.fetchedApprovals.map((a) => a.id));
  const resolved: string[] = [];
  for (const id of input.snapshotNoticeIds) {
    if (!activeIds.has(id)) {
      resolved.push(id);
    }
  }
  return resolved;
}

/**
 * Resolves whether an in-flight re-plan completion should switch the active selection
 * to the newly created mission. Returns `null` if the operator switched missions mid-flight.
 */
export function resolveReplanCompletionSelection(input: {
  originMissionId: string;
  currentSelectedMissionId: string | null;
  newMissionId: string;
}): string | null {
  return input.currentSelectedMissionId === input.originMissionId
    ? input.newMissionId
    : null;
}

export const MICRO_APPROVAL_PREVIEW_CHARS = 500;

/**
 * Returns true when a mission was terminated by operator cancellation.
 */
export function isMissionCancelled(mission: Mission | null): boolean {
  return Boolean(mission && mission.status === "FAILED" && mission.cancelledAt);
}

/**
 * Checks whether a cancelled mission can currently be explicitly reopened into PLANNING.
 */
export function canReopenMission(
  mission: Mission | null,
  options?: {
    isReopening?: boolean;
    isBusyWithOtherAction?: boolean;
  }
): boolean {
  if (!mission || options?.isReopening || options?.isBusyWithOtherAction) {
    return false;
  }
  return mission.status === "FAILED" && Boolean(mission.cancelledAt);
}

/**
 * Builds an explicit MissionReopenRequest payload requiring confirmed: true.
 */
export function buildReopenPayload(confirmed: boolean): MissionReopenRequest {
  if (confirmed !== true) {
    throw new Error("Explicit confirmation is required to reopen a cancelled mission.");
  }
  return { confirmed: true };
}

/**
 * Checks whether an approved mission can be executed or resumed from the UI.
 * Fail-closed on pending micro-approvals (`hasPendingMicroApproval` must be explicitly `false`),
 * unresolved `FAILED` tasks, cancelled state, missing approval metadata,
 * mismatched live DAG hash, or disallowed mission status.
 */
export function canExecuteMission(
  mission: Mission | null,
  dag: MissionDagResponse | null,
  options?: {
    isExecuting?: boolean;
    isCancelling?: boolean;
    isReopening?: boolean;
    hasPendingMicroApproval?: boolean;
  }
): boolean {
  if (
    !mission ||
    options?.isExecuting ||
    options?.isCancelling ||
    options?.isReopening ||
    options?.hasPendingMicroApproval !== false
  ) {
    return false;
  }
  if (mission.cancelledAt) {
    return false;
  }
  if (mission.status !== "PLANNING" && mission.status !== "WAITING_APPROVAL") {
    return false;
  }
  if (mission.tasks.some((t) => t.status === "FAILED")) {
    return false;
  }
  if (
    !mission.approvedAt ||
    !mission.planHash ||
    !mission.workspaceRoot ||
    !mission.executionScope ||
    !mission.approvalAuditId ||
    mission.tasks.length === 0
  ) {
    return false;
  }
  const matchedDag = resolveDagForMission(mission, dag);
  return Boolean(matchedDag?.planHash && matchedDag.planHash === mission.planHash);
}

/**
 * Checks whether an active mission can be cancelled by the operator.
 */
export function canCancelMission(
  mission: Mission | null,
  options?: { isCancelling?: boolean }
): boolean {
  if (!mission || options?.isCancelling || mission.cancelledAt) {
    return false;
  }
  return mission.status === "EXECUTING" || mission.status === "WAITING_APPROVAL";
}

/**
 * Builds a clean re-plan request from a cancelled mission's objective without
 * carrying over approval metadata, planHash, workspaceRoot, or trust assumptions.
 */
export function buildReplanPayload(mission: Mission): { objective: string; title?: string } {
  const objective = mission.objective.trim();
  if (!objective) {
    throw new Error("Mission objective is empty; cannot re-plan.");
  }
  const title = mission.title.trim();
  return title ? { objective, title } : { objective };
}

const LEGACY_DEPENDENCY_BLOCKED_REGEX = /^Blocked: Prerequisite dependency '([^']+)' failed\.$/;

export type ParsedTaskFailure =
  | {
      kind: "uncertain";
      code: "UNCERTAIN_OUTCOME";
      reason: string;
      interruptedAt: string;
      sideEffectType: string;
      requiresManualReconciliation: boolean;
      toolName?: string;
      targetPathOrCommand?: string;
    }
  | {
      kind: "dependency_blocked";
      code: "DEPENDENCY_BLOCKED";
      failedDepId: string;
      reason: string;
      sideEffectType: "none";
      requiresManualReconciliation: false;
    }
  | {
      kind: "cancelled";
      code: CancelledLifecycleCode;
      reason: string;
      sideEffectType: "none";
      requiresManualReconciliation: false;
      abortedAt: string;
      previousTaskStatus?: TaskStatus;
      toolName?: string;
    }
  | {
      kind: "error";
      code: null;
      reason: string;
      requiresManualReconciliation: false;
    };

/**
 * Parses structured Stage 5.4-D task failure payloads (`UNCERTAIN_OUTCOME`, `DEPENDENCY_BLOCKED`,
 * `CANCELLED_NOT_STARTED`, `CANCELLED_READ_ONLY`, `CANCELLED_WAITING_APPROVAL`), legacy dependency-blocked
 * strings, malformed JSON, and ordinary plain-text error messages safely.
 */
export function parseTaskFailureInfo(task: Task): ParsedTaskFailure | null {
  if (!task.errorMessage || typeof task.errorMessage !== "string") {
    return null;
  }
  const trimmed = task.errorMessage.trim();
  if (!trimmed) {
    return null;
  }

  const legacyDepMatch = LEGACY_DEPENDENCY_BLOCKED_REGEX.exec(trimmed);
  if (legacyDepMatch) {
    return {
      kind: "dependency_blocked",
      code: "DEPENDENCY_BLOCKED",
      failedDepId: legacyDepMatch[1],
      reason: trimmed,
      sideEffectType: "none",
      requiresManualReconciliation: false,
    };
  }

  if (trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed) as Record<string, unknown>;
      if (parsed && typeof parsed === "object") {
        if (parsed.code === "UNCERTAIN_OUTCOME") {
          return {
            kind: "uncertain",
            code: "UNCERTAIN_OUTCOME",
            reason:
              typeof parsed.reason === "string"
                ? parsed.reason
                : "Task interrupted with uncertain workspace side effects.",
            interruptedAt:
              typeof parsed.interruptedAt === "string"
                ? parsed.interruptedAt
                : typeof parsed.abortedAt === "string"
                ? parsed.abortedAt
                : "",
            sideEffectType:
              typeof parsed.sideEffectType === "string" ? parsed.sideEffectType : "unknown",
            requiresManualReconciliation: Boolean(
              parsed.requiresManualReconciliation ?? true
            ),
            toolName: typeof parsed.toolName === "string" ? parsed.toolName : undefined,
            targetPathOrCommand:
              typeof parsed.targetPathOrCommand === "string"
                ? parsed.targetPathOrCommand
                : undefined,
          };
        }

        if (parsed.code === "DEPENDENCY_BLOCKED") {
          const failedDepId =
            typeof parsed.failedDepId === "string" && parsed.failedDepId.trim()
              ? parsed.failedDepId.trim()
              : "unknown";
          return {
            kind: "dependency_blocked",
            code: "DEPENDENCY_BLOCKED",
            failedDepId,
            reason:
              typeof parsed.reason === "string" && parsed.reason.trim()
                ? parsed.reason
                : `Blocked: Prerequisite dependency '${failedDepId}' failed.`,
            sideEffectType: "none",
            requiresManualReconciliation: false,
          };
        }

        if (
          parsed.code === "CANCELLED_NOT_STARTED" ||
          parsed.code === "CANCELLED_READ_ONLY" ||
          parsed.code === "CANCELLED_WAITING_APPROVAL"
        ) {
          return {
            kind: "cancelled",
            code: parsed.code,
            reason:
              typeof parsed.reason === "string" && parsed.reason.trim()
                ? parsed.reason
                : "Task was aborted cleanly by mission cancellation without side effects.",
            sideEffectType: "none",
            requiresManualReconciliation: false,
            abortedAt: typeof parsed.abortedAt === "string" ? parsed.abortedAt : "",
            previousTaskStatus:
              typeof parsed.previousTaskStatus === "string"
                ? (parsed.previousTaskStatus as TaskStatus)
                : undefined,
            toolName: typeof parsed.toolName === "string" ? parsed.toolName : undefined,
          };
        }

        return {
          kind: "error",
          code: null,
          reason:
            typeof parsed.reason === "string" && parsed.reason.trim()
              ? parsed.reason
              : trimmed,
          requiresManualReconciliation: false,
        };
      }
    } catch {
      return {
        kind: "error",
        code: null,
        reason: trimmed,
        requiresManualReconciliation: false,
      };
    }
  }

  return {
    kind: "error",
    code: null,
    reason: trimmed,
    requiresManualReconciliation: false,
  };
}

/**
 * Parses an UNCERTAIN_OUTCOME JSON errorMessage if present on a failed task.
 */
export function parseUncertainOutcome(task: Task): UncertainOutcomePayload | null {
  const parsed = parseTaskFailureInfo(task);
  if (!parsed || parsed.kind !== "uncertain") {
    return null;
  }
  return {
    code: "UNCERTAIN_OUTCOME",
    reason: parsed.reason,
    interruptedAt: parsed.interruptedAt,
    sideEffectType: parsed.sideEffectType,
    requiresManualReconciliation: parsed.requiresManualReconciliation,
    toolName: parsed.toolName,
    targetPathOrCommand: parsed.targetPathOrCommand,
  };
}

export function isUncertainOutcome(task: Task): boolean {
  return parseUncertainOutcome(task) !== null;
}

export interface TaskRetryAvailability {
  allowed: boolean;
  reason: string | null;
  retryCount: number;
  maxRetries: number;
  remainingRetries: number;
}

/**
 * Computes retry eligibility, remaining allowance out of MAX_TASK_RETRIES, and a clear
 * operator explanation whenever retry is unavailable.
 */
export function getTaskRetryAvailability(
  task: Task,
  mission?: Mission | null
): TaskRetryAvailability {
  const retryCount = Math.max(0, Number(task.retryCount ?? 0));
  const maxRetries = MAX_TASK_RETRIES;
  const remainingRetries = Math.max(0, maxRetries - retryCount);

  if (task.status !== "FAILED") {
    return {
      allowed: false,
      reason: `Task is in '${task.status}' status; only FAILED tasks can be retried.`,
      retryCount,
      maxRetries,
      remainingRetries,
    };
  }

  if (mission && (Boolean(mission.cancelledAt) || isMissionCancelled(mission))) {
    return {
      allowed: false,
      reason: "Mission is cancelled. Explicitly reopen the mission before retrying tasks.",
      retryCount,
      maxRetries,
      remainingRetries,
    };
  }

  if (mission && (mission.status === "EXECUTING" || mission.status === "WAITING_APPROVAL")) {
    return {
      allowed: false,
      reason: `Retry unavailable while parent mission is '${mission.status}'.`,
      retryCount,
      maxRetries,
      remainingRetries,
    };
  }

  if (retryCount >= maxRetries) {
    return {
      allowed: false,
      reason: `Maximum retry limit reached (${retryCount}/${maxRetries} retries used).`,
      retryCount,
      maxRetries,
      remainingRetries: 0,
    };
  }

  const failureInfo = parseTaskFailureInfo(task);
  if (failureInfo?.kind === "dependency_blocked" && mission) {
    const depIds =
      task.dependencies && task.dependencies.length > 0
        ? task.dependencies
        : failureInfo.failedDepId && failureInfo.failedDepId !== "unknown"
        ? [failureInfo.failedDepId]
        : [];
    const failedPrereqs = depIds.filter((depId) => {
      const depTask = mission.tasks.find((t) => t.id === depId);
      return depTask?.status === "FAILED";
    });
    if (failedPrereqs.length > 0) {
      return {
        allowed: false,
        reason: `Blocked by failed prerequisite(s): ${failedPrereqs.join(", ")}. Retry the failed prerequisite first.`,
        retryCount,
        maxRetries,
        remainingRetries,
      };
    }
  }

  return {
    allowed: true,
    reason: null,
    retryCount,
    maxRetries,
    remainingRetries,
  };
}

/**
 * Cancelled missions remain terminal until explicitly reopened; only retryable failed tasks
 * within MAX_TASK_RETRIES on non-active missions with satisfied prerequisites may be retried.
 */
export function canRetryTask(task: Task, mission?: Mission | null): boolean {
  return getTaskRetryAvailability(task, mission).allowed;
}

/**
 * Builds the TaskRetryRequest payload, enforcing all three backend acknowledgments for UNCERTAIN_OUTCOME.
 */
export function buildRetryPayload(
  task: Task,
  acknowledgment: {
    confirmed: boolean;
    acknowledgedTaskId?: string;
    acknowledgedUncertainSideEffects?: boolean;
  }
): TaskRetryRequest {
  if (task.status !== "FAILED") {
    throw new Error(`Task '${task.id}' is in '${task.status}' status and cannot be retried.`);
  }
  if (!acknowledgment.confirmed) {
    throw new Error("Explicit retry confirmation is required.");
  }

  if (isUncertainOutcome(task)) {
    if (
      !acknowledgment.acknowledgedUncertainSideEffects ||
      acknowledgment.acknowledgedTaskId !== task.id
    ) {
      throw new Error(
        "UNCERTAIN_OUTCOME retry requires manual workspace inspection and all three explicit acknowledgments."
      );
    }
    return {
      confirmed: true,
      acknowledgedTaskId: task.id,
      acknowledgedUncertainSideEffects: true,
    };
  }

  return { confirmed: true };
}

/**
 * Determines whether the UI may automatically invoke /execute after a task retry.
 * Fail-closed: requires explicit `hasPendingMicroApproval === false` and
 * `isWorkspaceTrusted === true`, in addition to `!wasUncertain`, non-cancelled
 * `PLANNING` state, no `WAITING_APPROVAL` tasks, intact approval metadata, and
 * a matching live DAG plan hash.
 */
export function canAutoResumeAfterRetry(input: {
  mission: Mission | null;
  dag: MissionDagResponse | null;
  wasUncertain: boolean;
  hasPendingMicroApproval?: boolean;
  isWorkspaceTrusted?: boolean;
}): boolean {
  if (
    input.wasUncertain ||
    !input.mission ||
    input.hasPendingMicroApproval !== false ||
    input.isWorkspaceTrusted !== true
  ) {
    return false;
  }
  if (input.mission.cancelledAt) {
    return false;
  }
  if (input.mission.status !== "PLANNING") {
    return false;
  }
  if (input.mission.tasks.some((t) => t.status === "WAITING_APPROVAL" || t.status === "FAILED")) {
    return false;
  }
  if (
    !input.mission.approvedAt ||
    !input.mission.planHash ||
    !input.mission.workspaceRoot ||
    !input.mission.executionScope ||
    !input.mission.approvalAuditId
  ) {
    return false;
  }
  const matchedDag = resolveDagForMission(input.mission, input.dag);
  return Boolean(matchedDag?.planHash && matchedDag.planHash === input.mission.planHash);
}

/**
 * Truncates long micro-approval payloads for initial review while preserving full-payload expandability.
 */
export function formatApprovalPayloadPreview(
  payload: string,
  maxChars = MICRO_APPROVAL_PREVIEW_CHARS
): { preview: string; isTruncated: boolean } {
  if (payload.length <= maxChars) {
    return { preview: payload, isTruncated: false };
  }
  return {
    preview: payload.slice(0, maxChars),
    isTruncated: true,
  };
}

export type MicroApprovalLifecycleStatus =
  | "pending"
  | "expired"
  | "resolved"
  | "unavailable";

export function hasValidApprovalPayload(approval: ApprovalRequest | null): boolean {
  return Boolean(approval && typeof approval.payload === "string" && approval.payload.length > 0);
}

export function getMicroApprovalLifecycleStatus(
  approval: ApprovalRequest | null,
  nowMs = Date.now()
): MicroApprovalLifecycleStatus {
  if (!approval) {
    return "unavailable";
  }
  if (approval.status !== "PENDING") {
    return "resolved";
  }
  const expiresAtMs = new Date(approval.expiresAt).getTime();
  if (!Number.isFinite(expiresAtMs) || expiresAtMs <= nowMs) {
    return "expired";
  }
  return "pending";
}

function isApprovalActive(approval: ApprovalRequest | null, nowMs = Date.now()): boolean {
  return getMicroApprovalLifecycleStatus(approval, nowMs) === "pending";
}

/**
 * Approve requires an active PENDING request, non-empty payload, and explicit full-payload review confirmation.
 */
export function canApproveMicroApproval(input: {
  approval: ApprovalRequest | null;
  fullPayloadReviewed: boolean;
  isSubmitting?: boolean;
  nowMs?: number;
}): boolean {
  if (
    input.isSubmitting ||
    !input.fullPayloadReviewed ||
    !hasValidApprovalPayload(input.approval)
  ) {
    return false;
  }
  return isApprovalActive(input.approval, input.nowMs);
}

/**
 * Reject remains available for any active PENDING request without requiring full-payload review.
 */
export function canRejectMicroApproval(input: {
  approval: ApprovalRequest | null;
  isSubmitting?: boolean;
  nowMs?: number;
}): boolean {
  if (input.isSubmitting) {
    return false;
  }
  return isApprovalActive(input.approval, input.nowMs);
}

/**
 * Builds the /api/approvals/:id/respond body, binding expectedPayload on approval.
 */
export function buildMicroApprovalDecisionPayload(input: {
  decision: "APPROVED" | "REJECTED";
  approval: ApprovalRequest;
  fullPayloadReviewed: boolean;
}): { decision: "APPROVED" | "REJECTED"; expectedPayload?: string } {
  if (input.decision === "APPROVED") {
    if (!hasValidApprovalPayload(input.approval)) {
      throw new Error("Full approval payload is unavailable; cannot approve.");
    }
    if (!input.fullPayloadReviewed) {
      throw new Error("Operator must confirm full payload review before approving.");
    }
    return {
      decision: "APPROVED",
      expectedPayload: input.approval.payload,
    };
  }
  return { decision: "REJECTED" };
}

/**
 * Detects stale/expired/already-resolved approval errors so the UI can clear stale pending state.
 */
export function isStaleApprovalDecisionError(err: unknown): boolean {
  if (err instanceof ChiefApiError) {
    if (err.status === 404) return true;
    const msg = err.message.toLowerCase();
    return (
      msg.includes("expired") ||
      msg.includes("cannot be resolved") ||
      msg.includes("already consumed") ||
      msg.includes("not found")
    );
  }
  return false;
}

/**
 * Returns whether an in-flight approval decision's feedback belongs to the currently selected mission.
 */
export function shouldApplyApprovalDecisionFeedback(input: {
  originMissionId: string | null;
  currentSelectedMissionId: string | null;
}): boolean {
  return Boolean(
    input.originMissionId && input.currentSelectedMissionId === input.originMissionId
  );
}

export const MAX_AUDIT_METADATA_PREVIEW_CHARS = 300;

const SENSITIVE_AUDIT_KEYS = new Set([
  "credentialSessionRef",
  "token",
  "secret",
  "password",
  "authorization",
  "apiKey",
  "api_key",
  "hmac",
]);

function redactObjectKeys(value: unknown): unknown {
  if (value === null || typeof value !== "object") {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map(redactObjectKeys);
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (SENSITIVE_AUDIT_KEYS.has(k)) {
      out[k] = "[REDACTED]";
    } else {
      out[k] = redactObjectKeys(v);
    }
  }
  return out;
}

/**
 * Strictly filters audit entries to those explicitly matching missionId.
 * Prevents global/system or cross-mission entries from appearing in a mission-scoped drawer.
 */
export function filterAuditLogsForMission(
  logs: AuditLogEntry[],
  missionId: string | null
): AuditLogEntry[] {
  if (!missionId) {
    return [];
  }
  return logs.filter((entry) => entry.missionId === missionId);
}

/**
 * Extracts an explicit operator actor from structured audit metadata when present.
 * Returns null if no reliable actor field is present (never fabricates an actor).
 */
export function extractAuditActor(entry: AuditLogEntry): string | null {
  if (!entry.outputSummary || !entry.outputSummary.trim().startsWith("{")) {
    return null;
  }
  try {
    const parsed = JSON.parse(entry.outputSummary) as Record<string, unknown>;
    if (typeof parsed.approvedBy === "string" && parsed.approvedBy.trim()) {
      return parsed.approvedBy.trim();
    }
    if (typeof parsed.operatorSubject === "string" && parsed.operatorSubject.trim()) {
      return parsed.operatorSubject.trim();
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Sanitizes audit text/JSON metadata for safe plain-text rendering, redacting sensitive keys
 * and token patterns as defense-in-depth beyond server-side AuditLogger redaction.
 */
export function sanitizeAuditMetadataText(raw: string | undefined | null): string | null {
  if (!raw || typeof raw !== "string") {
    return null;
  }
  let text = raw.trim();
  if (!text) {
    return null;
  }
  if (text.startsWith("{") || text.startsWith("[")) {
    try {
      const parsed = JSON.parse(text);
      text = JSON.stringify(redactObjectKeys(parsed), null, 2);
    } catch {
      // Keep raw string for regex redaction below
    }
  }
  text = text
    .replace(/\b(Bearer\s+)[A-Za-z0-9_\-\.]{8,}/gi, "$1[REDACTED_BEARER_TOKEN]")
    .replace(/\bey[A-Za-z0-9_\-]{15,}\.[A-Za-z0-9_\-]{15,}\.[A-Za-z0-9_\-]{15,}\b/g, "[REDACTED_JWT]");
  return text;
}

export function formatAuditTextPreview(
  text: string,
  maxChars = MAX_AUDIT_METADATA_PREVIEW_CHARS
): { preview: string; isTruncated: boolean } {
  if (text.length <= maxChars) {
    return { preview: text, isTruncated: false };
  }
  return {
    preview: text.slice(0, maxChars),
    isTruncated: true,
  };
}

export function classifyAuditLoadError(err: unknown): {
  kind: "unauthorized" | "error";
  message: string;
} {
  if (err instanceof ChiefApiError) {
    if (err.status === 401 || err.status === 403) {
      return {
        kind: "unauthorized",
        message: err.message || `Not authorized to view audit logs (HTTP ${err.status}).`,
      };
    }
    return { kind: "error", message: err.message };
  }
  return {
    kind: "error",
    message: err instanceof Error ? err.message : String(err),
  };
}

export interface AuditDecisionDisplay {
  label: string;
  rawCode: string;
  isHumanApproval: boolean;
}

const AUDIT_OPERATION_LABELS: Record<string, string> = {
  mission_plan_approval: "Plan Approved",
  mission_execution_start: "Execution Started",
  mission_execution_complete: "Execution Completed",
  mission_cancellation: "Mission Cancelled",
  mission_reopen: "Mission Reopened",
  task_retry: "Task Retried",
  task_dependency_blocked: "Task Blocked by Prerequisite",
  task_dependency_unblocked: "Dependent Task Unblocked",
  task_crash_recovery: "Task Crash Recovery",
  mission_crash_recovery: "Mission Crash Recovery",
};

/**
 * Formats an audit operation into a clear operator-facing label while keeping
 * lifecycle controls distinct from approvals.
 */
export function getAuditOperationLabel(operation: string): string {
  const trimmed = typeof operation === "string" ? operation.trim() : "";
  if (!trimmed) {
    return "Audit Event";
  }
  return AUDIT_OPERATION_LABELS[trimmed] ?? trimmed;
}

/**
 * Formats an ApprovalDecision code without ever misrepresenting OPERATOR_ACTION
 * (retries, cancellations, reopens, dependency unblocks) as HUMAN_APPROVED.
 */
export function getAuditDecisionLabel(
  decision: ApprovalDecision | string
): AuditDecisionDisplay {
  switch (decision) {
    case "HUMAN_APPROVED":
      return {
        label: "Human Approval",
        rawCode: decision,
        isHumanApproval: true,
      };
    case "AUTO_APPROVED":
      return {
        label: "Auto-Approved",
        rawCode: decision,
        isHumanApproval: false,
      };
    case "OPERATOR_ACTION":
      return {
        label: "Operator Action",
        rawCode: decision,
        isHumanApproval: false,
      };
    case "REJECTED":
      return {
        label: "Rejected",
        rawCode: decision,
        isHumanApproval: false,
      };
    case "BLOCKED_POLICY":
      return {
        label: "Policy Blocked",
        rawCode: decision,
        isHumanApproval: false,
      };
    default:
      return {
        label: String(decision),
        rawCode: String(decision),
        isHumanApproval: false,
      };
  }
}
