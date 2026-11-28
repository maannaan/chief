import type {
  ExecutionScope,
  Mission,
  MissionApprovalPayload,
  MissionDagResponse,
  PlannedTask,
} from "@chief/types";
import { ChiefApiError } from "../api/client";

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
