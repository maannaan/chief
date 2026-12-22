import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import type {
  Mission,
  Task,
  ToolName,
  ExecutionScope,
  TaskStatus,
  MissionStatus,
  AgentRole,
  ExecutionLease,
  ArtifactReference,
  ArtifactType,
} from "@chief/types";
import { missions, tasks, approvals, auditLogs } from "../db/schema.js";
import {
  MissionManager,
  EntityNotFoundError,
  InvalidStateTransitionError,
} from "../mission/manager.js";
import type { ExecutionEngine } from "./engine.js";
import { computePlanHash, PlanValidationError } from "./plan-hash.js";
import { SpecialistRunner, ToolNameSchema, validateToolParams } from "./specialist.js";
import { toArtifactReference, verifyArtifactIntegrity } from "./artifacts.js";
import type { LlmProvider } from "../llm/index.js";
import { SecurityBoundaryError, type WorkspaceRegistry } from "../security/jail.js";
import { computeContextHash, computePayloadHash } from "../security/approvals.js";
import { redactSensitiveCredentials, type AuditLogger } from "../security/audit.js";
import {
  READ_ONLY_TOOLS,
  isUncertainErrorMessage,
  buildDependencyBlockedPayload,
  buildUncertainOutcomePayload,
  buildCancelledLifecyclePayload,
  ConflictError,
  LeaseIntegrityError,
  hasValidActiveLeaseRow,
} from "../mission/lifecycle-payloads.js";

export const LEASE_TTL_MS = 30000; // 30 seconds
export const HEARTBEAT_INTERVAL_MS = 10000; // 10 seconds

export { ExecutionLease, ConflictError, LeaseIntegrityError };

export interface ExecuteMissionOptions {
  missionId: string;
  workspaceRoot?: string;
  operatorSubject?: string;
  credentialSessionRef?: string;
  taskActions?: Record<string, { tool: ToolName; params: Record<string, unknown> }>;
  signal?: AbortSignal;
}

/**
 * Bounded Sequential DAG Scheduler for CHIEF Controlled Mission Execution (Phase 4.4 Stage 3).
 *
 * Enforces:
 * 1. Strict pre-execution authorization & audit dual-check.
 * 2. Realtime canonical plan hash verification against approved hash.
 * 3. Workspace trust & substitution protection.
 * 4. Topological dependency ordering & cycle detection.
 * 5. Bounded sequential execution (max 20 tasks, 0 parallel spawns).
 * 6. Concurrency locking per mission.
 * 7. Micro-approval pausing and exact-parameter resumption.
 * 8. Interrupted execution reconciliation with UNCERTAIN_OUTCOME.
 */
export class SequentialDagScheduler {
  private activeExecutions = new Set<string>();
  private abortControllers = new Map<string, AbortController>();
  private activeExecutionPromises = new Map<string, Promise<void>>();
  private shuttingDown = false;
  private inFlightShutdown: Promise<{ abortedCount: number; timedOut: boolean }> | null = null;
  private specialistRunner?: SpecialistRunner;

  constructor(
    private executionEngine: ExecutionEngine,
    private missionManager: MissionManager,
    private workspaceRegistry: WorkspaceRegistry,
    private auditLogger: AuditLogger,
    llmProvider?: LlmProvider
  ) {
    if (llmProvider) {
      this.specialistRunner = new SpecialistRunner(llmProvider);
    }
  }

  private getUpstreamArtifactRefs(task: Task, allTasks: Task[]): ArtifactReference[] {
    const depIds = new Set(task.dependencies ?? []);
    if (depIds.size === 0) return [];
    const doneDeps = allTasks.filter((t) => depIds.has(t.id) && t.status === "DONE");
    const store = this.executionEngine.getArtifactStore();
    const refs: ArtifactReference[] = [];
    for (const dep of doneDeps) {
      const arts = store.listTaskArtifacts(dep.id, { includeSuperseded: false });
      for (const art of arts) {
        if (!verifyArtifactIntegrity(art)) {
          throw new SecurityBoundaryError(
            `Upstream artifact '${art.artifactId}' from task '${dep.id}' failed content hash integrity verification.`
          );
        }
        refs.push(toArtifactReference(art));
      }
    }
    return refs;
  }

  private recordToolArtifactIfApplicable(input: {
    missionId: string;
    task: Task;
    tool: ToolName;
    params: Record<string, unknown>;
    output: unknown;
    idempotencyKey: string;
  }): void {
    let artifactType: ArtifactType | null = null;
    if (input.tool === "write_file") artifactType = "file";
    else if (input.tool === "inspect_diff") artifactType = "diff";
    else if (input.tool === "run_approved_verification") artifactType = "verification";
    else if (input.tool === "execute_approved_command") artifactType = "report";
    if (!artifactType) return;

    const rawOut =
      typeof input.output === "string"
        ? input.output
        : JSON.stringify(input.output ?? "");
    const filePath =
      typeof input.params.path === "string" ? input.params.path : undefined;
    const content =
      input.tool === "write_file" && typeof input.params.content === "string"
        ? input.params.content
        : rawOut;
    const summary =
      rawOut.trim().slice(0, 300) ||
      `${input.tool} completed for task '${input.task.title}'.`;

    this.executionEngine.getArtifactStore().recordArtifact({
      missionId: input.missionId,
      taskId: input.task.id,
      producingRole: input.task.agentRole,
      producingTool: input.tool,
      artifactType,
      filePath,
      content,
      summary,
      idempotencyKey: input.idempotencyKey,
    });
  }

  private recordTaskReportArtifact(input: {
    missionId: string;
    task: Task;
    producingTool: ToolName;
    outputSummary: string;
  }): void {
    const trimmed = input.outputSummary.trim();
    if (!trimmed) return;
    this.executionEngine.getArtifactStore().recordArtifact({
      missionId: input.missionId,
      taskId: input.task.id,
      producingRole: input.task.agentRole,
      producingTool: input.producingTool,
      artifactType: "report",
      content: trimmed,
      summary: trimmed.slice(0, 300),
      idempotencyKey: `${input.missionId}:${input.task.id}:report`,
    });
  }

  public isExecuting(missionId: string): boolean {
    if (this.activeExecutions.has(missionId)) {
      return true;
    }
    const nowMs = Date.now();
    const row = this.missionManager["dbCtx"].sqlite
      .prepare(`
        SELECT status, cancelled_at, execution_lease_owner, execution_lease_expires_at
        FROM missions
        WHERE id = ?
      `)
      .get(missionId) as any;

    if (!row || row.cancelled_at) {
      return false;
    }
    if (
      row.status !== "PLANNING" &&
      row.status !== "WAITING_APPROVAL" &&
      row.status !== "EXECUTING"
    ) {
      return false;
    }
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

  /**
   * Atomically acquires persistent execution lease in SQLite with monotonic fencing token,
   * validates lease integrity (failing closed on corrupt/inconsistent fields),
   * revalidates and binds the approved plan hash & approval metadata at the atomic execution boundary,
   * and transitions mission status to 'EXECUTING' within one atomic transaction.
   */
  public acquireExecutionLease(
    missionId: string,
    workerId: string,
    expectedPlanHash?: string,
    expectedApprovalBinding?: {
      approvedAt: string;
      approvalAuditId: string;
      executionScope: ExecutionScope;
      workspaceRoot: string;
    }
  ): ExecutionLease {
    if (!workerId || typeof workerId !== "string" || !workerId.trim()) {
      throw new Error("Invalid workerId for execution lease acquisition.");
    }

    const nowMs = Date.now();
    const now = new Date(nowMs).toISOString();
    const expiresAt = new Date(nowMs + LEASE_TTL_MS).toISOString();

    const dbCtx = this.missionManager["dbCtx"];

    dbCtx.sqlite.exec("BEGIN IMMEDIATE TRANSACTION;");
    try {
      // 1. Fetch current mission state inside transaction
      const row = dbCtx.sqlite
        .prepare(
          `SELECT id, title, objective, summary, status, cancelled_at, plan_hash, approved_at,
                  approved_by, execution_scope, approval_audit_id, workspace_root,
                  execution_lease_owner, execution_lease_token, execution_lease_expires_at
           FROM missions WHERE id = ?`
        )
        .get(missionId) as any;

      if (!row) {
        throw new EntityNotFoundError("Mission", missionId);
      }

      // 2. Cancellation check
      if (row.cancelled_at) {
        throw new InvalidStateTransitionError(
          "mission",
          missionId,
          row.status,
          "Cannot acquire execution lease on a cancelled mission."
        );
      }

      // 3. State guard: must be in permitted execution status
      if (
        row.status !== "PLANNING" &&
        row.status !== "WAITING_APPROVAL" &&
        row.status !== "EXECUTING"
      ) {
        throw new InvalidStateTransitionError(
          "mission",
          missionId,
          row.status,
          `Cannot execute mission in '${row.status}' status. Only approved missions in 'PLANNING', 'WAITING_APPROVAL', or 'EXECUTING' can be executed.`
        );
      }

      // 4. Strict Lease State Classification & Integrity Validation
      // Rule 1: No owner and no expiry -> available for acquisition
      // Rule 2: Owner and valid future expiry -> active, reject acquisition
      // Rule 3: Owner and expired expiry -> eligible for takeover with a new fencing token
      // Rule 4: Owner present but expiry missing/invalid, or other inconsistent combinations -> fail closed with recoverable LeaseIntegrityError
      const rawOwner = row.execution_lease_owner;
      const rawExpiry = row.execution_lease_expires_at;
      const ownerEmpty = rawOwner === null || rawOwner === undefined || rawOwner === "";
      const ownerValid = typeof rawOwner === "string" && rawOwner.trim().length > 0;
      const expiryEmpty = rawExpiry === null || rawExpiry === undefined || rawExpiry === "";
      const parsedExpiry =
        typeof rawExpiry === "string" && rawExpiry.trim().length > 0 ? Date.parse(rawExpiry) : NaN;
      const expiryValid =
        typeof rawExpiry === "string" &&
        rawExpiry.trim().length > 0 &&
        Number.isFinite(parsedExpiry);
      const rawToken = row.execution_lease_token ?? 0;
      const tokenValid = Number.isInteger(Number(rawToken)) && Number(rawToken) >= 0;

      if (!tokenValid) {
        throw new LeaseIntegrityError(
          `Lease integrity violation: Mission '${missionId}' has invalid lease token '${row.execution_lease_token}'. Fail closed.`
        );
      }

      let isExpiredTakeover = false;
      if (ownerEmpty && expiryEmpty) {
        // Case 1: Clean available state
        isExpiredTakeover = false;
      } else if (ownerValid && expiryValid) {
        if (parsedExpiry > nowMs) {
          // Case 2: Active unexpired lease -> reject acquisition
          throw new ConflictError(
            `Mission '${missionId}' is currently executing under active lease by worker '${row.execution_lease_owner}'.`
          );
        }
        // Case 3: Expired lease -> eligible for takeover with incremented token
        isExpiredTakeover = true;
      } else {
        // Case 4: Inconsistent lease state (e.g. owner without expiry, expiry without owner, invalid date, whitespace owner) -> fail closed
        throw new LeaseIntegrityError(
          `Lease integrity violation: Mission '${missionId}' has inconsistent lease fields (owner: '${row.execution_lease_owner}', expiresAt: '${row.execution_lease_expires_at}'). Fail closed.`
        );
      }

      // 5. Revalidate the approved plan and approval binding at the atomic execution boundary
      if (!row.approved_at || !row.plan_hash) {
        throw new SecurityBoundaryError(
          `Mission '${missionId}' has not been approved for execution. Explicit human plan approval is required.`
        );
      }

      if (expectedPlanHash !== undefined) {
        if (!expectedPlanHash || row.plan_hash !== expectedPlanHash) {
          throw new SecurityBoundaryError(
            `Plan hash mismatch at atomic execution boundary: Expected approved plan hash '${expectedPlanHash}', but persisted mission plan hash is '${row.plan_hash}'. Approval invalidated.`
          );
        }
      }

      if (expectedApprovalBinding) {
        if (
          row.approved_at !== expectedApprovalBinding.approvedAt ||
          row.approval_audit_id !== expectedApprovalBinding.approvalAuditId ||
          row.execution_scope !== expectedApprovalBinding.executionScope ||
          row.workspace_root !== expectedApprovalBinding.workspaceRoot
        ) {
          throw new SecurityBoundaryError(
            `Approval binding mismatch at atomic execution boundary for mission '${missionId}'. Mission approval metadata changed after preflight.`
          );
        }
      }

      // Re-read task definitions directly inside this transaction to confirm no tasks were modified since preflight/approval
      const taskRows = dbCtx.sqlite
        .prepare(
          `SELECT id, status, sequence_order, agent_role, title, description, dependencies, expected_output
           FROM tasks WHERE mission_id = ? ORDER BY sequence_order ASC, id ASC;`
        )
        .all(missionId) as any[];

      if (!taskRows || taskRows.length === 0) {
        throw new SecurityBoundaryError(
          `Cannot execute mission '${missionId}' with 0 tasks.`
        );
      }

      const currentMissionPayload = {
        id: row.id,
        title: row.title,
        objective: row.objective,
        summary: row.summary,
        status: row.status,
        tasks: taskRows.map((t) => ({
          id: t.id,
          sequenceOrder: Number(t.sequence_order),
          agentRole: t.agent_role as AgentRole,
          title: t.title,
          description: t.description,
          dependencies: t.dependencies ? JSON.parse(t.dependencies) : [],
          expectedOutput: t.expected_output,
        })),
      } as Mission;

      const boundPlanHash = expectedPlanHash ?? row.plan_hash;
      const currentComputedHash = computePlanHash(currentMissionPayload);
      if (currentComputedHash !== boundPlanHash) {
        throw new SecurityBoundaryError(
          `Plan hash mismatch at atomic execution boundary: Persisted tasks have been modified since preflight (current: '${currentComputedHash}', approved: '${boundPlanHash}'). Entry into execution aborted.`
        );
      }

      // Preflight: refuse to start or resume execution while unresolved FAILED tasks remain
      const unresolvedFailedTasks = taskRows.filter((t) => t.status === "FAILED");
      if (unresolvedFailedTasks.length > 0) {
        throw new InvalidStateTransitionError(
          "mission",
          missionId,
          row.status,
          `Cannot execute mission while ${unresolvedFailedTasks.length} failed task(s) remain unresolved: ${unresolvedFailedTasks.map((t) => t.id).join(", ")}. Retry or resolve failed tasks first.`
        );
      }

      // 6. Atomic conditional update to acquire lease, transition to EXECUTING, increment token, and bind exact validated plan_hash
      const result = dbCtx.sqlite
        .prepare(`
          UPDATE missions
          SET
            status = 'EXECUTING',
            execution_lease_owner = ?,
            execution_lease_token = COALESCE(execution_lease_token, 0) + 1,
            execution_lease_expires_at = ?,
            execution_heartbeat_at = ?
          WHERE id = ?
            AND cancelled_at IS NULL
            AND approved_at IS NOT NULL
            AND plan_hash = ?
            AND status IN ('PLANNING', 'WAITING_APPROVAL', 'EXECUTING')
            AND (
              (
                ? = 0
                AND (execution_lease_owner IS NULL OR execution_lease_owner = '')
                AND (execution_lease_expires_at IS NULL OR execution_lease_expires_at = '')
              )
              OR
              (
                ? = 1
                AND execution_lease_owner = ?
                AND execution_lease_expires_at = ?
              )
            );
        `)
        .run(
          workerId,
          expiresAt,
          now,
          missionId,
          boundPlanHash,
          isExpiredTakeover ? 1 : 0,
          isExpiredTakeover ? 1 : 0,
          isExpiredTakeover ? rawOwner : null,
          isExpiredTakeover ? rawExpiry : null
        );

      if (result.changes !== 1) {
        throw new ConflictError(
          `Failed to acquire execution lease for mission '${missionId}' due to concurrent state change.`
        );
      }

      // 7. Read back updated fencing token and expiry
      const updated = dbCtx.sqlite
        .prepare(
          "SELECT execution_lease_token, execution_lease_expires_at, status FROM missions WHERE id = ? AND execution_lease_owner = ?"
        )
        .get(missionId, workerId) as any;

      if (!updated) {
        throw new ConflictError(`Failed to verify acquired lease for mission '${missionId}'.`);
      }

      dbCtx.sqlite.exec("COMMIT;");

      const transitionedFrom = row.status as MissionStatus;
      if (transitionedFrom !== "EXECUTING") {
        this.missionManager["emitEvent"]({
          type: "mission_status",
          missionId,
          status: "EXECUTING",
          timestamp: now,
        });
      }

      return {
        workerId,
        fencingToken: Number(updated.execution_lease_token),
        expiresAt: updated.execution_lease_expires_at,
        transitionedFrom,
      };
    } catch (err) {
      try {
        dbCtx.sqlite.exec("ROLLBACK;");
      } catch {
        // Rollback may fail if transaction already rolled back or closed
      }
      throw err;
    }
  }

  /**
   * Renews an active execution lease if the caller matches the current owner and fencing token,
   * and the lease has not expired yet (validated both in TypeScript and SQLite transaction).
   */
  public renewExecutionLease(missionId: string, workerId: string, fencingToken: number): boolean {
    if (!workerId || typeof workerId !== "string" || !workerId.trim()) {
      return false;
    }
    const nowMs = Date.now();
    const now = new Date(nowMs).toISOString();
    const newExpiresAt = new Date(nowMs + LEASE_TTL_MS).toISOString();

    const dbCtx = this.missionManager["dbCtx"];
    dbCtx.sqlite.exec("BEGIN IMMEDIATE TRANSACTION;");
    try {
      const row = dbCtx.sqlite
        .prepare(
          `SELECT status, cancelled_at, execution_lease_owner, execution_lease_token, execution_lease_expires_at
           FROM missions WHERE id = ?`
        )
        .get(missionId) as any;

      if (
        !row ||
        row.cancelled_at ||
        (row.status !== "PLANNING" && row.status !== "WAITING_APPROVAL" && row.status !== "EXECUTING") ||
        row.execution_lease_owner !== workerId ||
        Number(row.execution_lease_token) !== fencingToken ||
        typeof row.execution_lease_expires_at !== "string" ||
        !row.execution_lease_expires_at.trim()
      ) {
        dbCtx.sqlite.exec("ROLLBACK;");
        return false;
      }

      const parsedExpiry = Date.parse(row.execution_lease_expires_at);
      if (!Number.isFinite(parsedExpiry) || parsedExpiry <= nowMs) {
        dbCtx.sqlite.exec("ROLLBACK;");
        return false;
      }

      const result = dbCtx.sqlite
        .prepare(`
          UPDATE missions
          SET
            execution_lease_expires_at = ?,
            execution_heartbeat_at = ?
          WHERE id = ?
            AND execution_lease_owner = ?
            AND execution_lease_token = ?
            AND execution_lease_expires_at = ?
            AND cancelled_at IS NULL
            AND status IN ('PLANNING', 'WAITING_APPROVAL', 'EXECUTING');
        `)
        .run(newExpiresAt, now, missionId, workerId, fencingToken, row.execution_lease_expires_at);

      dbCtx.sqlite.exec("COMMIT;");
      return result.changes === 1;
    } catch {
      try {
        dbCtx.sqlite.exec("ROLLBACK;");
      } catch {
        // ignore rollback failure
      }
      return false;
    }
  }

  /**
   * Releases an execution lease if the caller matches the current owner and fencing token.
   * Stale workers with an older fencing token cannot release a newer worker's lease.
   */
  public releaseExecutionLease(missionId: string, workerId: string, fencingToken: number): boolean {
    const now = new Date().toISOString();

    const dbCtx = this.missionManager["dbCtx"];
    const result = dbCtx.sqlite
      .prepare(`
        UPDATE missions
        SET
          execution_lease_owner = NULL,
          execution_lease_expires_at = NULL,
          execution_heartbeat_at = ?
        WHERE id = ?
          AND execution_lease_owner = ?
          AND execution_lease_token = ?;
      `)
      .run(now, missionId, workerId, fencingToken);

    return result.changes === 1;
  }

  /**
   * Verifies that the worker still holds a valid, unexpired execution lease matching its fencing token.
   */
  public verifyExecutionLease(missionId: string, workerId: string, fencingToken: number): boolean {
    if (!workerId || typeof workerId !== "string" || !workerId.trim()) {
      return false;
    }
    const nowMs = Date.now();

    const dbCtx = this.missionManager["dbCtx"];
    const row = dbCtx.sqlite
      .prepare(`
        SELECT status, cancelled_at, execution_lease_owner, execution_lease_token, execution_lease_expires_at
        FROM missions
        WHERE id = ?
      `)
      .get(missionId) as any;

    if (
      !row ||
      row.cancelled_at ||
      (row.status !== "PLANNING" && row.status !== "WAITING_APPROVAL" && row.status !== "EXECUTING") ||
      row.execution_lease_owner !== workerId ||
      Number(row.execution_lease_token) !== fencingToken ||
      typeof row.execution_lease_expires_at !== "string" ||
      !row.execution_lease_expires_at.trim()
    ) {
      return false;
    }

    const parsedExpiry = Date.parse(row.execution_lease_expires_at);
    return Number.isFinite(parsedExpiry) && parsedExpiry > nowMs;
  }

  /**
   * Cancels in-flight mission execution and marks state safely inside one SQLite transaction.
   * - Reconciles IN_PROGRESS (fail-closed via READ_ONLY_TOOLS), VERIFYING (UNCERTAIN_OUTCOME),
   *   WAITING_APPROVAL (expires PENDING/APPROVED approvals; fail-closed if CONSUMED), and PENDING (CANCELLED_NOT_STARTED).
   * - Releases lease and increments execution_lease_token monotonically to fence stale workers.
   * - Records atomic audit log with approvalDecision: "OPERATOR_ACTION".
   */
  public async cancelMission(
    missionId: string,
    operatorSubject?: string
  ): Promise<Mission> {
    const dbCtx = this.missionManager["dbCtx"];
    const now = new Date().toISOString();
    const pendingEvents: Array<
      | { type: "task_status"; taskId: string; status: TaskStatus; timestamp: string }
      | { type: "mission_status"; missionId: string; status: MissionStatus; timestamp: string }
    > = [];

    dbCtx.sqlite.exec("BEGIN IMMEDIATE TRANSACTION;");
    try {
      const missionRow = dbCtx.sqlite
        .prepare(
          `SELECT id, status, cancelled_at, plan_hash, workspace_root,
                  execution_lease_owner, execution_lease_token
           FROM missions WHERE id = ?`
        )
        .get(missionId) as any;

      if (!missionRow) {
        throw new EntityNotFoundError("Mission", missionId);
      }

      if (
        missionRow.cancelled_at ||
        missionRow.status === "COMPLETED" ||
        missionRow.status === "FAILED"
      ) {
        throw new InvalidStateTransitionError(
          "mission",
          missionId,
          missionRow.status,
          missionRow.cancelled_at
            ? "Mission has already been cancelled."
            : "Cannot cancel a terminal mission."
        );
      }

      const taskRows = dbCtx.sqlite
        .prepare("SELECT * FROM tasks WHERE mission_id = ? ORDER BY sequence_order ASC, id ASC")
        .all(missionId) as any[];

      const counts = {
        inProgressUncertain: 0,
        inProgressReadOnly: 0,
        verifyingUncertain: 0,
        waitingApprovalCancelled: 0,
        waitingApprovalUncertain: 0,
        pendingCancelled: 0,
        pendingUncertain: 0,
        preservedDoneOrFailed: 0,
      };

      const expireTaskApprovalsStmt = dbCtx.sqlite.prepare(
        `UPDATE approvals
         SET status = 'EXPIRED', responded_at = COALESCE(responded_at, ?)
         WHERE task_id = ? AND status IN ('PENDING', 'APPROVED')`
      );

      for (const t of taskRows) {
        if (t.status === "DONE" || t.status === "FAILED") {
          counts.preservedDoneOrFailed++;
          continue;
        }

        let errorPayload: string;

        if (t.status === "IN_PROGRESS") {
          const isKnownReadOnly =
            typeof t.current_tool === "string" && READ_ONLY_TOOLS.has(t.current_tool);
          if (isKnownReadOnly) {
            counts.inProgressReadOnly++;
            errorPayload = buildCancelledLifecyclePayload({
              code: "CANCELLED_READ_ONLY",
              reason: `Task aborted due to mission cancellation while running read-only tool '${t.current_tool}'. No workspace side effects occurred.`,
              abortedAt: now,
              previousTaskStatus: "IN_PROGRESS",
              toolName: t.current_tool,
            });
          } else {
            counts.inProgressUncertain++;
            errorPayload = buildUncertainOutcomePayload({
              reason:
                "Task aborted due to mission cancellation while in-flight. External side effects may have occurred and were not undone.",
              timestamp: now,
              sideEffectType: t.current_tool ?? "unknown",
              toolName: t.current_tool ?? null,
              previousTaskStatus: "IN_PROGRESS",
              aborted: true,
            });
          }
        } else if (t.status === "VERIFYING") {
          counts.verifyingUncertain++;
          errorPayload = buildUncertainOutcomePayload({
            reason:
              "Task aborted due to mission cancellation during verification. Workspace and verification state could not be verified.",
            timestamp: now,
            sideEffectType: t.current_tool ?? "verification",
            toolName: t.current_tool ?? null,
            previousTaskStatus: "VERIFYING",
            aborted: true,
          });
        } else if (t.status === "WAITING_APPROVAL") {
          const apprRow = t.current_approval_id
            ? (dbCtx.sqlite
                .prepare("SELECT id, status FROM approvals WHERE id = ?")
                .get(t.current_approval_id) as { id: string; status: string } | undefined)
            : undefined;

          if (apprRow && apprRow.status === "CONSUMED") {
            counts.waitingApprovalUncertain++;
            errorPayload = buildUncertainOutcomePayload({
              reason:
                "Task aborted due to mission cancellation after micro-approval consumption. External side effects may have occurred.",
              timestamp: now,
              sideEffectType: t.current_tool ?? "unknown",
              toolName: t.current_tool ?? null,
              previousTaskStatus: "WAITING_APPROVAL",
              aborted: true,
            });
          } else {
            expireTaskApprovalsStmt.run(now, t.id);
            counts.waitingApprovalCancelled++;
            errorPayload = buildCancelledLifecyclePayload({
              code: "CANCELLED_WAITING_APPROVAL",
              reason: "Task aborted due to mission cancellation while awaiting micro-approval.",
              abortedAt: now,
              previousTaskStatus: "WAITING_APPROVAL",
              toolName: t.current_tool ?? null,
            });
          }
        } else if (t.status === "PENDING") {
          const consumedRow = dbCtx.sqlite
            .prepare(
              "SELECT id FROM approvals WHERE task_id = ? AND status = 'CONSUMED' LIMIT 1"
            )
            .get(t.id);
          const neverStarted =
            !t.started_at && !t.current_tool && !t.current_approval_id && !consumedRow;

          expireTaskApprovalsStmt.run(now, t.id);

          if (neverStarted) {
            counts.pendingCancelled++;
            errorPayload = buildCancelledLifecyclePayload({
              code: "CANCELLED_NOT_STARTED",
              reason: "Task did not start before mission cancellation.",
              abortedAt: now,
              previousTaskStatus: "PENDING",
            });
          } else {
            counts.pendingUncertain++;
            errorPayload = buildUncertainOutcomePayload({
              reason:
                "Pending task carried prior execution or approval state when mission was cancelled. Treated conservatively as uncertain.",
              timestamp: now,
              sideEffectType: t.current_tool ?? "unknown",
              toolName: t.current_tool ?? null,
              previousTaskStatus: "PENDING",
              aborted: true,
            });
          }
        } else {
          errorPayload = buildUncertainOutcomePayload({
            reason: `Task in unexpected state '${t.status}' aborted during cancellation.`,
            timestamp: now,
            sideEffectType: t.current_tool ?? "unknown",
            toolName: t.current_tool ?? null,
            aborted: true,
          });
        }

        const taskUpdate = dbCtx.sqlite
          .prepare(
            "UPDATE tasks SET status = 'FAILED', error_message = ?, completed_at = ? WHERE id = ? AND status = ?"
          )
          .run(errorPayload, now, t.id, t.status);

        if (taskUpdate.changes === 1) {
          pendingEvents.push({
            type: "task_status",
            taskId: t.id,
            status: "FAILED",
            timestamp: now,
          });
        }
      }

      const mUpdate = dbCtx.sqlite
        .prepare(`
          UPDATE missions
          SET
            status = 'FAILED',
            cancelled_at = ?,
            last_cancelled_at = ?,
            cancellation_count = COALESCE(cancellation_count, 0) + 1,
            failure_reason = 'Mission cancelled by operator.',
            completed_at = ?,
            execution_lease_owner = NULL,
            execution_lease_expires_at = NULL,
            execution_lease_token = COALESCE(execution_lease_token, 0) + 1,
            execution_heartbeat_at = ?
          WHERE id = ?
            AND cancelled_at IS NULL
            AND status IN ('DRAFT', 'PLANNING', 'EXECUTING', 'WAITING_APPROVAL');
        `)
        .run(now, now, now, now, missionId);

      if (mUpdate.changes !== 1) {
        throw new InvalidStateTransitionError(
          "mission",
          missionId,
          missionRow.status,
          "Failed to cancel mission due to concurrent state transition."
        );
      }

      pendingEvents.push({
        type: "mission_status",
        missionId,
        status: "FAILED",
        timestamp: now,
      });

      const canonicalWorkspace = (() => {
        if (!missionRow.workspace_root || typeof missionRow.workspace_root !== "string") {
          return process.cwd();
        }
        try {
          return fs.realpathSync(missionRow.workspace_root);
        } catch {
          return missionRow.workspace_root;
        }
      })();

      const prevToken = Number(missionRow.execution_lease_token ?? 0);
      const rawSummary = redactSensitiveCredentials(
        JSON.stringify({
          operatorSubject,
          cancelledAt: now,
          previousStatus: missionRow.status,
          previousLeaseOwner: missionRow.execution_lease_owner ?? null,
          previousFencingToken: prevToken,
          newFencingToken: prevToken + 1,
          reconciledCounts: counts,
        })
      );
      const boundedSummary =
        rawSummary.length > 20 * 1024
          ? rawSummary.slice(0, 20 * 1024) + "\n...[audit output truncated]"
          : rawSummary;

      dbCtx.sqlite
        .prepare(`
          INSERT INTO audit_logs (
            id, mission_id, task_id, agent_role, tool_name, operation,
            workspace_root, target_path_or_command, approval_id, approval_decision,
            status, block_reason, exit_code, output_summary, started_at, completed_at, duration_ms
          ) VALUES (?, ?, 'mission_root', 'reviewer', 'execute_approved_command', 'mission_cancellation', ?, ?, NULL, 'OPERATOR_ACTION', 'FAILED', 'Mission cancelled by operator.', NULL, ?, ?, ?, 0);
        `)
        .run(
          `audit_${randomUUID()}`,
          missionId,
          canonicalWorkspace,
          missionRow.plan_hash ?? missionId,
          boundedSummary,
          now,
          now
        );

      dbCtx.sqlite.exec("COMMIT;");
    } catch (err) {
      try {
        dbCtx.sqlite.exec("ROLLBACK;");
      } catch {
        // Ignore rollback errors if transaction was already closed
      }
      throw err;
    }

    // Signal abort to any active in-flight in-process execution loop after durable commit
    const controller = this.abortControllers.get(missionId);
    if (controller) {
      controller.abort();
    }

    for (const evt of pendingEvents) {
      this.missionManager["emitEvent"](evt);
    }

    this.activeExecutions.delete(missionId);
    this.abortControllers.delete(missionId);

    const updated = await this.missionManager.getMission(missionId);
    return updated!;
  }

  /**
   * Scans SQLite on startup for interrupted executions using persistent lease state:
   * - Never steals or reconciles missions holding a valid active lease.
   * - Classifies interrupted IN_PROGRESS tasks (read-only vs side-effect-capable) and VERIFYING tasks.
   * - Applies existing approval expiry semantics while preserving valid WAITING_APPROVAL missions.
   * - Reconciles missions only after classifying tasks and fences out stale workers monotonically.
   * - Fully transactional per mission and idempotent across repeated invocations.
   */
  public async scanAndReconcileInterruptedExecutions(): Promise<{
    reconciledTasks: number;
    reconciledMissions: number;
    skippedActiveLeases: number;
    preservedWaitingApproval: number;
  }> {
    const dbCtx = this.missionManager["dbCtx"];

    const candidateRows = dbCtx.sqlite
      .prepare(`
        SELECT id FROM missions WHERE status IN ('EXECUTING', 'WAITING_APPROVAL')
        UNION
        SELECT DISTINCT mission_id AS id FROM tasks WHERE status IN ('IN_PROGRESS', 'VERIFYING')
      `)
      .all() as Array<{ id: string }>;

    let reconciledTasks = 0;
    let reconciledMissions = 0;
    let skippedActiveLeases = 0;
    let preservedWaitingApproval = 0;

    for (const candidate of candidateRows) {
      const missionId = candidate.id;
      if (this.activeExecutions.has(missionId)) {
        skippedActiveLeases++;
        continue;
      }

      const nowMs = Date.now();
      const now = new Date(nowMs).toISOString();
      const pendingEvents: any[] = [];
      let missionTasksReconciled = 0;
      let missionReconciled = false;
      let waitingPreserved = false;

      dbCtx.sqlite.exec("BEGIN IMMEDIATE TRANSACTION;");
      try {
        if (this.activeExecutions.has(missionId)) {
          dbCtx.sqlite.exec("ROLLBACK;");
          skippedActiveLeases++;
          continue;
        }

        const missionRow = dbCtx.sqlite
          .prepare(
            `SELECT id, status, cancelled_at, plan_hash, workspace_root,
                    execution_lease_owner, execution_lease_token, execution_lease_expires_at
             FROM missions WHERE id = ?`
          )
          .get(missionId) as any;

        if (!missionRow) {
          dbCtx.sqlite.exec("ROLLBACK;");
          continue;
        }

        // Preserve any execution with a valid active lease
        if (hasValidActiveLeaseRow(missionRow, nowMs)) {
          dbCtx.sqlite.exec("ROLLBACK;");
          skippedActiveLeases++;
          continue;
        }

        const safeWorkspaceRoot = (() => {
          if (!missionRow.workspace_root || typeof missionRow.workspace_root !== "string") {
            return process.cwd();
          }
          try {
            return fs.realpathSync(missionRow.workspace_root);
          } catch {
            return missionRow.workspace_root;
          }
        })();

        const insertAuditSync = (entry: {
          taskId: string;
          agentRole: string;
          toolName: string;
          operation: string;
          targetPathOrCommand: string;
          approvalId?: string | null;
          approvalDecision: "AUTO_APPROVED" | "HUMAN_APPROVED" | "REJECTED" | "BLOCKED_POLICY";
          status: "SUCCESS" | "FAILED" | "BLOCKED" | "TIMEOUT";
          blockReason?: string | null;
          outputSummary?: string | null;
        }) => {
          const bound = (val?: string | null): string | null => {
            if (!val) return null;
            const sanitized = redactSensitiveCredentials(val);
            return sanitized.length > 20 * 1024
              ? sanitized.slice(0, 20 * 1024) + "\n...[audit output truncated]"
              : sanitized;
          };

          dbCtx.sqlite
            .prepare(`
              INSERT INTO audit_logs (
                id, mission_id, task_id, agent_role, tool_name, operation,
                workspace_root, target_path_or_command, approval_id, approval_decision,
                status, block_reason, exit_code, output_summary, started_at, completed_at, duration_ms
              ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, 0);
            `)
            .run(
              `audit_${randomUUID()}`,
              missionId,
              entry.taskId,
              entry.agentRole,
              entry.toolName,
              entry.operation,
              safeWorkspaceRoot,
              bound(entry.targetPathOrCommand) ?? missionId,
              entry.approvalId ?? null,
              entry.approvalDecision,
              entry.status,
              bound(entry.blockReason),
              bound(entry.outputSummary),
              now,
              now
            );
        };

        const taskRows = dbCtx.sqlite
          .prepare("SELECT * FROM tasks WHERE mission_id = ? ORDER BY sequence_order ASC, id ASC")
          .all(missionId) as any[];

        let hasUncertainOutcome = false;
        let hasInterruptedReadOnly = false;
        let expiredApprovalsCount = 0;

        for (const t of taskRows) {
          if (t.status === "IN_PROGRESS") {
            const isKnownReadOnly =
              typeof t.current_tool === "string" && READ_ONLY_TOOLS.has(t.current_tool);

            const errorPayload = isKnownReadOnly
              ? JSON.stringify({
                  code: "INTERRUPTED_FAILURE",
                  reason: `Server terminated abruptly while executing read-only inspection tool '${t.current_tool}'. No workspace side effects occurred.`,
                  interruptedAt: now,
                  sideEffectType: "none",
                  toolName: t.current_tool,
                  previousTaskStatus: "IN_PROGRESS",
                  requiresManualReconciliation: false,
                })
              : JSON.stringify({
                  code: "UNCERTAIN_OUTCOME",
                  reason:
                    "Server terminated abruptly while executing a side-effect-capable operation. The workspace state could not be verified.",
                  interruptedAt: now,
                  sideEffectType: t.current_tool ?? "unknown",
                  toolName: t.current_tool ?? undefined,
                  previousTaskStatus: "IN_PROGRESS",
                  requiresManualReconciliation: true,
                });

            if (isKnownReadOnly) {
              hasInterruptedReadOnly = true;
            } else {
              hasUncertainOutcome = true;
            }

            const taskUpdate = dbCtx.sqlite
              .prepare(
                "UPDATE tasks SET status = 'FAILED', error_message = ?, completed_at = ? WHERE id = ? AND status = 'IN_PROGRESS'"
              )
              .run(errorPayload, now, t.id);

            if (taskUpdate.changes === 1) {
              missionTasksReconciled++;
              pendingEvents.push({
                type: "task_status",
                taskId: t.id,
                status: "FAILED",
                timestamp: now,
              });
              insertAuditSync({
                taskId: t.id,
                agentRole: t.agent_role ?? "engineer",
                toolName: t.current_tool ?? "execute_approved_command",
                operation: "task_crash_recovery",
                targetPathOrCommand: t.current_tool ?? t.id,
                approvalId: t.current_approval_id ?? null,
                approvalDecision: "BLOCKED_POLICY",
                status: "FAILED",
                blockReason: isKnownReadOnly
                  ? `Interrupted read-only task (${t.current_tool})`
                  : "Interrupted side-effect-capable task classified as UNCERTAIN_OUTCOME",
                outputSummary: errorPayload,
              });
            }
          } else if (t.status === "VERIFYING") {
            hasUncertainOutcome = true;
            const errorPayload = JSON.stringify({
              code: "UNCERTAIN_OUTCOME",
              reason:
                "Server terminated abruptly during task verification before outcome could be finalized. Workspace and verification state could not be verified.",
              interruptedAt: now,
              sideEffectType: t.current_tool ?? "verification",
              toolName: t.current_tool ?? undefined,
              previousTaskStatus: "VERIFYING",
              requiresManualReconciliation: true,
            });

            const taskUpdate = dbCtx.sqlite
              .prepare(
                "UPDATE tasks SET status = 'FAILED', error_message = ?, completed_at = ? WHERE id = ? AND status = 'VERIFYING'"
              )
              .run(errorPayload, now, t.id);

            if (taskUpdate.changes === 1) {
              missionTasksReconciled++;
              pendingEvents.push({
                type: "task_status",
                taskId: t.id,
                status: "FAILED",
                timestamp: now,
              });
              insertAuditSync({
                taskId: t.id,
                agentRole: t.agent_role ?? "reviewer",
                toolName: t.current_tool ?? "run_approved_verification",
                operation: "task_crash_recovery",
                targetPathOrCommand: t.current_tool ?? t.id,
                approvalId: t.current_approval_id ?? null,
                approvalDecision: "BLOCKED_POLICY",
                status: "FAILED",
                blockReason:
                  "Interrupted VERIFYING task classified conservatively as UNCERTAIN_OUTCOME",
                outputSummary: JSON.stringify({
                  classification: "UNCERTAIN_OUTCOME",
                  previousTaskStatus: "VERIFYING",
                  toolName: t.current_tool ?? null,
                  currentApprovalId: t.current_approval_id ?? null,
                  preservedOutputSummary: t.output_summary ?? null,
                  interruptedAt: now,
                }),
              });
            }
          } else if (t.status === "WAITING_APPROVAL" && t.current_approval_id) {
            const apprRow = dbCtx.sqlite
              .prepare("SELECT id, status, expires_at FROM approvals WHERE id = ?")
              .get(t.current_approval_id) as any;

            if (apprRow && apprRow.status === "PENDING") {
              const parsedApprExpiry =
                typeof apprRow.expires_at === "string" ? Date.parse(apprRow.expires_at) : NaN;
              if (Number.isFinite(parsedApprExpiry) && parsedApprExpiry <= nowMs) {
                const expRes = dbCtx.sqlite
                  .prepare("UPDATE approvals SET status = 'EXPIRED' WHERE id = ? AND status = 'PENDING'")
                  .run(apprRow.id);
                if (expRes.changes === 1) {
                  expiredApprovalsCount++;
                }
              }
            }
          }
        }

        // Re-evaluate post-classification task state for this mission
        const refreshedTasks = dbCtx.sqlite
          .prepare("SELECT status, error_message FROM tasks WHERE mission_id = ?")
          .all(missionId) as Array<{ status: string; error_message: string | null }>;

        const anyUncertainTotal =
          hasUncertainOutcome ||
          refreshedTasks.some(
            (t) => t.status === "FAILED" && isUncertainErrorMessage(t.error_message)
          );
        const anyFailedTotal =
          missionTasksReconciled > 0 || refreshedTasks.some((t) => t.status === "FAILED");
        const anyWaitingApproval = refreshedTasks.some((t) => t.status === "WAITING_APPROVAL");
        const hadStaleLease = Boolean(
          (missionRow.execution_lease_owner !== null &&
            missionRow.execution_lease_owner !== undefined &&
            missionRow.execution_lease_owner !== "") ||
            (missionRow.execution_lease_expires_at !== null &&
              missionRow.execution_lease_expires_at !== undefined &&
              missionRow.execution_lease_expires_at !== "")
        );

        const prevToken = Number(missionRow.execution_lease_token ?? 0);

        if (missionRow.status === "EXECUTING" && !missionRow.cancelled_at) {
          if (anyFailedTotal) {
            const failureReason = anyUncertainTotal
              ? "Mission interrupted by server restart with uncertain task outcome."
              : "Mission interrupted by server restart while executing read-only task(s).";

            const mUpdate = dbCtx.sqlite
              .prepare(`
                UPDATE missions
                SET
                  status = 'FAILED',
                  failure_reason = ?,
                  completed_at = ?,
                  execution_lease_owner = NULL,
                  execution_lease_expires_at = NULL,
                  execution_lease_token = COALESCE(execution_lease_token, 0) + 1,
                  execution_heartbeat_at = ?
                WHERE id = ? AND status = 'EXECUTING';
              `)
              .run(failureReason, now, now, missionId);

            if (mUpdate.changes === 1) {
              missionReconciled = true;
              pendingEvents.push({
                type: "mission_status",
                missionId,
                status: "FAILED",
                timestamp: now,
              });
              insertAuditSync({
                taskId: "mission_root",
                agentRole: "reviewer",
                toolName: "execute_approved_command",
                operation: "mission_crash_recovery",
                targetPathOrCommand: missionRow.plan_hash ?? missionId,
                approvalDecision: "BLOCKED_POLICY",
                status: "FAILED",
                blockReason: failureReason,
                outputSummary: JSON.stringify({
                  previousMissionStatus: "EXECUTING",
                  recoveredStatus: "FAILED",
                  reconciledTaskCount: missionTasksReconciled,
                  hasUncertainOutcome: anyUncertainTotal,
                  hasInterruptedReadOnly,
                  previousLeaseOwner: missionRow.execution_lease_owner ?? null,
                  previousFencingToken: prevToken,
                  newFencingToken: prevToken + 1,
                  recoveredAt: now,
                }),
              });
            }
          } else if (anyWaitingApproval) {
            const mUpdate = dbCtx.sqlite
              .prepare(`
                UPDATE missions
                SET
                  status = 'WAITING_APPROVAL',
                  execution_lease_owner = NULL,
                  execution_lease_expires_at = NULL,
                  execution_lease_token = COALESCE(execution_lease_token, 0) + 1,
                  execution_heartbeat_at = ?
                WHERE id = ? AND status = 'EXECUTING';
              `)
              .run(now, missionId);

            if (mUpdate.changes === 1) {
              missionReconciled = true;
              waitingPreserved = true;
              pendingEvents.push({
                type: "mission_status",
                missionId,
                status: "WAITING_APPROVAL",
                timestamp: now,
              });
              insertAuditSync({
                taskId: "mission_root",
                agentRole: "reviewer",
                toolName: "execute_approved_command",
                operation: "mission_crash_recovery",
                targetPathOrCommand: missionRow.plan_hash ?? missionId,
                approvalDecision: "BLOCKED_POLICY",
                status: "SUCCESS",
                outputSummary: JSON.stringify({
                  previousMissionStatus: "EXECUTING",
                  recoveredStatus: "WAITING_APPROVAL",
                  expiredApprovalsCount,
                  previousLeaseOwner: missionRow.execution_lease_owner ?? null,
                  previousFencingToken: prevToken,
                  newFencingToken: prevToken + 1,
                  recoveredAt: now,
                }),
              });
            }
          } else if (hadStaleLease) {
            // Do not mark mission FAILED solely because its lease expired when no tasks failed or were interrupted;
            // clear stale lease and bump fencing token to fence out any stale worker.
            const mUpdate = dbCtx.sqlite
              .prepare(`
                UPDATE missions
                SET
                  execution_lease_owner = NULL,
                  execution_lease_expires_at = NULL,
                  execution_lease_token = COALESCE(execution_lease_token, 0) + 1,
                  execution_heartbeat_at = ?
                WHERE id = ? AND status = 'EXECUTING';
              `)
              .run(now, missionId);

            if (mUpdate.changes === 1) {
              missionReconciled = true;
              insertAuditSync({
                taskId: "mission_root",
                agentRole: "reviewer",
                toolName: "execute_approved_command",
                operation: "mission_lease_recovery",
                targetPathOrCommand: missionRow.plan_hash ?? missionId,
                approvalDecision: "BLOCKED_POLICY",
                status: "SUCCESS",
                outputSummary: JSON.stringify({
                  previousMissionStatus: "EXECUTING",
                  recoveredStatus: "EXECUTING",
                  reason: "Cleared expired lease without interrupted tasks; mission remains resumable.",
                  previousLeaseOwner: missionRow.execution_lease_owner ?? null,
                  previousFencingToken: prevToken,
                  newFencingToken: prevToken + 1,
                  recoveredAt: now,
                }),
              });
            }
          }
        } else if (missionRow.status === "WAITING_APPROVAL") {
          waitingPreserved = true;
          if (hadStaleLease) {
            dbCtx.sqlite
              .prepare(`
                UPDATE missions
                SET
                  execution_lease_owner = NULL,
                  execution_lease_expires_at = NULL,
                  execution_lease_token = COALESCE(execution_lease_token, 0) + 1,
                  execution_heartbeat_at = ?
                WHERE id = ? AND status = 'WAITING_APPROVAL';
              `)
              .run(now, missionId);
          }
        } else if (hadStaleLease) {
          // Clear any stray stale lease on other non-EXECUTING missions whose orphan tasks were reconciled
          dbCtx.sqlite
            .prepare(`
              UPDATE missions
              SET
                execution_lease_owner = NULL,
                execution_lease_expires_at = NULL,
                execution_lease_token = COALESCE(execution_lease_token, 0) + 1,
                execution_heartbeat_at = ?
              WHERE id = ?;
            `)
            .run(now, missionId);
        }

        dbCtx.sqlite.exec("COMMIT;");
      } catch (err) {
        try {
          dbCtx.sqlite.exec("ROLLBACK;");
        } catch {
          // ignore rollback error
        }
        throw err;
      }

      if (waitingPreserved) {
        preservedWaitingApproval++;
      }
      reconciledTasks += missionTasksReconciled;
      if (missionReconciled) {
        reconciledMissions++;
      }

      for (const evt of pendingEvents) {
        this.missionManager["emitEvent"](evt);
      }
    }

    return {
      reconciledTasks,
      reconciledMissions,
      skippedActiveLeases,
      preservedWaitingApproval,
    };
  }

  /**
   * Main controlled execution method.
   */
  public async executeMission(options: ExecuteMissionOptions): Promise<Mission> {
    const { missionId } = options;

    if (this.shuttingDown) {
      throw new ConflictError(
        `Server is shutting down; new execution for mission '${missionId}' is rejected.`
      );
    }

    // 1. Synchronous In-Process Reservation (closes TOCTOU race window before first await)
    if (this.activeExecutions.has(missionId)) {
      throw new ConflictError(
        `Mission '${missionId}' is already executing. Concurrent duplicate execution is prohibited.`
      );
    }
    this.activeExecutions.add(missionId);

    let resolveExecDone!: () => void;
    const execDonePromise = new Promise<void>((res) => {
      resolveExecDone = res;
    });
    this.activeExecutionPromises.set(missionId, execDonePromise);

    const controller = new AbortController();
    this.abortControllers.set(missionId, controller);

    const mergedSignal = options.signal;
    if (mergedSignal) {
      mergedSignal.addEventListener("abort", () => controller.abort(), { once: true });
    }

    let lease: ExecutionLease | undefined;
    let heartbeatTimer: NodeJS.Timeout | undefined;

    try {
      const mission = await this.missionManager.getMission(missionId);
      if (!mission) {
        throw new EntityNotFoundError("Mission", missionId);
      }

      // 1. Approval Gate
      if (
        !mission.approvedAt ||
        !mission.planHash ||
        !mission.executionScope ||
        !mission.approvalAuditId
      ) {
        throw new SecurityBoundaryError(
          `Mission '${missionId}' has not been approved for execution. Explicit human plan approval is required.`
        );
      }

      // 2. State Guard
      if (
        mission.status !== "PLANNING" &&
        mission.status !== "WAITING_APPROVAL" &&
        mission.status !== "EXECUTING"
      ) {
        throw new InvalidStateTransitionError(
          "mission",
          missionId,
          mission.status,
          "Only approved missions in 'PLANNING', 'WAITING_APPROVAL', or 'EXECUTING' status can be executed."
        );
      }

      // 3. Dual-Check Audit Record Verification (Proposal Section 4.2)
      const auditRecord = this.missionManager["dbCtx"].sqlite
        .prepare(`
          SELECT id, output_summary, workspace_root, target_path_or_command, started_at
          FROM audit_logs
          WHERE id = ? AND mission_id = ? AND operation = 'mission_plan_approval' AND status = 'SUCCESS'
          LIMIT 1;
        `)
        .get(mission.approvalAuditId, mission.id) as any;

      if (!auditRecord) {
        throw new SecurityBoundaryError(
          `Audit evidence missing: Approval audit record '${mission.approvalAuditId}' not found for mission '${missionId}'.`
        );
      }

      if (auditRecord.target_path_or_command !== mission.planHash) {
        throw new SecurityBoundaryError(
          `Audit evidence mismatch: Audit plan hash '${auditRecord.target_path_or_command}' does not match mission plan hash '${mission.planHash}'.`
        );
      }

      if (auditRecord.workspace_root !== mission.workspaceRoot) {
        throw new SecurityBoundaryError(
          `Audit evidence mismatch: Audit workspaceRoot '${auditRecord.workspace_root}' does not match mission workspaceRoot '${mission.workspaceRoot}'.`
        );
      }

      if (auditRecord.started_at !== mission.approvedAt) {
        throw new SecurityBoundaryError(
          `Audit evidence mismatch: Audit approval timestamp '${auditRecord.started_at}' does not match mission approvedAt '${mission.approvedAt}'.`
        );
      }

      try {
        const summary = JSON.parse(auditRecord.output_summary);
        if (summary.approvedBy !== mission.approvedBy) {
          throw new SecurityBoundaryError(
            `Audit evidence mismatch: Audit approvedBy '${summary.approvedBy}' does not match mission approvedBy '${mission.approvedBy}'.`
          );
        }
        if (summary.executionScope !== mission.executionScope) {
          throw new SecurityBoundaryError(
            `Audit evidence mismatch: Audit executionScope '${summary.executionScope}' does not match mission executionScope '${mission.executionScope}'.`
          );
        }
      } catch (err: any) {
        if (err instanceof SecurityBoundaryError) throw err;
        throw new SecurityBoundaryError(
          `Audit evidence corrupted: Failed to parse approval audit summary: ${err.message}`
        );
      }

      // 4. Canonical Plan Hash Immediate Recomputation & Verification
      const currentPlanHash = computePlanHash(mission);
      if (currentPlanHash !== mission.planHash) {
        throw new SecurityBoundaryError(
          `Plan hash mismatch: Persisted plan has been modified since approval (current: '${currentPlanHash}', approved: '${mission.planHash}'). Plan approval invalidated; a new human approval is required.`
        );
      }

      // 5. Workspace Validation & Substitution Check
      if (!mission.workspaceRoot) {
        throw new SecurityBoundaryError(
          `Approved mission '${missionId}' has no workspaceRoot configured.`
        );
      }
      const approvedCanonicalWorkspace = fs.realpathSync(mission.workspaceRoot);

      if (options.workspaceRoot) {
        const clientCanonicalWorkspace = fs.existsSync(options.workspaceRoot)
          ? fs.realpathSync(options.workspaceRoot)
          : path.resolve(options.workspaceRoot);

        if (clientCanonicalWorkspace !== approvedCanonicalWorkspace) {
          throw new SecurityBoundaryError(
            `Security violation: Workspace substitution detected. Client requested workspace '${options.workspaceRoot}' (${clientCanonicalWorkspace}) does not match approved workspace '${mission.workspaceRoot}' (${approvedCanonicalWorkspace}).`
          );
        }
      }

      if (!this.workspaceRegistry.isApproved(approvedCanonicalWorkspace)) {
        throw new SecurityBoundaryError(
          `Security violation: Workspace '${approvedCanonicalWorkspace}' is not approved in WorkspaceRegistry.`
        );
      }

      if (!this.workspaceRegistry.isVerificationTrusted(approvedCanonicalWorkspace)) {
        throw new SecurityBoundaryError(
          `Security violation: Workspace '${approvedCanonicalWorkspace}' is not trusted for verification execution in WorkspaceRegistry.`
        );
      }

      // 6. Task Count Limits
      if (!mission.tasks || mission.tasks.length === 0) {
        throw new SecurityBoundaryError(
          `Cannot execute mission '${missionId}' with 0 tasks.`
        );
      }
      if (mission.tasks.length > 20) {
        throw new SecurityBoundaryError(
          `Mission task count (${mission.tasks.length}) exceeds maximum allowable limit of 20 tasks.`
        );
      }

      // 7. DAG Topological Sort & Validation
      const orderedTasks = this.buildTopologicalOrder(mission.tasks);

      // 8. Atomic Persistent Execution Lease Acquisition & Plan Revalidation in SQLite
      const workerId = `worker_${process.pid}_${randomUUID()}`;
      lease = this.acquireExecutionLease(missionId, workerId, mission.planHash, {
        approvedAt: mission.approvedAt,
        approvalAuditId: mission.approvalAuditId,
        executionScope: mission.executionScope,
        workspaceRoot: mission.workspaceRoot,
      });

      // 9. Start Background Heartbeat
      heartbeatTimer = setInterval(() => {
        try {
          if (!lease) return;
          const renewed = this.renewExecutionLease(missionId, lease.workerId, lease.fencingToken);
          if (!renewed) {
            controller.abort();
            if (heartbeatTimer) clearInterval(heartbeatTimer);
          }
        } catch {
          controller.abort();
          if (heartbeatTimer) clearInterval(heartbeatTimer);
        }
      }, HEARTBEAT_INTERVAL_MS);
      if (typeof heartbeatTimer?.unref === "function") {
        heartbeatTimer.unref();
      }

      const assertFenced = (actionDesc: string) => {
        if (!lease || !this.verifyExecutionLease(missionId, lease.workerId, lease.fencingToken)) {
          controller.abort();
          throw new ConflictError(
            `Execution lease lost or expired for mission '${missionId}' (worker: '${lease?.workerId}', token: ${lease?.fencingToken}). Stale worker prevented from ${actionDesc}.`
          );
        }
      };

      // If transitioned from PLANNING, log mission_execution_start audit record
      // (Atomic state transition to EXECUTING was already committed during lease acquisition)
      if (lease.transitionedFrom === "PLANNING") {
        await this.auditLogger.log({
          missionId,
          taskId: "mission_root",
          agentRole: "reviewer",
          toolName: "execute_approved_command",
          operation: "mission_execution_start",
          workspaceRoot: approvedCanonicalWorkspace,
          targetPathOrCommand: mission.planHash,
          approvalDecision: "HUMAN_APPROVED",
          status: "SUCCESS",
          outputSummary: JSON.stringify({
            executionScope: mission.executionScope,
            taskCount: mission.tasks.length,
            operatorSubject: options.operatorSubject,
            workerId: lease.workerId,
            fencingToken: lease.fencingToken,
          }),
          startedAt: new Date().toISOString(),
          completedAt: new Date().toISOString(),
          durationMs: 0,
        });
      }

      // 10. Sequential Execution Loop with Fencing Enforcement
      for (const task of orderedTasks) {
        if (controller.signal.aborted) {
          break;
        }

        assertFenced("dispatching next task");

        // Fetch fresh task state
        const currentMission = await this.missionManager.getMission(missionId);
        if (!currentMission || currentMission.status === "FAILED" || currentMission.cancelledAt) {
          break;
        }

        const currentTask = currentMission.tasks.find((t) => t.id === task.id);
        if (!currentTask) break;

        // Verify dependencies
        const depCheck = this.checkDependencies(currentTask, currentMission.tasks);
        if (depCheck.hasFailedDependency) {
          assertFenced("committing dependency failure");

          // Blocked by failed prerequisite — persist structured zero-side-effect dependency block
          const failPayload = buildDependencyBlockedPayload(depCheck.failedDepId!);
          const blockedAt = new Date().toISOString();
          await this.missionManager["dbCtx"].db
            .update(tasks)
            .set({
              status: "FAILED",
              errorMessage: failPayload,
              completedAt: blockedAt,
            })
            .where(eq(tasks.id, currentTask.id));

          await this.auditLogger.log({
            missionId,
            taskId: currentTask.id,
            agentRole: currentTask.agentRole,
            toolName: "execute_approved_command",
            operation: "task_dependency_blocked",
            workspaceRoot: approvedCanonicalWorkspace,
            targetPathOrCommand: depCheck.failedDepId ?? currentTask.id,
            approvalDecision: "BLOCKED_POLICY",
            status: "FAILED",
            blockReason: `Blocked: Prerequisite dependency '${depCheck.failedDepId}' failed.`,
            outputSummary: failPayload,
            startedAt: blockedAt,
            completedAt: blockedAt,
            durationMs: 0,
          });

          this.missionManager["emitEvent"]({
            type: "task_status",
            taskId: currentTask.id,
            status: "FAILED",
            timestamp: blockedAt,
          });

          await this.missionManager.transitionMissionStatus(
            missionId,
            "FAILED",
            `Task '${currentTask.id}' failed: Blocked: Prerequisite dependency '${depCheck.failedDepId}' failed.`
          );
          return (await this.missionManager.getMission(missionId))!;
        }

        if (!depCheck.allDone) {
          // Unmet dependencies
          throw new PlanValidationError(
            `Task '${currentTask.id}' scheduled before prerequisite dependencies completed.`
          );
        }

        // Skip completed tasks
        if (currentTask.status === "DONE") {
          continue;
        }

        // Handle Resuming WAITING_APPROVAL Task
        if (currentTask.status === "WAITING_APPROVAL") {
          const failClosedWaitingTask = async (reason: string): Promise<Mission> => {
            assertFenced("failing non-resumable WAITING_APPROVAL task");
            await this.missionManager["dbCtx"].db
              .update(tasks)
              .set({
                status: "FAILED",
                errorMessage: reason,
                currentApprovalId: null,
                currentTool: null,
                completedAt: new Date().toISOString(),
              })
              .where(eq(tasks.id, currentTask.id));

            this.missionManager["emitEvent"]({
              type: "task_status",
              taskId: currentTask.id,
              status: "FAILED",
              timestamp: new Date().toISOString(),
            });

            await this.missionManager.transitionMissionStatus(
              missionId,
              "FAILED",
              `Task '${currentTask.id}' failed: ${reason}`
            );
            return (await this.missionManager.getMission(missionId))!;
          };

          if (!currentTask.currentApprovalId) {
            return failClosedWaitingTask(
              `Task '${currentTask.id}' in WAITING_APPROVAL is missing currentApprovalId.`
            );
          }

          const [approvalRecord] = await this.missionManager["dbCtx"].db
            .select()
            .from(approvals)
            .where(eq(approvals.id, currentTask.currentApprovalId));

          if (!approvalRecord) {
            return failClosedWaitingTask(
              `Approval request '${currentTask.currentApprovalId}' was not found.`
            );
          }

          if (approvalRecord.taskId !== currentTask.id) {
            return failClosedWaitingTask(
              `Approval request '${currentTask.currentApprovalId}' is bound to task '${approvalRecord.taskId}', not '${currentTask.id}'.`
            );
          }

          if (approvalRecord.status === "PENDING") {
            // Still waiting for human decision
            if (currentMission.status !== "WAITING_APPROVAL") {
              await this.missionManager.transitionMissionStatus(
                missionId,
                "WAITING_APPROVAL"
              );
            }
            return (await this.missionManager.getMission(missionId))!;
          }

          if (approvalRecord.status === "REJECTED") {
            return failClosedWaitingTask(
              `Human rejected approval request '${currentTask.currentApprovalId}'.`
            );
          }

          if (approvalRecord.status !== "APPROVED") {
            return failClosedWaitingTask(
              `Approval request '${currentTask.currentApprovalId}' is in non-resumable status '${approvalRecord.status}'.`
            );
          }

          if (new Date(approvalRecord.expiresAt) <= new Date()) {
            await this.missionManager["dbCtx"].db
              .update(approvals)
              .set({ status: "EXPIRED" })
              .where(eq(approvals.id, approvalRecord.id));
            return failClosedWaitingTask(
              `Approval request '${currentTask.currentApprovalId}' expired at ${approvalRecord.expiresAt}.`
            );
          }

          if (approvalRecord.status === "APPROVED") {
            assertFenced("resuming approved task");

            // Resume the exact persisted action without regenerating parameters,
            // revalidating tool name, actionType, workspace, payload hash, and strict schema
            // before transitioning/invoking.
            const rawToolName =
              currentTask.currentTool ??
              (approvalRecord.actionType === "file_write"
                ? "write_file"
                : "run_approved_verification");

            const parsedTool = ToolNameSchema.safeParse(rawToolName);
            if (!parsedTool.success) {
              return failClosedWaitingTask(
                `Stored tool '${rawToolName}' for approval '${currentTask.currentApprovalId}' is invalid.`
              );
            }
            const toolName = parsedTool.data;

            const expectedActionType = toolName === "write_file" ? "file_write" : "command_exec";
            if (approvalRecord.actionType !== expectedActionType) {
              return failClosedWaitingTask(
                `Stored tool '${toolName}' (actionType '${expectedActionType}') mismatches approval actionType '${approvalRecord.actionType}'.`
              );
            }

            if (approvalRecord.workspaceRoot !== approvedCanonicalWorkspace) {
              return failClosedWaitingTask(
                `Approval request '${currentTask.currentApprovalId}' is bound to workspace '${approvalRecord.workspaceRoot}', not '${approvedCanonicalWorkspace}'.`
              );
            }

            let params: Record<string, unknown>;
            try {
              const rawParsed = JSON.parse(approvalRecord.payload);
              if (!rawParsed || typeof rawParsed !== "object" || Array.isArray(rawParsed)) {
                throw new Error("Approval payload must be a JSON object.");
              }
              validateToolParams(toolName, rawParsed as Record<string, unknown>);
              params = rawParsed as Record<string, unknown>;
            } catch (parseErr) {
              return failClosedWaitingTask(
                `Stored invocation payload for approval '${currentTask.currentApprovalId}' failed validation: ${
                  parseErr instanceof Error ? parseErr.message : String(parseErr)
                }`
              );
            }

            const expectedContextHash = computeContextHash({
              missionId,
              taskId: currentTask.id,
              agentRole: currentTask.agentRole,
              toolName,
              actionType: expectedActionType,
              workspaceRoot: approvedCanonicalWorkspace,
              paramsOrPayload: params,
            });
            const isContextHashMatch = expectedContextHash === approvalRecord.payloadHash;
            const isDirectPayloadMatch =
              computePayloadHash(approvalRecord.payload) === approvalRecord.payloadHash;
            if (!isContextHashMatch && !isDirectPayloadMatch) {
              return failClosedWaitingTask(
                `Stored invocation payload hash mismatch for approval '${currentTask.currentApprovalId}'.`
              );
            }

            if (currentMission.status === "WAITING_APPROVAL") {
              await this.missionManager.transitionMissionStatus(missionId, "EXECUTING");
            }

            // Transition task to IN_PROGRESS
            await this.missionManager.transitionTaskStatus(
              currentTask.id,
              "IN_PROGRESS"
            );

            try {
              const res = await this.executionEngine.invokeTool({
                missionId,
                taskId: currentTask.id,
                role: currentTask.agentRole,
                tool: toolName,
                params,
                workspaceRoot: approvedCanonicalWorkspace,
                approvalId: currentTask.currentApprovalId,
                executionScope: mission.executionScope,
                signal: controller.signal,
              });

              if (controller.signal.aborted) {
                return (await this.missionManager.getMission(missionId))!;
              }

              assertFenced("committing approved task completion");

              if (res.status === "COMPLETED") {
                await this.missionManager["dbCtx"].db
                  .update(tasks)
                  .set({ currentApprovalId: null, currentTool: null })
                  .where(eq(tasks.id, currentTask.id));

                const rawApprovedOut =
                  typeof res.output === "string"
                    ? res.output
                    : JSON.stringify(res.output ?? "");

                this.recordToolArtifactIfApplicable({
                  missionId,
                  task: currentTask,
                  tool: toolName,
                  params,
                  output: res.output,
                  idempotencyKey: `${missionId}:${currentTask.id}:approved:${currentTask.currentApprovalId}:${toolName}`,
                });

                if (!options.taskActions?.[currentTask.id] && this.specialistRunner) {
                  let contToolSeq = 0;
                  let lastContTool: ToolName = toolName;
                  const upstreamArtifacts = this.getUpstreamArtifactRefs(
                    currentTask,
                    currentMission.tasks
                  );
                  const contRes = await this.specialistRunner.runTask({
                    mission: currentMission,
                    task: currentTask,
                    upstreamTasks: currentMission.tasks,
                    upstreamArtifacts,
                    workspaceRoot: approvedCanonicalWorkspace,
                    executionScope: mission.executionScope,
                    signal: controller.signal,
                    initialSteps: [{ step: 1, tool: toolName, output: rawApprovedOut }],
                    assertFenced,
                    invokeTool: async ({ tool, params: stepParams }) => {
                      lastContTool = tool;
                      await this.missionManager["dbCtx"].db
                        .update(tasks)
                        .set({ currentTool: tool })
                        .where(eq(tasks.id, currentTask.id));
                      const stepRes = await this.executionEngine.invokeTool({
                        missionId,
                        taskId: currentTask.id,
                        role: currentTask.agentRole,
                        tool,
                        params: stepParams,
                        workspaceRoot: approvedCanonicalWorkspace,
                        executionScope: mission.executionScope ?? undefined,
                        signal: controller.signal,
                      });
                      if (stepRes.status === "COMPLETED") {
                        this.recordToolArtifactIfApplicable({
                          missionId,
                          task: currentTask,
                          tool,
                          params: stepParams,
                          output: stepRes.output,
                          idempotencyKey: `${missionId}:${currentTask.id}:cont:${++contToolSeq}:${tool}`,
                        });
                      }
                      return stepRes;
                    },
                  });

                  if (contRes.status === "ABORTED" || controller.signal.aborted) {
                    return (await this.missionManager.getMission(missionId))!;
                  }
                  if (contRes.status === "WAITING_APPROVAL") {
                    assertFenced("setting WAITING_APPROVAL status");
                    await this.missionManager["dbCtx"].db
                      .update(tasks)
                      .set({
                        currentApprovalId: contRes.approvalId,
                        currentTool: contRes.tool,
                      })
                      .where(eq(tasks.id, currentTask.id));
                    await this.missionManager.transitionMissionStatus(
                      missionId,
                      "WAITING_APPROVAL"
                    );
                    return (await this.missionManager.getMission(missionId))!;
                  }
                  if (contRes.status === "BLOCKED") {
                    assertFenced("committing blocked task");
                    await this.missionManager.transitionTaskStatus(
                      currentTask.id,
                      "FAILED",
                      undefined,
                      contRes.error
                    );
                    await this.missionManager.transitionMissionStatus(
                      missionId,
                      "FAILED",
                      `Task '${currentTask.id}' blocked: ${contRes.error}`
                    );
                    return (await this.missionManager.getMission(missionId))!;
                  }

                  assertFenced("committing specialist completion");
                  this.recordTaskReportArtifact({
                    missionId,
                    task: currentTask,
                    producingTool: lastContTool,
                    outputSummary: contRes.outputSummary,
                  });
                  await this.missionManager["dbCtx"].db
                    .update(tasks)
                    .set({ currentApprovalId: null, currentTool: null })
                    .where(eq(tasks.id, currentTask.id));
                  await this.missionManager.transitionTaskStatus(currentTask.id, "VERIFYING");
                  await this.missionManager.transitionTaskStatus(
                    currentTask.id,
                    "DONE",
                    contRes.outputSummary
                  );
                } else {
                  this.recordTaskReportArtifact({
                    missionId,
                    task: currentTask,
                    producingTool: toolName,
                    outputSummary: rawApprovedOut,
                  });
                  await this.missionManager.transitionTaskStatus(
                    currentTask.id,
                    "VERIFYING"
                  );
                  await this.missionManager.transitionTaskStatus(
                    currentTask.id,
                    "DONE",
                    rawApprovedOut
                  );
                }
              } else if (res.status === "BLOCKED") {
                await this.missionManager.transitionTaskStatus(
                  currentTask.id,
                  "FAILED",
                  undefined,
                  res.error
                );
                await this.missionManager.transitionMissionStatus(
                  missionId,
                  "FAILED",
                  `Task '${currentTask.id}' blocked: ${res.error}`
                );
                return (await this.missionManager.getMission(missionId))!;
              }
            } catch (err: any) {
              if (controller.signal.aborted) {
                return (await this.missionManager.getMission(missionId))!;
              }
              assertFenced("committing tool failure");

              await this.missionManager.transitionTaskStatus(
                currentTask.id,
                "FAILED",
                undefined,
                err.message
              );
              await this.missionManager.transitionMissionStatus(
                missionId,
                "FAILED",
                `Task '${currentTask.id}' execution error: ${err.message}`
              );
              return (await this.missionManager.getMission(missionId))!;
            }
            continue;
          }
        }

        // Handle PENDING Task Execution
        if (currentTask.status === "PENDING") {
          assertFenced("starting pending task");

          // Transition task to IN_PROGRESS
          await this.missionManager.transitionTaskStatus(
            currentTask.id,
            "IN_PROGRESS"
          );

          if (!options.taskActions?.[currentTask.id] && this.specialistRunner) {
            try {
              let specToolSeq = 0;
              let lastSpecTool: ToolName = "read_file";
              const upstreamArtifacts = this.getUpstreamArtifactRefs(
                currentTask,
                currentMission.tasks
              );
              const specRes = await this.specialistRunner.runTask({
                mission: currentMission,
                task: currentTask,
                upstreamTasks: currentMission.tasks,
                upstreamArtifacts,
                workspaceRoot: approvedCanonicalWorkspace,
                executionScope: mission.executionScope,
                signal: controller.signal,
                assertFenced,
                invokeTool: async ({ tool, params }) => {
                  lastSpecTool = tool;
                  await this.missionManager["dbCtx"].db
                    .update(tasks)
                    .set({ currentTool: tool })
                    .where(eq(tasks.id, currentTask.id));
                  const stepRes = await this.executionEngine.invokeTool({
                    missionId,
                    taskId: currentTask.id,
                    role: currentTask.agentRole,
                    tool,
                    params,
                    workspaceRoot: approvedCanonicalWorkspace,
                    executionScope: mission.executionScope ?? undefined,
                    signal: controller.signal,
                  });
                  if (stepRes.status === "COMPLETED") {
                    this.recordToolArtifactIfApplicable({
                      missionId,
                      task: currentTask,
                      tool,
                      params,
                      output: stepRes.output,
                      idempotencyKey: `${missionId}:${currentTask.id}:step:${++specToolSeq}:${tool}`,
                    });
                  }
                  return stepRes;
                },
              });

              if (specRes.status === "ABORTED" || controller.signal.aborted) {
                return (await this.missionManager.getMission(missionId))!;
              }

              if (specRes.status === "WAITING_APPROVAL") {
                assertFenced("setting WAITING_APPROVAL status");
                await this.missionManager["dbCtx"].db
                  .update(tasks)
                  .set({
                    currentApprovalId: specRes.approvalId,
                    currentTool: specRes.tool,
                  })
                  .where(eq(tasks.id, currentTask.id));
                await this.missionManager.transitionMissionStatus(
                  missionId,
                  "WAITING_APPROVAL"
                );
                return (await this.missionManager.getMission(missionId))!;
              }

              if (specRes.status === "BLOCKED") {
                assertFenced("committing task blocked status");
                await this.missionManager.transitionTaskStatus(
                  currentTask.id,
                  "FAILED",
                  undefined,
                  specRes.error
                );
                await this.missionManager.transitionMissionStatus(
                  missionId,
                  "FAILED",
                  `Task '${currentTask.id}' blocked: ${specRes.error}`
                );
                return (await this.missionManager.getMission(missionId))!;
              }

              assertFenced("committing specialist task completion");
              this.recordTaskReportArtifact({
                missionId,
                task: currentTask,
                producingTool: lastSpecTool,
                outputSummary: specRes.outputSummary,
              });
              await this.missionManager["dbCtx"].db
                .update(tasks)
                .set({ currentApprovalId: null, currentTool: null })
                .where(eq(tasks.id, currentTask.id));
              await this.missionManager.transitionTaskStatus(currentTask.id, "VERIFYING");
              await this.missionManager.transitionTaskStatus(
                currentTask.id,
                "DONE",
                specRes.outputSummary
              );
            } catch (err: any) {
              if (controller.signal.aborted) {
                return (await this.missionManager.getMission(missionId))!;
              }
              assertFenced("committing specialist task error");
              await this.missionManager.transitionTaskStatus(
                currentTask.id,
                "FAILED",
                undefined,
                err.message
              );
              await this.missionManager.transitionMissionStatus(
                missionId,
                "FAILED",
                `Task '${currentTask.id}' execution error: ${err.message}`
              );
              return (await this.missionManager.getMission(missionId))!;
            }
            continue;
          }

          // Deterministic taskActions override or legacy fallback when no LLM provider is configured
          const action =
            options.taskActions?.[currentTask.id] ??
            this.resolveDefaultTaskAction(currentTask);

          // Persist exact tool on task
          await this.missionManager["dbCtx"].db
            .update(tasks)
            .set({ currentTool: action.tool })
            .where(eq(tasks.id, currentTask.id));

          try {
            const res = await this.executionEngine.invokeTool({
              missionId,
              taskId: currentTask.id,
              role: currentTask.agentRole,
              tool: action.tool,
              params: action.params,
              workspaceRoot: approvedCanonicalWorkspace,
              executionScope: mission.executionScope,
              signal: controller.signal,
            });

            if (controller.signal.aborted) {
              return (await this.missionManager.getMission(missionId))!;
            }

            if (res.status === "WAITING_APPROVAL") {
              assertFenced("setting WAITING_APPROVAL status");

              // Persist approval linkage on task
              await this.missionManager["dbCtx"].db
                .update(tasks)
                .set({
                  currentApprovalId: res.approvalId,
                  currentTool: action.tool,
                })
                .where(eq(tasks.id, currentTask.id));

              // Task is transitioned to WAITING_APPROVAL by invokeTool
              await this.missionManager.transitionMissionStatus(
                missionId,
                "WAITING_APPROVAL"
              );
              // Halt execution until approved
              return (await this.missionManager.getMission(missionId))!;
            } else if (res.status === "COMPLETED") {
              assertFenced("committing task completion");
              const actionOut =
                typeof res.output === "string"
                  ? res.output
                  : JSON.stringify(res.output);

              this.recordToolArtifactIfApplicable({
                missionId,
                task: currentTask,
                tool: action.tool,
                params: action.params,
                output: res.output,
                idempotencyKey: `${missionId}:${currentTask.id}:action:${action.tool}`,
              });
              this.recordTaskReportArtifact({
                missionId,
                task: currentTask,
                producingTool: action.tool,
                outputSummary: actionOut,
              });

              await this.missionManager.transitionTaskStatus(
                currentTask.id,
                "VERIFYING"
              );
              await this.missionManager.transitionTaskStatus(
                currentTask.id,
                "DONE",
                actionOut
              );
            } else if (res.status === "BLOCKED") {
              assertFenced("committing task blocked status");

              await this.missionManager.transitionTaskStatus(
                currentTask.id,
                "FAILED",
                undefined,
                res.error
              );
              await this.missionManager.transitionMissionStatus(
                missionId,
                "FAILED",
                `Task '${currentTask.id}' blocked: ${res.error}`
              );
              return (await this.missionManager.getMission(missionId))!;
            }
          } catch (err: any) {
            if (controller.signal.aborted) {
              return (await this.missionManager.getMission(missionId))!;
            }
            assertFenced("committing task execution error");

            await this.missionManager.transitionTaskStatus(
              currentTask.id,
              "FAILED",
              undefined,
              err.message
            );
            await this.missionManager.transitionMissionStatus(
              missionId,
              "FAILED",
              `Task '${currentTask.id}' execution error: ${err.message}`
            );
            return (await this.missionManager.getMission(missionId))!;
          }
        }
      }

      // Check if all tasks are DONE to complete the mission
      if (controller.signal.aborted) {
        return (await this.missionManager.getMission(missionId))!;
      }
      const finalMission = await this.missionManager.getMission(missionId);
      if (finalMission && finalMission.status === "EXECUTING" && !finalMission.cancelledAt) {
        const unfinished = finalMission.tasks.filter((t) => t.status !== "DONE");
        if (unfinished.length === 0) {
          assertFenced("completing mission");

          await this.missionManager.transitionMissionStatus(missionId, "COMPLETED");

          await this.auditLogger.log({
            missionId,
            taskId: "mission_root",
            agentRole: "reviewer",
            toolName: "execute_approved_command",
            operation: "mission_execution_complete",
            workspaceRoot: approvedCanonicalWorkspace,
            targetPathOrCommand: mission.planHash,
            approvalDecision: "HUMAN_APPROVED",
            status: "SUCCESS",
            outputSummary: JSON.stringify({
              taskCount: finalMission.tasks.length,
              completedAt: new Date().toISOString(),
              workerId: lease.workerId,
              fencingToken: lease.fencingToken,
            }),
            startedAt: new Date().toISOString(),
            completedAt: new Date().toISOString(),
            durationMs: 0,
          });
        }
      }

      return (await this.missionManager.getMission(missionId))!;
    } finally {
      if (heartbeatTimer) {
        clearInterval(heartbeatTimer);
      }
      if (lease) {
        this.releaseExecutionLease(missionId, lease.workerId, lease.fencingToken);
      }
      this.activeExecutions.delete(missionId);
      this.abortControllers.delete(missionId);
      this.activeExecutionPromises.delete(missionId);
      resolveExecDone();
    }
  }

  /**
   * Idempotent, bounded graceful shutdown:
   * - Stops accepting new mission executions.
   * - Aborts all active in-process execution controllers (propagating to child process trees).
   * - Waits up to `timeoutMs` for active executions to release leases and settle.
   */
  public async shutdown(
    timeoutMs = 5000
  ): Promise<{ abortedCount: number; timedOut: boolean }> {
    this.shuttingDown = true;

    if (this.inFlightShutdown) {
      return this.inFlightShutdown;
    }

    const controllers = [...this.abortControllers.values()];
    for (const ctrl of controllers) {
      if (!ctrl.signal.aborted) {
        ctrl.abort();
      }
    }

    const pending = [...this.activeExecutionPromises.values()];
    if (pending.length === 0) {
      return { abortedCount: controllers.length, timedOut: false };
    }

    const runShutdown = async (): Promise<{ abortedCount: number; timedOut: boolean }> => {
      let timedOut = false;
      let timer: NodeJS.Timeout | undefined;
      try {
        await Promise.race([
          Promise.allSettled(pending),
          new Promise<void>((resolve) => {
            timer = setTimeout(() => {
              timedOut = true;
              resolve();
            }, timeoutMs);
            if (typeof timer.unref === "function") {
              timer.unref();
            }
          }),
        ]);
      } finally {
        if (timer) {
          clearTimeout(timer);
        }
        this.inFlightShutdown = null;
      }

      return { abortedCount: controllers.length, timedOut };
    };

    this.inFlightShutdown = runShutdown();
    return this.inFlightShutdown;
  }

  /**
   * Resolves once all currently active execution promises have settled.
   */
  public async whenDrained(): Promise<void> {
    const pending = [...this.activeExecutionPromises.values()];
    if (pending.length === 0) return;
    await Promise.allSettled(pending);
  }

  private checkDependencies(
    task: Task,
    allTasks: Task[]
  ): { allDone: boolean; hasFailedDependency: boolean; failedDepId?: string } {
    const deps = task.dependencies ?? [];
    if (deps.length === 0) {
      return { allDone: true, hasFailedDependency: false };
    }

    for (const depId of deps) {
      const depTask = allTasks.find((t) => t.id === depId);
      if (!depTask) {
        return { allDone: false, hasFailedDependency: false };
      }
      if (depTask.status === "FAILED") {
        return { allDone: false, hasFailedDependency: true, failedDepId: depId };
      }
      if (depTask.status !== "DONE") {
        return { allDone: false, hasFailedDependency: false };
      }
    }

    return { allDone: true, hasFailedDependency: false };
  }

  private buildTopologicalOrder(taskList: Task[]): Task[] {
    const taskMap = new Map<string, Task>();
    for (const t of taskList) {
      taskMap.set(t.id, t);
    }

    // Check for dangling dependency references
    for (const t of taskList) {
      for (const d of t.dependencies ?? []) {
        if (!taskMap.has(d)) {
          throw new PlanValidationError(
            `Task '${t.id}' references non-existent dependency '${d}'.`
          );
        }
      }
    }

    // Topological sort using Kahn's algorithm
    const inDegree = new Map<string, number>();
    const adjList = new Map<string, string[]>();

    for (const t of taskList) {
      inDegree.set(t.id, 0);
      adjList.set(t.id, []);
    }

    for (const t of taskList) {
      const deps = t.dependencies ?? [];
      inDegree.set(t.id, deps.length);
      for (const d of deps) {
        adjList.get(d)!.push(t.id);
      }
    }

    // Seed queue with nodes having 0 in-degree, preserving sequenceOrder ASC, id ASC
    const queue: Task[] = taskList
      .filter((t) => inDegree.get(t.id) === 0)
      .sort((a, b) =>
        a.sequenceOrder !== b.sequenceOrder
          ? a.sequenceOrder - b.sequenceOrder
          : a.id.localeCompare(b.id)
      );

    const sorted: Task[] = [];

    while (queue.length > 0) {
      const curr = queue.shift()!;
      sorted.push(curr);

      const nextTaskIds = adjList.get(curr.id) ?? [];
      for (const nextId of nextTaskIds) {
        const newDeg = (inDegree.get(nextId) ?? 1) - 1;
        inDegree.set(nextId, newDeg);
        if (newDeg === 0) {
          queue.push(taskMap.get(nextId)!);
          queue.sort((a, b) =>
            a.sequenceOrder !== b.sequenceOrder
              ? a.sequenceOrder - b.sequenceOrder
              : a.id.localeCompare(b.id)
          );
        }
      }
    }

    if (sorted.length !== taskList.length) {
      throw new PlanValidationError(
        "Dependency cycle detected in mission task DAG."
      );
    }

    return sorted;
  }

  private resolveDefaultTaskAction(task: Task): {
    tool: ToolName;
    params: Record<string, unknown>;
  } {
    const desc = (task.description ?? "").toLowerCase();
    const title = (task.title ?? "").toLowerCase();

    switch (task.agentRole) {
      case "reviewer": {
        if (
          desc.includes("typecheck") ||
          desc.includes("tsc") ||
          title.includes("typecheck")
        ) {
          return {
            tool: "run_approved_verification",
            params: { profileId: "typecheck", executable: "tsc", args: ["--noEmit"] },
          };
        }
        if (desc.includes("test") || title.includes("test")) {
          return {
            tool: "run_approved_verification",
            params: { profileId: "test_suite", executable: "pnpm", args: ["test"] },
          };
        }
        if (
          desc.includes("diff") ||
          title.includes("diff") ||
          desc.includes("clean")
        ) {
          return {
            tool: "run_approved_verification",
            params: { profileId: "git_diff_check", executable: "git", args: ["diff", "--check"] },
          };
        }
        return {
          tool: "execute_approved_command",
          params: { executable: "git", args: ["status"] },
        };
      }

      case "researcher": {
        if (desc.includes("search") || title.includes("search")) {
          return {
            tool: "search_files",
            params: { path: ".", query: "" },
          };
        }
        return {
          tool: "list_directory",
          params: { path: "." },
        };
      }

      case "engineer": {
        if (desc.includes("write") || title.includes("write")) {
          return {
            tool: "write_file",
            params: {
              path: "task_output.txt",
              content: `Output generated by task ${task.id}`,
            },
          };
        }
        return {
          tool: "list_directory",
          params: { path: "." },
        };
      }

      default:
        return {
          tool: "list_directory",
          params: { path: "." },
        };
    }
  }
}
