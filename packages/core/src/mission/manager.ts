import { eq, asc, desc } from "drizzle-orm";
import { EventEmitter } from "node:events";
import { randomUUID, createHash } from "node:crypto";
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
} from "@chief/types";
import { missions, tasks, approvals, artifacts } from "../db/schema.js";
import type { DatabaseContext } from "../db/client.js";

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
      status: record.status as MissionStatus,
      tasks: taskRecords.map((t) => ({
        id: t.id,
        missionId: t.missionId,
        title: t.title,
        description: t.description,
        agentRole: t.agentRole as AgentRole,
        status: t.status as TaskStatus,
        sequenceOrder: t.sequenceOrder,
        outputSummary: t.outputSummary ?? undefined,
        createdAt: t.createdAt,
        completedAt: t.completedAt ?? undefined,
      })),
      createdAt: record.createdAt,
      completedAt: record.completedAt ?? undefined,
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
        status: record.status as MissionStatus,
        tasks: taskRecords.map((t) => ({
          id: t.id,
          missionId: t.missionId,
          title: t.title,
          description: t.description,
          agentRole: t.agentRole as AgentRole,
          status: t.status as TaskStatus,
          sequenceOrder: t.sequenceOrder,
          outputSummary: t.outputSummary ?? undefined,
          createdAt: t.createdAt,
          completedAt: t.completedAt ?? undefined,
        })),
        createdAt: record.createdAt,
        completedAt: record.completedAt ?? undefined,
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
   * Deterministic transition for Mission state with cross-entity verification
   */
  public async transitionMissionStatus(
    missionId: string,
    targetStatus: MissionStatus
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
   * Deterministic transition for Task state with parent mission checks
   */
  public async transitionTaskStatus(
    taskId: string,
    targetStatus: TaskStatus,
    outputSummary?: string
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

    return {
      id: updated.id,
      missionId: updated.missionId,
      title: updated.title,
      description: updated.description,
      agentRole: updated.agentRole as AgentRole,
      status: updated.status as TaskStatus,
      sequenceOrder: updated.sequenceOrder,
      outputSummary: updated.outputSummary ?? undefined,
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
