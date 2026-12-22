import { eq, asc, desc } from "drizzle-orm";
import { EventEmitter } from "node:events";
import { randomUUID, createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type {
  Mission,
  Task,
  MissionStatus,
  TaskStatus,
  AgentRole,
  ChiefServerEvent,
  ApprovalRequest,
  RiskLevel,
  ApprovalStatus,
  MissionPlan,
  ExecutionScope,
  TaskRetryRequest,
  MissionReopenRequest,
} from "@chief/types";
import { MAX_TASK_RETRIES } from "@chief/types";
import { missions, tasks, approvals, artifacts } from "../db/schema.js";
import type { DatabaseContext } from "../db/client.js";
import { validateAndOrderDag } from "../planning/dag.js";
import { computePlanHash } from "../execution/plan-hash.js";
import {
  SecurityBoundaryError,
  type WorkspaceRegistry,
  type VerificationTrustProof,
} from "../security/jail.js";
import { redactSensitiveCredentials } from "../security/audit.js";
import {
  ConflictError,
  LeaseIntegrityError,
  READ_ONLY_TOOLS,
  extractDependencyBlockedInfo,
  hasValidActiveLeaseRow,
  isSafelyRestorableCancelledPayload,
  isUncertainErrorMessage,
  parseLifecycleErrorPayload,
} from "./lifecycle-payloads.js";

export interface ApproveMissionInput {
  missionId: string;
  workspaceRoot: string;
  executionScope: ExecutionScope;
  approvedBy: string;
  credentialSessionRef: string;
  workspaceRegistry: WorkspaceRegistry;
  trustProof?: VerificationTrustProof;
  expectedPlanHash?: string;
}

export class InvalidStateTransitionError extends Error {
  constructor(
    public readonly entity: "mission" | "task",
    public readonly entityId: string,
    public readonly currentStatus: string,
    public readonly targetOrReason: string
  ) {
    super(
      `Invalid ${entity} state transition for [${entityId}]: '${currentStatus}' -> ${targetOrReason}`
    );
    this.name = "InvalidStateTransitionError";
  }
}

export class EntityNotFoundError extends Error {
  constructor(public readonly entity: string, public readonly id: string) {
    super(`${entity} with id '${id}' not found`);
    this.name = "EntityNotFoundError";
  }
}

const VALID_MISSION_TRANSITIONS: Record<MissionStatus, MissionStatus[]> = {
  DRAFT: ["PLANNING", "FAILED"],
  PLANNING: ["EXECUTING", "FAILED"],
  EXECUTING: ["WAITING_APPROVAL", "COMPLETED", "FAILED"],
  WAITING_APPROVAL: ["EXECUTING", "FAILED"],
  COMPLETED: [],
  FAILED: [],
};

const VALID_TASK_TRANSITIONS: Record<TaskStatus, TaskStatus[]> = {
  PENDING: ["IN_PROGRESS", "FAILED"],
  IN_PROGRESS: ["WAITING_APPROVAL", "VERIFYING", "FAILED"],
  WAITING_APPROVAL: ["IN_PROGRESS", "FAILED"],
  VERIFYING: ["DONE", "FAILED", "IN_PROGRESS"],
  DONE: [],
  FAILED: [],
};

export class MissionManager {
  private eventBus = new EventEmitter();

  constructor(private dbCtx: DatabaseContext) {
    this.eventBus.setMaxListeners(100);
  }

  /**
   * Subscribe to real-time mission and task events
   */
  public subscribe(listener: (event: ChiefServerEvent) => void): () => void {
    this.eventBus.on("event", listener);
    return () => {
      this.eventBus.off("event", listener);
    };
  }

  private emitEvent(event: ChiefServerEvent): void {
    this.eventBus.emit("event", event);
  }

  /**
   * Create a new mission in DRAFT state
   */
  public async createMission(input: {
    title: string;
    objective: string;
  }): Promise<Mission> {
    const id = `mission_${randomUUID()}`;
    const now = new Date().toISOString();

    const [created] = await this.dbCtx.db
      .insert(missions)
      .values({
        id,
        title: input.title,
        objective: input.objective,
        status: "DRAFT",
        createdAt: now,
      })
      .returning();

    this.emitEvent({
      type: "mission_status",
      missionId: id,
      status: "DRAFT",
      timestamp: now,
    });

    return {
      id: created.id,
      title: created.title,
      objective: created.objective,
      status: created.status as MissionStatus,
      tasks: [],
      createdAt: created.createdAt,
      completedAt: created.completedAt ?? undefined,
    };
  }

  /**
   * Fetch a single mission by ID with all its tasks ordered by sequence
   */
  public async getMission(id: string): Promise<Mission | null> {
    const [record] = await this.dbCtx.db
      .select()
      .from(missions)
      .where(eq(missions.id, id));

    if (!record) {
      return null;
    }

    const taskRecords = await this.dbCtx.db
      .select()
      .from(tasks)
      .where(eq(tasks.missionId, id))
      .orderBy(asc(tasks.sequenceOrder));

    return {
      id: record.id,
      title: record.title,
      objective: record.objective,
      summary: record.summary ?? undefined,
      status: record.status as MissionStatus,
      tasks: taskRecords.map((t) => {
        let dependencies: string[] = [];
        if (t.dependencies) {
          try {
            dependencies = JSON.parse(t.dependencies);
          } catch {
            dependencies = [];
          }
        }
        return {
          id: t.id,
          missionId: t.missionId,
          title: t.title,
          description: t.description,
          agentRole: t.agentRole as AgentRole,
          status: t.status as TaskStatus,
          sequenceOrder: t.sequenceOrder,
          dependencies,
          expectedOutput: t.expectedOutput ?? undefined,
          outputSummary: t.outputSummary ?? undefined,
          errorMessage: t.errorMessage ?? undefined,
          retryCount: t.retryCount ?? 0,
          currentTool: t.currentTool ?? undefined,
          currentApprovalId: t.currentApprovalId ?? undefined,
          createdAt: t.createdAt,
          startedAt: t.startedAt ?? undefined,
          completedAt: t.completedAt ?? undefined,
        };
      }),
      createdAt: record.createdAt,
      completedAt: record.completedAt ?? undefined,
      failureReason: record.failureReason ?? undefined,
      cancelledAt: record.cancelledAt ?? undefined,
      lastCancelledAt: record.lastCancelledAt ?? undefined,
      cancellationCount: record.cancellationCount ?? 0,
      reopenedAt: record.reopenedAt ?? undefined,
      reopenedBy: record.reopenedBy ?? undefined,
      reopenCount: record.reopenCount ?? 0,
      workspaceRoot: record.workspaceRoot ?? undefined,
      planHash: record.planHash ?? undefined,
      approvedAt: record.approvedAt ?? undefined,
      approvedBy: record.approvedBy ?? undefined,
      executionScope: (record.executionScope as ExecutionScope) ?? undefined,
      approvalAuditId: record.approvalAuditId ?? undefined,
      executionLeaseOwner: record.executionLeaseOwner ?? undefined,
      executionLeaseToken: record.executionLeaseToken ?? 0,
      executionLeaseExpiresAt: record.executionLeaseExpiresAt ?? undefined,
      executionHeartbeatAt: record.executionHeartbeatAt ?? undefined,
    };
  }

  /**
   * List all missions ordered by creation date
   */
  public async listMissions(): Promise<Mission[]> {
    const missionRecords = await this.dbCtx.db
      .select()
      .from(missions)
      .orderBy(desc(missions.createdAt));

    const results: Mission[] = [];
    for (const record of missionRecords) {
      const taskRecords = await this.dbCtx.db
        .select()
        .from(tasks)
        .where(eq(tasks.missionId, record.id))
        .orderBy(asc(tasks.sequenceOrder));

      results.push({
        id: record.id,
        title: record.title,
        objective: record.objective,
        summary: record.summary ?? undefined,
        status: record.status as MissionStatus,
        tasks: taskRecords.map((t) => {
          let dependencies: string[] = [];
          if (t.dependencies) {
            try {
              dependencies = JSON.parse(t.dependencies);
            } catch {
              dependencies = [];
            }
          }
          return {
            id: t.id,
            missionId: t.missionId,
            title: t.title,
            description: t.description,
            agentRole: t.agentRole as AgentRole,
            status: t.status as TaskStatus,
            sequenceOrder: t.sequenceOrder,
            dependencies,
            expectedOutput: t.expectedOutput ?? undefined,
            outputSummary: t.outputSummary ?? undefined,
            errorMessage: t.errorMessage ?? undefined,
            retryCount: t.retryCount ?? 0,
            currentTool: t.currentTool ?? undefined,
            currentApprovalId: t.currentApprovalId ?? undefined,
            createdAt: t.createdAt,
            startedAt: t.startedAt ?? undefined,
            completedAt: t.completedAt ?? undefined,
          };
        }),
        createdAt: record.createdAt,
        completedAt: record.completedAt ?? undefined,
        failureReason: record.failureReason ?? undefined,
        cancelledAt: record.cancelledAt ?? undefined,
        lastCancelledAt: record.lastCancelledAt ?? undefined,
        cancellationCount: record.cancellationCount ?? 0,
        reopenedAt: record.reopenedAt ?? undefined,
        reopenedBy: record.reopenedBy ?? undefined,
        reopenCount: record.reopenCount ?? 0,
        workspaceRoot: record.workspaceRoot ?? undefined,
        planHash: record.planHash ?? undefined,
        approvedAt: record.approvedAt ?? undefined,
        approvedBy: record.approvedBy ?? undefined,
        executionScope: (record.executionScope as ExecutionScope) ?? undefined,
        approvalAuditId: record.approvalAuditId ?? undefined,
        executionLeaseOwner: record.executionLeaseOwner ?? undefined,
        executionLeaseToken: record.executionLeaseToken ?? 0,
        executionLeaseExpiresAt: record.executionLeaseExpiresAt ?? undefined,
        executionHeartbeatAt: record.executionHeartbeatAt ?? undefined,
      });
    }

    return results;
  }

  /**
   * Append tasks to an existing mission within an atomic SQLite transaction
   */
  public async addTasks(
    missionId: string,
    tasksInput: Array<{
      title: string;
      description: string;
      agentRole: AgentRole;
      dependencies?: string[];
      expectedOutput?: string;
    }>
  ): Promise<Task[]> {
    const mission = await this.getMission(missionId);
    if (!mission) {
      throw new EntityNotFoundError("Mission", missionId);
    }

    // Guard: Prevent task creation on completed or failed missions
    if (mission.status === "COMPLETED" || mission.status === "FAILED") {
      throw new InvalidStateTransitionError(
        "mission",
        missionId,
        mission.status,
        `Cannot add tasks to a finished mission (${mission.status}).`
      );
    }

    const existingCount = mission.tasks.length;
    const now = new Date().toISOString();
    const createdTasks: Task[] = [];

    // Atomic SQLite Transaction
    this.dbCtx.sqlite.exec("BEGIN IMMEDIATE TRANSACTION;");
    try {
      for (let i = 0; i < tasksInput.length; i++) {
        const input = tasksInput[i];

        if (!input.title || typeof input.title !== "string" || !input.title.trim()) {
          throw new Error(`Task #${i + 1} has an empty or invalid 'title'.`);
        }
        if (!input.description || typeof input.description !== "string" || !input.description.trim()) {
          throw new Error(`Task #${i + 1} has an empty or invalid 'description'.`);
        }
        if (!["researcher", "engineer", "reviewer"].includes(input.agentRole)) {
          throw new Error(`Task #${i + 1} has an invalid agentRole '${input.agentRole}'.`);
        }

        const id = `task_${randomUUID()}`;
        const sequenceOrder = existingCount + i;

        const [created] = await this.dbCtx.db
          .insert(tasks)
          .values({
            id,
            missionId,
            title: input.title.trim(),
            description: input.description.trim(),
            agentRole: input.agentRole,
            status: "PENDING",
            sequenceOrder,
            dependencies: JSON.stringify(input.dependencies ?? []),
            expectedOutput: input.expectedOutput?.trim() ?? null,
            createdAt: now,
          })
          .returning();

        const task: Task = {
          id: created.id,
          missionId: created.missionId,
          title: created.title,
          description: created.description,
          agentRole: created.agentRole as AgentRole,
          status: created.status as TaskStatus,
          sequenceOrder: created.sequenceOrder,
          dependencies: input.dependencies ?? [],
          expectedOutput: input.expectedOutput?.trim() ?? undefined,
          errorMessage: undefined,
          retryCount: 0,
          currentTool: undefined,
          currentApprovalId: undefined,
          createdAt: created.createdAt,
        };

        createdTasks.push(task);
      }

      this.dbCtx.sqlite.exec("COMMIT;");
    } catch (err) {
      this.dbCtx.sqlite.exec("ROLLBACK;");
      throw err;
    }

    // Emit events after successful transaction commit
    for (const task of createdTasks) {
      this.emitEvent({
        type: "task_status",
        taskId: task.id,
        status: "PENDING",
        timestamp: now,
      });
    }

    return createdTasks;
  }

  /**
   * Atomically persist a mission and its planned tasks in PLANNING state.
   */
  public async createMissionWithPlan(plan: MissionPlan): Promise<Mission> {
    if (!plan.title || typeof plan.title !== "string" || !plan.title.trim()) {
      throw new Error("Plan has an empty or invalid 'title'.");
    }
    if (!plan.objective || typeof plan.objective !== "string" || !plan.objective.trim()) {
      throw new Error("Plan has an empty or invalid 'objective'.");
    }

    // Validate DAG and obtain topological order
    const { orderedTasks } = validateAndOrderDag(plan.tasks);

    const missionId = `mission_${randomUUID()}`;
    const now = new Date().toISOString();

    // Check for task ID collision with existing tasks in DB
    const collisionCheck = this.dbCtx.sqlite.prepare(
      "SELECT id FROM tasks WHERE id = ? LIMIT 1"
    );
    let hasCollision = false;
    for (const t of orderedTasks) {
      if (collisionCheck.get(t.id)) {
        hasCollision = true;
        break;
      }
    }

    const idMap = new Map<string, string>();
    if (hasCollision) {
      for (const t of orderedTasks) {
        idMap.set(t.id, `${missionId}_${t.id}`);
      }
    } else {
      for (const t of orderedTasks) {
        idMap.set(t.id, t.id);
      }
    }

    const createdTasks: Task[] = [];

    // Atomic SQLite Transaction
    this.dbCtx.sqlite.exec("BEGIN IMMEDIATE TRANSACTION;");
    try {
      await this.dbCtx.db.insert(missions).values({
        id: missionId,
        title: plan.title.trim(),
        objective: plan.objective.trim(),
        summary: plan.summary?.trim() || null,
        status: "PLANNING",
        createdAt: now,
      });

      for (let i = 0; i < orderedTasks.length; i++) {
        const pt = orderedTasks[i];
        const finalId = idMap.get(pt.id)!;
        const remappedDeps = pt.dependencies.map((d) => idMap.get(d) ?? d);

        await this.dbCtx.db.insert(tasks).values({
          id: finalId,
          missionId,
          title: pt.title.trim(),
          description: pt.description.trim(),
          agentRole: pt.agentRole,
          status: "PENDING",
          sequenceOrder: i,
          dependencies: JSON.stringify(remappedDeps),
          expectedOutput: pt.expectedOutput?.trim() || null,
          createdAt: now,
        });

        createdTasks.push({
          id: finalId,
          missionId,
          title: pt.title.trim(),
          description: pt.description.trim(),
          agentRole: pt.agentRole,
          status: "PENDING",
          sequenceOrder: i,
          dependencies: remappedDeps,
          expectedOutput: pt.expectedOutput?.trim() || undefined,
          errorMessage: undefined,
          retryCount: 0,
          currentTool: undefined,
          currentApprovalId: undefined,
          createdAt: now,
        });
      }

      this.dbCtx.sqlite.exec("COMMIT;");
    } catch (err) {
      this.dbCtx.sqlite.exec("ROLLBACK;");
      throw err;
    }

    // Emit events after successful commit
    this.emitEvent({
      type: "mission_status",
      missionId,
      status: "PLANNING",
      timestamp: now,
    });
    for (const task of createdTasks) {
      this.emitEvent({
        type: "task_status",
        taskId: task.id,
        status: "PENDING",
        timestamp: now,
      });
    }

    return {
      id: missionId,
      title: plan.title.trim(),
      objective: plan.objective.trim(),
      summary: plan.summary?.trim() || undefined,
      status: "PLANNING",
      tasks: createdTasks,
      createdAt: now,
    };
  }

  /**
   * Deterministic transition for Mission state with cross-entity verification
   */
  public async transitionMissionStatus(
    missionId: string,
    targetStatus: MissionStatus,
    failureReason?: string
  ): Promise<Mission> {
    const mission = await this.getMission(missionId);
    if (!mission) {
      throw new EntityNotFoundError("Mission", missionId);
    }

    const allowed = VALID_MISSION_TRANSITIONS[mission.status];
    if (!allowed.includes(targetStatus)) {
      throw new InvalidStateTransitionError(
        "mission",
        missionId,
        mission.status,
        `'${targetStatus}'`
      );
    }

    // Cross-Entity Rule 1: Mission Completion Verification
    if (targetStatus === "COMPLETED") {
      // Behavior for 0 tasks: Cannot complete without at least one verified task
      if (mission.tasks.length === 0) {
        throw new InvalidStateTransitionError(
          "mission",
          missionId,
          mission.status,
          "Cannot complete mission with 0 tasks; at least one verified task is required."
        );
      }

      // Behavior for unfinished tasks: All tasks must be in DONE state
      const unfinishedTasks = mission.tasks.filter((t) => t.status !== "DONE");
      if (unfinishedTasks.length > 0) {
        const details = unfinishedTasks
          .map((t) => `'${t.title}' [${t.status}]`)
          .join(", ");
        throw new InvalidStateTransitionError(
          "mission",
          missionId,
          mission.status,
          `Cannot complete mission while ${unfinishedTasks.length} task(s) are not DONE: ${details}`
        );
      }
    }

    const now = new Date().toISOString();
    const isTerminal = targetStatus === "COMPLETED" || targetStatus === "FAILED";

    // Atomic update
    await this.dbCtx.db
      .update(missions)
      .set({
        status: targetStatus,
        completedAt: isTerminal ? now : null,
        failureReason: targetStatus === "FAILED" ? (failureReason ?? null) : null,
      })
      .where(eq(missions.id, missionId));

    this.emitEvent({
      type: "mission_status",
      missionId,
      status: targetStatus,
      timestamp: now,
    });

    const updated = await this.getMission(missionId);
    return updated!;
  }

  /**
   * Section 4: Explicit, authenticated mission approval with atomic plan hash and audit persistence.
   */
  public async approveMissionPlan(input: ApproveMissionInput): Promise<Mission> {
    const VALID_EXECUTION_SCOPES: ExecutionScope[] = [
      "read_only",
      "workspace_write",
      "verification_only",
      "full_execution",
    ];
    if (!input.executionScope || !VALID_EXECUTION_SCOPES.includes(input.executionScope)) {
      throw new SecurityBoundaryError(
        `Invalid executionScope '${input.executionScope}'. Must be one of: ${VALID_EXECUTION_SCOPES.join(", ")}`
      );
    }

    if (!input.workspaceRoot || typeof input.workspaceRoot !== "string" || !input.workspaceRoot.trim()) {
      throw new SecurityBoundaryError("Workspace path cannot be empty.");
    }
    const resolved = path.resolve(input.workspaceRoot.trim());
    if (!fs.existsSync(resolved)) {
      throw new SecurityBoundaryError(`Cannot approve non-existent workspace root: '${input.workspaceRoot}'`);
    }
    const canonicalWorkspace = fs.realpathSync(resolved);
    const stat = fs.statSync(canonicalWorkspace);
    if (!stat.isDirectory()) {
      throw new SecurityBoundaryError(`Workspace root must be a directory: '${input.workspaceRoot}'`);
    }

    if (!input.workspaceRegistry.isApproved(canonicalWorkspace)) {
      throw new SecurityBoundaryError(
        `Security violation: Workspace '${canonicalWorkspace}' is not an approved workspace root.`
      );
    }
    if (!input.workspaceRegistry.isVerificationTrusted(canonicalWorkspace)) {
      throw new SecurityBoundaryError(
        `Security violation: Workspace '${canonicalWorkspace}' is not trusted for verification execution. Explicit trust must be granted.`
      );
    }
    if (input.trustProof) {
      const isProofValid = input.workspaceRegistry.verifyTrustProof(input.trustProof, canonicalWorkspace);
      if (!isProofValid) {
        throw new SecurityBoundaryError(
          "Security violation: Invalid, expired, or mismatched workspace trust proof."
        );
      }
    }

    const mission = await this.getMission(input.missionId);
    if (!mission) {
      throw new EntityNotFoundError("Mission", input.missionId);
    }

    if (mission.status !== "PLANNING") {
      throw new InvalidStateTransitionError(
        "mission",
        input.missionId,
        mission.status,
        "Only missions in 'PLANNING' status can be approved."
      );
    }

    if (mission.approvedAt || mission.planHash) {
      throw new SecurityBoundaryError(
        `Mission '${input.missionId}' has already been approved (approved at: ${mission.approvedAt}). Repeated approval is prohibited.`
      );
    }

    if (!mission.tasks || mission.tasks.length === 0) {
      throw new SecurityBoundaryError(
        `Mission '${input.missionId}' plan has 0 tasks. Cannot approve an empty plan.`
      );
    }

    const planHash = computePlanHash(mission);
    if (input.expectedPlanHash && input.expectedPlanHash !== planHash) {
      throw new SecurityBoundaryError(
        `Plan hash mismatch: Expected '${input.expectedPlanHash}' but persisted plan hash is '${planHash}'. Plan has changed since review.`
      );
    }

    const approvedAt = new Date().toISOString();
    const approvalAuditId = `audit_appr_${randomUUID()}`;

    this.dbCtx.sqlite.exec("BEGIN IMMEDIATE TRANSACTION;");
    try {
      const updateStmt = this.dbCtx.sqlite.prepare(`
        UPDATE missions 
        SET plan_hash = ?, workspace_root = ?, approved_at = ?, approved_by = ?, execution_scope = ?, approval_audit_id = ?
        WHERE id = ? AND status = 'PLANNING' AND approved_at IS NULL;
      `);
      const result = updateStmt.run(
        planHash,
        canonicalWorkspace,
        approvedAt,
        input.approvedBy,
        input.executionScope,
        approvalAuditId,
        input.missionId
      );

      if (result.changes !== 1) {
        throw new SecurityBoundaryError(
          `Mission approval failed: expected exactly 1 mission updated in PLANNING status, but affected ${result.changes} rows.`
        );
      }

      this.dbCtx.sqlite.prepare(`
        INSERT INTO audit_logs (
          id, mission_id, task_id, agent_role, tool_name, operation,
          workspace_root, target_path_or_command, approval_decision,
          status, output_summary, started_at, completed_at, duration_ms
        ) VALUES (?, ?, 'system', 'reviewer', 'approve_mission_plan', 'mission_plan_approval', ?, ?, 'HUMAN_APPROVED', 'SUCCESS', ?, ?, ?, 0);
      `).run(
        approvalAuditId,
        input.missionId,
        canonicalWorkspace,
        planHash,
        JSON.stringify({
          planHash,
          executionScope: input.executionScope,
          approvedBy: input.approvedBy,
          approvedAt,
          credentialSessionRef: input.credentialSessionRef,
        }),
        approvedAt,
        approvedAt
      );

      this.dbCtx.sqlite.exec("COMMIT;");
    } catch (err) {
      this.dbCtx.sqlite.exec("ROLLBACK;");
      throw err;
    }

    this.emitEvent({
      type: "mission_status",
      missionId: input.missionId,
      status: "PLANNING",
      timestamp: approvedAt,
    });

    const updated = await this.getMission(input.missionId);
    return updated!;
  }

  /**
   * Deterministic transition for Task state with parent mission checks
   */
  public async transitionTaskStatus(
    taskId: string,
    targetStatus: TaskStatus,
    outputSummary?: string,
    errorMessage?: string
  ): Promise<Task> {
    const [current] = await this.dbCtx.db
      .select()
      .from(tasks)
      .where(eq(tasks.id, taskId));

    if (!current) {
      throw new EntityNotFoundError("Task", taskId);
    }

    const currentStatus = current.status as TaskStatus;
    const allowed = VALID_TASK_TRANSITIONS[currentStatus];
    if (!allowed.includes(targetStatus)) {
      throw new InvalidStateTransitionError(
        "task",
        taskId,
        currentStatus,
        `'${targetStatus}'`
      );
    }

    // Cross-Entity Rule 2: Parent mission must be in EXECUTING state
    const [parentMission] = await this.dbCtx.db
      .select()
      .from(missions)
      .where(eq(missions.id, current.missionId));

    if (!parentMission) {
      throw new EntityNotFoundError("Mission", current.missionId);
    }

    if (parentMission.status !== "EXECUTING") {
      throw new InvalidStateTransitionError(
        "task",
        taskId,
        currentStatus,
        `Cannot transition task when parent mission is not in EXECUTING state (current parent status: '${parentMission.status}').`
      );
    }

    const now = new Date().toISOString();
    const isTerminal = targetStatus === "DONE" || targetStatus === "FAILED";

    const [updated] = await this.dbCtx.db
      .update(tasks)
      .set({
        status: targetStatus,
        outputSummary: outputSummary ?? current.outputSummary,
        errorMessage: targetStatus === "FAILED" ? (errorMessage ?? current.errorMessage) : (targetStatus === "DONE" ? null : current.errorMessage),
        startedAt: current.startedAt ?? (targetStatus === "IN_PROGRESS" ? now : null),
        completedAt: isTerminal ? now : null,
      })
      .where(eq(tasks.id, taskId))
      .returning();

    this.emitEvent({
      type: "task_status",
      taskId,
      status: targetStatus,
      timestamp: now,
    });

    let dependencies: string[] = [];
    if (updated.dependencies) {
      try {
        dependencies = JSON.parse(updated.dependencies);
      } catch {
        dependencies = [];
      }
    }

    return {
      id: updated.id,
      missionId: updated.missionId,
      title: updated.title,
      description: updated.description,
      agentRole: updated.agentRole as AgentRole,
      status: updated.status as TaskStatus,
      sequenceOrder: updated.sequenceOrder,
      dependencies,
      expectedOutput: updated.expectedOutput ?? undefined,
      outputSummary: updated.outputSummary ?? undefined,
      errorMessage: updated.errorMessage ?? undefined,
      retryCount: updated.retryCount ?? 0,
      currentTool: updated.currentTool ?? undefined,
      currentApprovalId: updated.currentApprovalId ?? undefined,
      createdAt: updated.createdAt,
      startedAt: updated.startedAt ?? undefined,
      completedAt: updated.completedAt ?? undefined,
    };
  }

  /**
   * Retries a failed task transactionally:
   * - Rejects retry when parent mission is cancelled (`cancelled_at IS NOT NULL`) or actively executing/waiting.
   * - Enforces `MAX_TASK_RETRIES` (5 retries per task).
   * - Enforces explicit manual reconciliation acknowledgment for `UNCERTAIN_OUTCOME`.
   * - Expires unconsumed approvals for the retried task.
   * - Safely unblocks downstream `DEPENDENCY_BLOCKED` tasks proven never started, zero side effects, and non-failed prerequisites.
   * - Records honest `OPERATOR_ACTION` audit logs without misrepresenting retries as human approvals.
   */
  public async retryTask(
    taskId: string,
    request: TaskRetryRequest,
    operatorSubject?: string
  ): Promise<Task> {
    const nowMs = Date.now();
    const now = new Date(nowMs).toISOString();
    const actor =
      typeof operatorSubject === "string" && operatorSubject.trim().length > 0
        ? operatorSubject.trim()
        : "operator";

    const pendingEvents: ChiefServerEvent[] = [];
    let updatedRow: any;

    this.dbCtx.sqlite.exec("BEGIN IMMEDIATE TRANSACTION;");
    try {
      const current = this.dbCtx.sqlite
        .prepare("SELECT * FROM tasks WHERE id = ?")
        .get(taskId) as any;

      if (!current) {
        throw new EntityNotFoundError("Task", taskId);
      }

      const parent = this.dbCtx.sqlite
        .prepare("SELECT * FROM missions WHERE id = ?")
        .get(current.mission_id) as any;

      if (!parent) {
        throw new EntityNotFoundError("Mission", current.mission_id);
      }

      if (hasValidActiveLeaseRow(parent, nowMs)) {
        throw new ConflictError(
          `Cannot retry task '${taskId}': mission '${parent.id}' holds an active execution lease by '${parent.execution_lease_owner}'.`
        );
      }

      if (parent.cancelled_at) {
        throw new InvalidStateTransitionError(
          "mission",
          parent.id,
          parent.status,
          "Cannot retry tasks on a cancelled mission. Explicitly reopen the mission first."
        );
      }

      if (parent.status === "EXECUTING" || parent.status === "WAITING_APPROVAL") {
        throw new ConflictError(
          `Cannot retry task '${taskId}' while parent mission '${parent.id}' is in '${parent.status}' status.`
        );
      }

      if (current.status !== "FAILED") {
        throw new InvalidStateTransitionError(
          "task",
          taskId,
          current.status,
          "Only tasks in 'FAILED' status can be retried."
        );
      }

      const currentRetryCount = Number(current.retry_count ?? 0);
      if (currentRetryCount >= MAX_TASK_RETRIES) {
        throw new InvalidStateTransitionError(
          "task",
          taskId,
          current.status,
          `Task '${taskId}' has reached the maximum retry limit (${MAX_TASK_RETRIES}).`
        );
      }

      // If target task is purely DEPENDENCY_BLOCKED while a prerequisite is still FAILED, instruct caller to retry the prerequisite first
      const selfDepBlocked = extractDependencyBlockedInfo(current.error_message);
      if (selfDepBlocked.isDependencyBlocked) {
        let deps: string[] = [];
        try {
          deps = current.dependencies ? JSON.parse(current.dependencies) : [];
        } catch {
          deps = [];
        }
        if (deps.length > 0) {
          const allSiblings = this.dbCtx.sqlite
            .prepare("SELECT id, status FROM tasks WHERE mission_id = ?")
            .all(parent.id) as Array<{ id: string; status: string }>;
          const statusById = new Map(allSiblings.map((s) => [s.id, s.status]));
          const failedPrereqs = deps.filter((d) => statusById.get(d) === "FAILED");
          if (failedPrereqs.length > 0) {
            throw new InvalidStateTransitionError(
              "task",
              taskId,
              current.status,
              `Task '${taskId}' is blocked by failed prerequisite(s) [${failedPrereqs.join(", ")}]. Retry the failed prerequisite task first.`
            );
          }
        }
      }

      const isUncertain = isUncertainErrorMessage(current.error_message);
      if (isUncertain) {
        if (
          !request.confirmed ||
          !request.acknowledgedUncertainSideEffects ||
          request.acknowledgedTaskId !== taskId
        ) {
          throw new SecurityBoundaryError(
            `Task '${taskId}' failed with UNCERTAIN_OUTCOME. Retrying requires manual workspace inspection and explicit acknowledgment: { confirmed: true, acknowledgedTaskId: '${taskId}', acknowledgedUncertainSideEffects: true }.`
          );
        }
      } else {
        if (!request.confirmed) {
          throw new SecurityBoundaryError(
            `Task retry requires explicit confirmation: { confirmed: true }.`
          );
        }
      }

      // Reset target task atomically
      const taskReset = this.dbCtx.sqlite
        .prepare(`
          UPDATE tasks
          SET
            status = 'PENDING',
            error_message = NULL,
            retry_count = COALESCE(retry_count, 0) + 1,
            started_at = NULL,
            completed_at = NULL,
            current_tool = NULL,
            current_approval_id = NULL
          WHERE id = ?
            AND status = 'FAILED'
            AND COALESCE(retry_count, 0) < ?;
        `)
        .run(taskId, MAX_TASK_RETRIES);

      if (taskReset.changes !== 1) {
        throw new InvalidStateTransitionError(
          "task",
          taskId,
          current.status,
          `Failed to reset task '${taskId}' for retry.`
        );
      }

      pendingEvents.push({
        type: "task_status",
        taskId,
        status: "PENDING",
        timestamp: now,
      });

      // Expire any stale pending or unconsumed approvals linked to the retried task
      this.dbCtx.sqlite
        .prepare(
          `UPDATE approvals
           SET status = 'EXPIRED', responded_at = COALESCE(responded_at, ?)
           WHERE task_id = ? AND status IN ('PENDING', 'APPROVED')`
        )
        .run(now, taskId);

      // Mark prior non-superseded artifacts from this task as superseded inside the retry transaction
      this.dbCtx.sqlite
        .prepare(
          `UPDATE artifacts
           SET superseded = 1
           WHERE task_id = ? AND COALESCE(superseded, 0) = 0`
        )
        .run(taskId);

      // Safe downstream dependency recovery in topological order
      const allTaskRows = this.dbCtx.sqlite
        .prepare("SELECT * FROM tasks WHERE mission_id = ? ORDER BY sequence_order ASC, id ASC")
        .all(parent.id) as any[];

      const taskRowMap = new Map<string, any>();
      const depsMap = new Map<string, string[]>();
      const inDegree = new Map<string, number>();
      const adjList = new Map<string, string[]>();

      for (const r of allTaskRows) {
        taskRowMap.set(r.id, r);
        let deps: string[] = [];
        try {
          deps = r.dependencies ? JSON.parse(r.dependencies) : [];
        } catch {
          deps = [];
        }
        depsMap.set(r.id, deps);
        inDegree.set(r.id, 0);
        adjList.set(r.id, []);
      }

      for (const r of allTaskRows) {
        const deps = depsMap.get(r.id) ?? [];
        let validDepCount = 0;
        for (const d of deps) {
          if (taskRowMap.has(d)) {
            validDepCount++;
            adjList.get(d)!.push(r.id);
          }
        }
        inDegree.set(r.id, validDepCount);
      }

      const topoQueue = allTaskRows
        .filter((r) => (inDegree.get(r.id) ?? 0) === 0)
        .sort((a, b) =>
          a.sequence_order !== b.sequence_order
            ? a.sequence_order - b.sequence_order
            : String(a.id).localeCompare(String(b.id))
        );
      const topoOrder: any[] = [];
      while (topoQueue.length > 0) {
        const node = topoQueue.shift()!;
        topoOrder.push(node);
        for (const childId of adjList.get(node.id) ?? []) {
          const deg = (inDegree.get(childId) ?? 1) - 1;
          inDegree.set(childId, deg);
          if (deg === 0) {
            topoQueue.push(taskRowMap.get(childId)!);
            topoQueue.sort((a, b) =>
              a.sequence_order !== b.sequence_order
                ? a.sequence_order - b.sequence_order
                : String(a.id).localeCompare(String(b.id))
            );
          }
        }
      }
      if (topoOrder.length !== allTaskRows.length) {
        topoOrder.splice(0, topoOrder.length, ...allTaskRows);
      }

      const canonicalWorkspace = (() => {
        if (!parent.workspace_root || typeof parent.workspace_root !== "string") {
          return process.cwd();
        }
        try {
          return fs.realpathSync(parent.workspace_root);
        } catch {
          return parent.workspace_root;
        }
      })();

      const insertAuditSync = (entry: {
        auditId?: string;
        taskId: string;
        agentRole: string;
        toolName: string;
        operation: string;
        targetPathOrCommand: string;
        approvalId?: string | null;
        approvalDecision: "AUTO_APPROVED" | "HUMAN_APPROVED" | "REJECTED" | "BLOCKED_POLICY" | "OPERATOR_ACTION";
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

        this.dbCtx.sqlite
          .prepare(`
            INSERT INTO audit_logs (
              id, mission_id, task_id, agent_role, tool_name, operation,
              workspace_root, target_path_or_command, approval_id, approval_decision,
              status, block_reason, exit_code, output_summary, started_at, completed_at, duration_ms
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, 0);
          `)
          .run(
            entry.auditId ?? `audit_${randomUUID()}`,
            parent.id,
            entry.taskId,
            entry.agentRole,
            entry.toolName,
            entry.operation,
            canonicalWorkspace,
            bound(entry.targetPathOrCommand) ?? entry.taskId,
            entry.approvalId ?? null,
            entry.approvalDecision,
            entry.status,
            bound(entry.blockReason),
            bound(entry.outputSummary),
            now,
            now
          );
      };

      const reachableFromRetried = new Set<string>([taskId]);
      const unblockedDependentIds: string[] = [];

      for (const cand of topoOrder) {
        if (cand.id === taskId) continue;
        const candDeps = depsMap.get(cand.id) ?? [];
        if (!candDeps.some((d) => reachableFromRetried.has(d))) {
          continue;
        }

        // Proof 1 & 2: must be FAILED, dependency-blocked, and never UNCERTAIN_OUTCOME
        if (cand.status !== "FAILED" || isUncertainErrorMessage(cand.error_message)) {
          continue;
        }
        const depBlocked = extractDependencyBlockedInfo(cand.error_message);
        if (!depBlocked.isDependencyBlocked) {
          continue;
        }

        // Proof 3: never started in current attempt and zero runtime tool/approval/output fields
        if (
          cand.started_at ||
          cand.current_tool ||
          cand.current_approval_id ||
          cand.output_summary
        ) {
          continue;
        }

        // Proof 4: zero approval or tool-execution evidence in SQLite since last explicit reset (or all time if never retried)
        const candRetries = Number(cand.retry_count ?? 0);
        let checkSince = "";
        let lastResetAuditId = "";
        if (candRetries > 0) {
          const lastResetRow = this.dbCtx.sqlite
            .prepare(
              `SELECT id, completed_at FROM audit_logs
               WHERE task_id = ? AND operation IN ('task_retry', 'task_dependency_unblocked')
               ORDER BY completed_at DESC LIMIT 1`
            )
            .get(cand.id) as { id: string; completed_at: string } | undefined;
          if (!lastResetRow) {
            // Previously retried without audit baseline -> fail closed
            continue;
          }
          checkSince = lastResetRow.completed_at;
          lastResetAuditId = lastResetRow.id;
        }

        const apprEvidence = this.dbCtx.sqlite
          .prepare(
            "SELECT COUNT(*) AS cnt FROM approvals WHERE task_id = ? AND created_at >= ?"
          )
          .get(cand.id, checkSince) as { cnt: number };
        if (Number(apprEvidence?.cnt ?? 0) > 0) {
          continue;
        }

        const execAuditEvidence = this.dbCtx.sqlite
          .prepare(
            `SELECT COUNT(*) AS cnt FROM audit_logs
             WHERE task_id = ?
               AND completed_at >= ?
               AND id != ?
               AND operation NOT IN ('task_dependency_blocked', 'task_dependency_unblocked', 'task_cancellation', 'task_retry')`
          )
          .get(cand.id, checkSince, lastResetAuditId) as { cnt: number };
        if (Number(execAuditEvidence?.cnt ?? 0) > 0) {
          continue;
        }

        // Proof 5: all prerequisites exist and are non-failed (DONE or PENDING only)
        const allPrereqsSafe = candDeps.every((d) => {
          const depRow = taskRowMap.get(d);
          return depRow && (depRow.status === "DONE" || depRow.status === "PENDING");
        });
        if (!allPrereqsSafe) {
          continue;
        }

        const unblockRes = this.dbCtx.sqlite
          .prepare(
            `UPDATE tasks
             SET
               status = 'PENDING',
               error_message = NULL,
               started_at = NULL,
               completed_at = NULL,
               current_tool = NULL,
               current_approval_id = NULL
             WHERE id = ? AND status = 'FAILED';`
          )
          .run(cand.id);

        if (unblockRes.changes === 1) {
          cand.status = "PENDING";
          cand.error_message = null;
          reachableFromRetried.add(cand.id);
          unblockedDependentIds.push(cand.id);
          pendingEvents.push({
            type: "task_status",
            taskId: cand.id,
            status: "PENDING",
            timestamp: now,
          });
          insertAuditSync({
            taskId: cand.id,
            agentRole: cand.agent_role ?? "engineer",
            toolName: "execute_approved_command",
            operation: "task_dependency_unblocked",
            targetPathOrCommand: cand.id,
            approvalDecision: "OPERATOR_ACTION",
            status: "SUCCESS",
            outputSummary: JSON.stringify({
              operatorSubject: actor,
              unblockedByRetriedTaskId: taskId,
              previousFailedDepId: depBlocked.failedDepId ?? null,
              preservedRetryCount: candRetries,
              unblockedAt: now,
            }),
          });
        }
      }

      // Reset FAILED mission back to PLANNING cleanly (preserving cancelled_at IS NULL and bumping fencing token)
      const missionReset = parent.status === "FAILED";
      if (missionReset) {
        const mRes = this.dbCtx.sqlite
          .prepare(`
            UPDATE missions
            SET
              status = 'PLANNING',
              failure_reason = NULL,
              completed_at = NULL,
              execution_lease_owner = NULL,
              execution_lease_expires_at = NULL,
              execution_lease_token = CASE
                WHEN execution_lease_owner IS NOT NULL THEN COALESCE(execution_lease_token, 0) + 1
                ELSE COALESCE(execution_lease_token, 0)
              END,
              execution_heartbeat_at = ?
            WHERE id = ? AND status = 'FAILED' AND cancelled_at IS NULL;
          `)
          .run(now, parent.id);

        if (mRes.changes !== 1) {
          throw new InvalidStateTransitionError(
            "mission",
            parent.id,
            parent.status,
            "Failed to transition parent mission back to PLANNING during task retry."
          );
        }

        pendingEvents.push({
          type: "mission_status",
          missionId: parent.id,
          status: "PLANNING",
          timestamp: now,
        });
      }

      // Record honest retry audit log (never HUMAN_APPROVED)
      insertAuditSync({
        taskId,
        agentRole: current.agent_role ?? "engineer",
        toolName: current.current_tool ?? "execute_approved_command",
        operation: "task_retry",
        targetPathOrCommand: taskId,
        approvalId: current.current_approval_id ?? null,
        approvalDecision: "OPERATOR_ACTION",
        status: "SUCCESS",
        outputSummary: JSON.stringify({
          operatorSubject: actor,
          previousStatus: "FAILED",
          previousRetryCount: currentRetryCount,
          newRetryCount: currentRetryCount + 1,
          maxRetries: MAX_TASK_RETRIES,
          wasUncertainOutcome: isUncertain,
          acknowledgedUncertainSideEffects: Boolean(request.acknowledgedUncertainSideEffects),
          acknowledgedTaskId: request.acknowledgedTaskId ?? null,
          missionResetToPlanning: missionReset,
          unblockedDependentTaskIds: unblockedDependentIds,
          retriedAt: now,
        }),
      });

      updatedRow = this.dbCtx.sqlite
        .prepare("SELECT * FROM tasks WHERE id = ?")
        .get(taskId);

      this.dbCtx.sqlite.exec("COMMIT;");
    } catch (err) {
      try {
        this.dbCtx.sqlite.exec("ROLLBACK;");
      } catch {
        // Ignore rollback failure
      }
      throw err;
    }

    for (const evt of pendingEvents) {
      this.emitEvent(evt);
    }

    let dependencies: string[] = [];
    if (updatedRow.dependencies) {
      try {
        dependencies = JSON.parse(updatedRow.dependencies);
      } catch {
        dependencies = [];
      }
    }

    return {
      id: updatedRow.id,
      missionId: updatedRow.mission_id,
      title: updatedRow.title,
      description: updatedRow.description,
      agentRole: updatedRow.agent_role as AgentRole,
      status: updatedRow.status as TaskStatus,
      sequenceOrder: Number(updatedRow.sequence_order),
      dependencies,
      expectedOutput: updatedRow.expected_output ?? undefined,
      outputSummary: updatedRow.output_summary ?? undefined,
      errorMessage: updatedRow.error_message ?? undefined,
      retryCount: Number(updatedRow.retry_count ?? 0),
      currentTool: updatedRow.current_tool ?? undefined,
      currentApprovalId: updatedRow.current_approval_id ?? undefined,
      createdAt: updatedRow.created_at,
      startedAt: updatedRow.started_at ?? undefined,
      completedAt: updatedRow.completed_at ?? undefined,
    };
  }

  /**
   * Explicitly reopens a cancelled mission back into PLANNING state:
   * - Preserves cancellation history (`lastCancelledAt`, `cancellationCount`, immutable audit records).
   * - Clears `cancelledAt` ONLY here and forces fresh human authorization (`approvedAt`, `planHash`,
   *   `executionScope`, `workspaceRoot`, `approvalAuditId` cleared to NULL).
   * - Increments `execution_lease_token` monotonically to fence any prior worker.
   * - Restores only safely cancelled tasks (`CANCELLED_NOT_STARTED`, `CANCELLED_WAITING_APPROVAL`, `CANCELLED_READ_ONLY`);
   *   never auto-revives `UNCERTAIN_OUTCOME` or execution-failed tasks.
   */
  public async reopenMission(
    missionId: string,
    request: MissionReopenRequest,
    operatorSubject?: string
  ): Promise<Mission> {
    if (!request || request.confirmed !== true) {
      throw new SecurityBoundaryError(
        "Reopening a cancelled mission requires explicit confirmation: { confirmed: true }."
      );
    }

    const nowMs = Date.now();
    const now = new Date(nowMs).toISOString();
    const actor =
      typeof operatorSubject === "string" && operatorSubject.trim().length > 0
        ? operatorSubject.trim()
        : "operator";

    const pendingEvents: ChiefServerEvent[] = [];

    this.dbCtx.sqlite.exec("BEGIN IMMEDIATE TRANSACTION;");
    try {
      const row = this.dbCtx.sqlite
        .prepare("SELECT * FROM missions WHERE id = ?")
        .get(missionId) as any;

      if (!row) {
        throw new EntityNotFoundError("Mission", missionId);
      }

      if (hasValidActiveLeaseRow(row, nowMs)) {
        throw new ConflictError(
          `Cannot reopen mission '${missionId}': active execution lease held by '${row.execution_lease_owner}'.`
        );
      }

      const rawOwner = row.execution_lease_owner;
      const rawExpiry = row.execution_lease_expires_at;
      const ownerEmpty = rawOwner === null || rawOwner === undefined || rawOwner === "";
      const expiryEmpty = rawExpiry === null || rawExpiry === undefined || rawExpiry === "";
      if (!ownerEmpty || !expiryEmpty) {
        const ownerValid = typeof rawOwner === "string" && rawOwner.trim().length > 0;
        const parsedExpiry =
          typeof rawExpiry === "string" && rawExpiry.trim().length > 0
            ? Date.parse(rawExpiry)
            : NaN;
        if (!ownerValid || !Number.isFinite(parsedExpiry)) {
          throw new LeaseIntegrityError(
            `Lease integrity violation while reopening mission '${missionId}'.`
          );
        }
      }

      if (row.status !== "FAILED" || !row.cancelled_at) {
        throw new InvalidStateTransitionError(
          "mission",
          missionId,
          row.status,
          "Only cancelled missions in 'FAILED' status with 'cancelledAt' set can be explicitly reopened."
        );
      }

      const taskRows = this.dbCtx.sqlite
        .prepare("SELECT * FROM tasks WHERE mission_id = ? ORDER BY sequence_order ASC, id ASC")
        .all(missionId) as any[];

      const restoredTaskIds: string[] = [];
      const preservedFailedTaskIds: string[] = [];
      const preservedDoneTaskIds: string[] = [];

      const consumedCheckStmt = this.dbCtx.sqlite.prepare(
        "SELECT COUNT(*) AS cnt FROM approvals WHERE task_id = ? AND status = 'CONSUMED'"
      );
      const restoreTaskStmt = this.dbCtx.sqlite.prepare(`
        UPDATE tasks
        SET
          status = 'PENDING',
          error_message = NULL,
          started_at = NULL,
          completed_at = NULL,
          current_tool = NULL,
          current_approval_id = NULL
        WHERE id = ? AND status = 'FAILED';
      `);

      const statusById = new Map<string, string>(taskRows.map((t) => [t.id, t.status]));

      for (const t of taskRows) {
        if (t.status === "DONE") {
          preservedDoneTaskIds.push(t.id);
          continue;
        }

        if (t.status !== "FAILED") {
          // Unexpected non-terminal task under cancelled mission: expire dangling approvals, reset only if cleanly never started
          continue;
        }

        if (isUncertainErrorMessage(t.error_message)) {
          preservedFailedTaskIds.push(t.id);
          continue;
        }

        if (isSafelyRestorableCancelledPayload(t.error_message)) {
          const parsedCode = parseLifecycleErrorPayload(t.error_message)?.code;
          const consumedCount = Number(
            (consumedCheckStmt.get(t.id) as { cnt: number } | undefined)?.cnt ?? 0
          );
          const isReadOnlyCancel =
            parsedCode === "CANCELLED_READ_ONLY" &&
            typeof t.current_tool === "string" &&
            READ_ONLY_TOOLS.has(t.current_tool) &&
            consumedCount === 0;
          const isWaitingApprovalCancel =
            parsedCode === "CANCELLED_WAITING_APPROVAL" &&
            consumedCount === 0;
          const isNotStartedCancel =
            parsedCode === "CANCELLED_NOT_STARTED" &&
            !t.started_at &&
            !t.current_tool &&
            !t.current_approval_id &&
            consumedCount === 0;

          if (isNotStartedCancel || isWaitingApprovalCancel || isReadOnlyCancel) {
            const res = restoreTaskStmt.run(t.id);
            if (res.changes === 1) {
              statusById.set(t.id, "PENDING");
              restoredTaskIds.push(t.id);
              pendingEvents.push({
                type: "task_status",
                taskId: t.id,
                status: "PENDING",
                timestamp: now,
              });
              continue;
            }
          }
        }

        preservedFailedTaskIds.push(t.id);
      }

      // Second pass: any DEPENDENCY_BLOCKED task whose prerequisites are now DONE or PENDING (and proven zero side effects) may also be restored cleanly
      for (const t of taskRows) {
        if (t.status !== "FAILED" || restoredTaskIds.includes(t.id) || isUncertainErrorMessage(t.error_message)) {
          continue;
        }
        const depInfo = extractDependencyBlockedInfo(t.error_message);
        if (!depInfo.isDependencyBlocked) {
          continue;
        }
        if (t.started_at || t.current_tool || t.current_approval_id || t.output_summary) {
          continue;
        }
        const consumedCount = Number(
          (consumedCheckStmt.get(t.id) as { cnt: number } | undefined)?.cnt ?? 0
        );
        if (consumedCount > 0) {
          continue;
        }
        let deps: string[] = [];
        try {
          deps = t.dependencies ? JSON.parse(t.dependencies) : [];
        } catch {
          deps = [];
        }
        const allPrereqsSafe = deps.every((d) => {
          const s = statusById.get(d);
          return s === "DONE" || s === "PENDING";
        });
        if (allPrereqsSafe) {
          const res = restoreTaskStmt.run(t.id);
          if (res.changes === 1) {
            statusById.set(t.id, "PENDING");
            restoredTaskIds.push(t.id);
            const idx = preservedFailedTaskIds.indexOf(t.id);
            if (idx !== -1) preservedFailedTaskIds.splice(idx, 1);
            pendingEvents.push({
              type: "task_status",
              taskId: t.id,
              status: "PENDING",
              timestamp: now,
            });
          }
        }
      }

      if (restoredTaskIds.length > 0) {
        const supersedeArtifactStmt = this.dbCtx.sqlite.prepare(
          `UPDATE artifacts
           SET superseded = 1
           WHERE task_id = ? AND COALESCE(superseded, 0) = 0`
        );
        for (const rtId of restoredTaskIds) {
          supersedeArtifactStmt.run(rtId);
        }
      }

      const prevToken = Number(row.execution_lease_token ?? 0);
      const nextReopenCount = Number(row.reopen_count ?? 0) + 1;

      const mUpdate = this.dbCtx.sqlite
        .prepare(`
          UPDATE missions
          SET
            status = 'PLANNING',
            cancelled_at = NULL,
            failure_reason = NULL,
            completed_at = NULL,
            last_cancelled_at = COALESCE(last_cancelled_at, ?),
            cancellation_count = CASE
              WHEN COALESCE(cancellation_count, 0) = 0 THEN 1
              ELSE cancellation_count
            END,
            reopened_at = ?,
            reopened_by = ?,
            reopen_count = ?,
            approved_at = NULL,
            approved_by = NULL,
            plan_hash = NULL,
            execution_scope = NULL,
            workspace_root = NULL,
            approval_audit_id = NULL,
            execution_lease_owner = NULL,
            execution_lease_expires_at = NULL,
            execution_lease_token = COALESCE(execution_lease_token, 0) + 1,
            execution_heartbeat_at = ?
          WHERE id = ? AND status = 'FAILED' AND cancelled_at IS NOT NULL;
        `)
        .run(row.cancelled_at, now, actor, nextReopenCount, now, missionId);

      if (mUpdate.changes !== 1) {
        throw new InvalidStateTransitionError(
          "mission",
          missionId,
          row.status,
          "Failed to reopen mission due to concurrent state change."
        );
      }

      pendingEvents.push({
        type: "mission_status",
        missionId,
        status: "PLANNING",
        timestamp: now,
      });

      const canonicalWorkspace = (() => {
        if (!row.workspace_root || typeof row.workspace_root !== "string") {
          return process.cwd();
        }
        try {
          return fs.realpathSync(row.workspace_root);
        } catch {
          return row.workspace_root;
        }
      })();

      const rawSummary = redactSensitiveCredentials(
        JSON.stringify({
          operatorSubject: actor,
          previousCancelledAt: row.cancelled_at,
          previousPlanHash: row.plan_hash ?? null,
          previousApprovalAuditId: row.approval_audit_id ?? null,
          previousExecutionScope: row.execution_scope ?? null,
          reopenedAt: now,
          reopenCount: nextReopenCount,
          restoredTaskIds,
          preservedFailedTaskIds,
          preservedDoneTaskIds,
          previousFencingToken: prevToken,
          newFencingToken: prevToken + 1,
        })
      );
      const boundedSummary =
        rawSummary.length > 20 * 1024
          ? rawSummary.slice(0, 20 * 1024) + "\n...[audit output truncated]"
          : rawSummary;

      this.dbCtx.sqlite
        .prepare(`
          INSERT INTO audit_logs (
            id, mission_id, task_id, agent_role, tool_name, operation,
            workspace_root, target_path_or_command, approval_id, approval_decision,
            status, block_reason, exit_code, output_summary, started_at, completed_at, duration_ms
          ) VALUES (?, ?, 'mission_root', 'reviewer', 'approve_mission_plan', 'mission_reopen', ?, ?, NULL, 'OPERATOR_ACTION', 'SUCCESS', NULL, NULL, ?, ?, ?, 0);
        `)
        .run(
          `audit_${randomUUID()}`,
          missionId,
          canonicalWorkspace,
          row.plan_hash ?? missionId,
          boundedSummary,
          now,
          now
        );

      this.dbCtx.sqlite.exec("COMMIT;");
    } catch (err) {
      try {
        this.dbCtx.sqlite.exec("ROLLBACK;");
      } catch {
        // Ignore rollback failure
      }
      throw err;
    }

    for (const evt of pendingEvents) {
      this.emitEvent(evt);
    }

    const updated = await this.getMission(missionId);
    return updated!;
  }

  /**
   * Create an approval request for a sensitive tool call
   */
  public async requestApproval(input: {
    taskId: string;
    actionType: "file_write" | "command_exec" | "network_request";
    description: string;
    payload: string;
    riskLevel: RiskLevel;
    workspaceRoot?: string;
    ttlMs?: number;
  }): Promise<ApprovalRequest> {
    const id = `approval_${randomUUID()}`;
    const now = new Date();
    const createdAt = now.toISOString();
    const ttl = input.ttlMs ?? 600_000;
    const expiresAt = new Date(now.getTime() + ttl).toISOString();
    const workspaceRoot = input.workspaceRoot ?? process.cwd();
    const payloadHash = createHash("sha256").update(input.payload).digest("hex");

    const [record] = await this.dbCtx.db
      .insert(approvals)
      .values({
        id,
        taskId: input.taskId,
        actionType: input.actionType,
        description: input.description,
        payload: input.payload,
        payloadHash,
        workspaceRoot,
        riskLevel: input.riskLevel,
        status: "PENDING",
        createdAt,
        expiresAt,
      })
      .returning();

    this.emitEvent({
      type: "approval_required",
      approvalId: id,
      taskId: input.taskId,
      actionType: input.actionType,
      description: input.description,
      diffOrCommand: input.payload,
      riskLevel: input.riskLevel,
      timestamp: createdAt,
    });

    return {
      id: record.id,
      taskId: record.taskId,
      actionType: record.actionType as "file_write" | "command_exec" | "network_request",
      description: record.description,
      payload: record.payload,
      payloadHash: record.payloadHash,
      workspaceRoot: record.workspaceRoot,
      riskLevel: record.riskLevel as RiskLevel,
      status: record.status as ApprovalStatus,
      createdAt: record.createdAt,
      expiresAt: record.expiresAt,
      respondedAt: record.respondedAt ?? undefined,
    };
  }

  /**
   * Record generated artifact
   */
  public async recordArtifact(input: {
    taskId: string;
    filePath: string;
    artifactType: "file" | "diff" | "report";
  }): Promise<{ id: string; filePath: string }> {
    const id = `artifact_${randomUUID()}`;
    const now = new Date().toISOString();

    const [record] = await this.dbCtx.db
      .insert(artifacts)
      .values({
        id,
        taskId: input.taskId,
        filePath: input.filePath,
        artifactType: input.artifactType,
        createdAt: now,
      })
      .returning();

    return { id: record.id, filePath: record.filePath };
  }
}
