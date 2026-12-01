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
} from "@chief/types";
import { missions, tasks, approvals, artifacts } from "../db/schema.js";
import type { DatabaseContext } from "../db/client.js";
import { validateAndOrderDag } from "../planning/dag.js";
import { computePlanHash } from "../execution/plan-hash.js";
import {
  SecurityBoundaryError,
  type WorkspaceRegistry,
  type VerificationTrustProof,
} from "../security/jail.js";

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
          completedAt: t.completedAt ?? undefined,
        };
      }),
      createdAt: record.createdAt,
      completedAt: record.completedAt ?? undefined,
      failureReason: record.failureReason ?? undefined,
      cancelledAt: record.cancelledAt ?? undefined,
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
            completedAt: t.completedAt ?? undefined,
          };
        }),
        createdAt: record.createdAt,
        completedAt: record.completedAt ?? undefined,
        failureReason: record.failureReason ?? undefined,
        cancelledAt: record.cancelledAt ?? undefined,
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
      completedAt: updated.completedAt ?? undefined,
    };
  }

  /**
   * Retries a failed task, enforcing manual inspection acknowledgment for UNCERTAIN_OUTCOME.
   */
  public async retryTask(taskId: string, request: TaskRetryRequest): Promise<Task> {
    const [current] = await this.dbCtx.db
      .select()
      .from(tasks)
      .where(eq(tasks.id, taskId));

    if (!current) {
      throw new EntityNotFoundError("Task", taskId);
    }

    if (current.status !== "FAILED") {
      throw new InvalidStateTransitionError(
        "task",
        taskId,
        current.status,
        "Only tasks in 'FAILED' status can be retried."
      );
    }

    const isUncertain =
      current.errorMessage?.includes('"code":"UNCERTAIN_OUTCOME"') ||
      current.errorMessage?.includes('"code": "UNCERTAIN_OUTCOME"');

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

    const now = new Date().toISOString();
    const newRetryCount = (current.retryCount ?? 0) + 1;

    // Reset task to PENDING
    const [updated] = await this.dbCtx.db
      .update(tasks)
      .set({
        status: "PENDING",
        errorMessage: null,
        retryCount: newRetryCount,
        completedAt: null,
        currentTool: null,
        currentApprovalId: null,
      })
      .where(eq(tasks.id, taskId))
      .returning();

    // Check parent mission: if parent mission is in FAILED, reset back to PLANNING
    const [parent] = await this.dbCtx.db
      .select()
      .from(missions)
      .where(eq(missions.id, current.missionId));

    if (parent && parent.status === "FAILED") {
      await this.dbCtx.db
        .update(missions)
        .set({
          status: "PLANNING",
          failureReason: null,
          completedAt: null,
        })
        .where(eq(missions.id, parent.id));

      this.emitEvent({
        type: "mission_status",
        missionId: parent.id,
        status: "PLANNING",
        timestamp: now,
      });
    }

    this.emitEvent({
      type: "task_status",
      taskId,
      status: "PENDING",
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
      completedAt: updated.completedAt ?? undefined,
    };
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
