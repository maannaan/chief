import type {
  CancelledLifecycleCode,
  CancelledLifecyclePayload,
  DependencyBlockedPayload,
  TaskStatus,
  ToolName,
  UncertainOutcomePayload,
} from "@chief/types";

export const READ_ONLY_TOOLS: ReadonlySet<string> = new Set<ToolName>([
  "list_directory",
  "read_file",
  "search_files",
  "inspect_diff",
]);

export class ConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConflictError";
  }
}

export class LeaseIntegrityError extends ConflictError {
  constructor(message: string) {
    super(message);
    this.name = "LeaseIntegrityError";
  }
}

export function hasValidActiveLeaseRow(row: any, nowMs: number): boolean {
  if (!row) return false;
  const hasOwner =
    typeof row.execution_lease_owner === "string" &&
    row.execution_lease_owner.trim().length > 0;
  const parsedExpiry =
    typeof row.execution_lease_expires_at === "string" &&
    row.execution_lease_expires_at.trim().length > 0
      ? Date.parse(row.execution_lease_expires_at)
      : NaN;
  return hasOwner && Number.isFinite(parsedExpiry) && parsedExpiry > nowMs;
}

export const LEGACY_DEPENDENCY_BLOCKED_PREFIX = "Blocked: Prerequisite dependency '";
const LEGACY_DEPENDENCY_BLOCKED_REGEX = /^Blocked: Prerequisite dependency '([^']+)' failed\.$/;

export function parseLifecycleErrorPayload(
  errorMessage: unknown
): Record<string, unknown> | null {
  if (typeof errorMessage !== "string") return null;
  const trimmed = errorMessage.trim();
  if (!trimmed.startsWith("{")) return null;
  try {
    const parsed = JSON.parse(trimmed);
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

export function isUncertainErrorMessage(errorMessage: unknown): boolean {
  if (typeof errorMessage !== "string") return false;
  const parsed = parseLifecycleErrorPayload(errorMessage);
  if (parsed && parsed.code === "UNCERTAIN_OUTCOME") {
    return true;
  }
  return (
    errorMessage.includes('"code":"UNCERTAIN_OUTCOME"') ||
    errorMessage.includes('"code": "UNCERTAIN_OUTCOME"')
  );
}

export function buildUncertainOutcomePayload(input: {
  reason: string;
  timestamp: string;
  sideEffectType: string;
  toolName?: string | null;
  previousTaskStatus?: TaskStatus;
  aborted?: boolean;
}): string {
  const payload: Record<string, unknown> = {
    code: "UNCERTAIN_OUTCOME",
    reason: input.reason,
    sideEffectType: input.sideEffectType,
    requiresManualReconciliation: true,
  };
  if (input.aborted) {
    payload.abortedAt = input.timestamp;
  } else {
    payload.interruptedAt = input.timestamp;
  }
  if (input.toolName) {
    payload.toolName = input.toolName;
  }
  if (input.previousTaskStatus) {
    payload.previousTaskStatus = input.previousTaskStatus;
  }
  return JSON.stringify(payload satisfies Partial<UncertainOutcomePayload> & Record<string, unknown>);
}

export function buildDependencyBlockedPayload(failedDepId: string): string {
  const payload: DependencyBlockedPayload = {
    code: "DEPENDENCY_BLOCKED",
    failedDepId,
    reason: `Blocked: Prerequisite dependency '${failedDepId}' failed.`,
    sideEffectType: "none",
    requiresManualReconciliation: false,
  };
  return JSON.stringify(payload);
}

export function extractDependencyBlockedInfo(errorMessage: unknown): {
  isDependencyBlocked: boolean;
  failedDepId?: string;
} {
  if (typeof errorMessage !== "string") {
    return { isDependencyBlocked: false };
  }
  const parsed = parseLifecycleErrorPayload(errorMessage);
  if (
    parsed &&
    parsed.code === "DEPENDENCY_BLOCKED" &&
    typeof parsed.failedDepId === "string" &&
    parsed.failedDepId.trim().length > 0
  ) {
    return {
      isDependencyBlocked: true,
      failedDepId: parsed.failedDepId,
    };
  }
  const legacyMatch = LEGACY_DEPENDENCY_BLOCKED_REGEX.exec(errorMessage.trim());
  if (legacyMatch) {
    return {
      isDependencyBlocked: true,
      failedDepId: legacyMatch[1],
    };
  }
  return { isDependencyBlocked: false };
}

export function buildCancelledLifecyclePayload(input: {
  code: CancelledLifecycleCode;
  reason: string;
  abortedAt: string;
  previousTaskStatus?: TaskStatus;
  toolName?: string | null;
}): string {
  const payload: CancelledLifecyclePayload = {
    code: input.code,
    reason: input.reason,
    sideEffectType: "none",
    requiresManualReconciliation: false,
    abortedAt: input.abortedAt,
    ...(input.previousTaskStatus ? { previousTaskStatus: input.previousTaskStatus } : {}),
    ...(input.toolName ? { toolName: input.toolName } : {}),
  };
  return JSON.stringify(payload);
}

export function isSafelyRestorableCancelledPayload(errorMessage: unknown): boolean {
  const parsed = parseLifecycleErrorPayload(errorMessage);
  if (!parsed) return false;
  return (
    parsed.code === "CANCELLED_NOT_STARTED" ||
    parsed.code === "CANCELLED_WAITING_APPROVAL" ||
    parsed.code === "CANCELLED_READ_ONLY"
  );
}
