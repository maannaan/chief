import crypto from "node:crypto";
import type { Mission, CanonicalPlanPayload, CanonicalTaskPayload, AgentRole } from "@chief/types";
import { canonicalizeContext } from "../security/approvals.js";
import { PlanValidationError } from "../planning/dag.js";

export { PlanValidationError };

const VALID_AGENT_ROLES: ReadonlySet<string> = new Set<AgentRole>([
  "researcher",
  "engineer",
  "reviewer",
]);

/**
 * Section 3: Canonical Plan Construction & Verbatim Byte Preservation.
 *
 * Approved Canonical Plan Contract:
 *
 * Mission fields:
 * - 'title' (string)
 * - 'objective' (string)
 * - 'summary' (string)
 *
 * Each task fields:
 * - 'id' (string)
 * - 'sequenceOrder' (number)
 * - 'agentRole' (AgentRole: 'researcher' | 'engineer' | 'reviewer')
 * - 'title' (string)
 * - 'description' (string)
 * - 'dependencies' (string[], sorted lexicographically as a set)
 * - 'expectedOutput' (string)
 *
 * Excluded from canonical payload:
 * - Mission 'id' and 'context'
 * - Execution/transient fields ('status', 'retryCount', 'currentTool', 'currentApprovalId',
 *   'errorMessage', 'outputSummary', 'createdAt', 'completedAt', 'planHash', 'approvedAt',
 *   'approvedBy', 'executionScope', 'approvalAuditId', 'workspaceRoot', 'failureReason', 'cancelledAt')
 *
 * Deterministic Rules:
 * 1. Tasks are sorted primarily by sequenceOrder ASC, secondarily by id ASC.
 * 2. Dependencies form a mathematical set and are sorted lexicographically (depId ASC).
 * 3. Text fields ('title', 'objective', 'summary', 'description', 'expectedOutput')
 *    are preserved verbatim as UTF-8 bytes without trimming or folding.
 * 4. Rejects invalid or incomplete persisted plan data (e.g. null expectedOutput or summary)
 *    rather than silently substituting null, empty strings, or omitted fields.
 */
export function buildCanonicalPlanPayload(mission: Mission): CanonicalPlanPayload {
  if (!mission || typeof mission !== "object") {
    throw new PlanValidationError("Invalid plan data: mission must be an object.");
  }

  if (typeof mission.title !== "string" || mission.title.length === 0) {
    throw new PlanValidationError(
      "Invalid plan data: mission is missing required string 'title'."
    );
  }

  if (typeof mission.objective !== "string" || mission.objective.length === 0) {
    throw new PlanValidationError(
      "Invalid plan data: mission is missing required string 'objective'."
    );
  }

  if (typeof mission.summary !== "string") {
    throw new PlanValidationError(
      "Invalid plan data: mission is missing required string 'summary'. Persisted value cannot be null or omitted."
    );
  }

  if (!Array.isArray(mission.tasks) || mission.tasks.length === 0) {
    throw new PlanValidationError(
      "Invalid plan data: mission must contain at least one task."
    );
  }

  const canonicalTasks: CanonicalTaskPayload[] = mission.tasks.map((t) => {
    if (!t || typeof t !== "object") {
      throw new PlanValidationError("Invalid plan data: task must be an object.");
    }

    if (typeof t.id !== "string" || t.id.length === 0) {
      throw new PlanValidationError("Invalid plan data: task is missing required string 'id'.");
    }

    if (typeof t.sequenceOrder !== "number" || !Number.isFinite(t.sequenceOrder)) {
      throw new PlanValidationError(
        `Invalid plan data: task '${t.id}' is missing required number 'sequenceOrder'.`
      );
    }

    if (!t.agentRole || !VALID_AGENT_ROLES.has(t.agentRole)) {
      throw new PlanValidationError(
        `Invalid plan data: task '${t.id}' has invalid agentRole '${t.agentRole}'. Must be 'researcher', 'engineer', or 'reviewer'.`
      );
    }

    if (typeof t.title !== "string") {
      throw new PlanValidationError(
        `Invalid plan data: task '${t.id}' is missing required string 'title'.`
      );
    }

    if (typeof t.description !== "string") {
      throw new PlanValidationError(
        `Invalid plan data: task '${t.id}' is missing required string 'description'.`
      );
    }

    if (!Array.isArray(t.dependencies) || !t.dependencies.every((d) => typeof d === "string")) {
      throw new PlanValidationError(
        `Invalid plan data: task '${t.id}' dependencies must be an array of string IDs.`
      );
    }

    if (typeof t.expectedOutput !== "string") {
      throw new PlanValidationError(
        `Invalid plan data: task '${t.id}' has null or missing expectedOutput. The approved canonical plan contract specifies a string and does not permit null.`
      );
    }

    // Dependencies form a mathematical set: sort lexicographically for set semantics
    const sortedDependencies = [...t.dependencies].sort((a, b) => a.localeCompare(b));

    // Construct task payload using ONLY approved fields. Verbatim text preservation (no trimming/folding).
    return {
      id: t.id,
      sequenceOrder: t.sequenceOrder,
      agentRole: t.agentRole,
      title: t.title,
      description: t.description,
      dependencies: sortedDependencies,
      expectedOutput: t.expectedOutput,
    };
  });

  // Sort tasks deterministically: sequenceOrder ASC, then id ASC tie-breaker
  canonicalTasks.sort((a, b) => {
    if (a.sequenceOrder !== b.sequenceOrder) {
      return a.sequenceOrder - b.sequenceOrder;
    }
    return a.id.localeCompare(b.id);
  });

  // Construct top-level plan payload using ONLY approved fields.
  // Neither mission 'id' nor mission 'context' is included.
  return {
    version: 1,
    title: mission.title,
    objective: mission.objective,
    summary: mission.summary,
    tasks: canonicalTasks,
  };
}

/**
 * Section 3.2: Computes canonical SHA-256 plan hash over the deterministic canonical payload.
 */
export function computePlanHash(mission: Mission): string {
  const canonicalData = buildCanonicalPlanPayload(mission);
  const serialized = canonicalizeContext(canonicalData);
  return crypto.createHash("sha256").update(serialized).digest("hex");
}
