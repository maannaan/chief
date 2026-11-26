import fs from "node:fs";
import path from "node:path";
import { eq } from "drizzle-orm";
import type {
  Mission,
  Task,
  ToolName,
  ExecutionScope,
  TaskStatus,
  MissionStatus,
  AgentRole,
} from "@chief/types";
import { missions, tasks, approvals, auditLogs } from "../db/schema.js";
import {
  MissionManager,
  EntityNotFoundError,
  InvalidStateTransitionError,
} from "../mission/manager.js";
import type { ExecutionEngine } from "./engine.js";
import { computePlanHash, PlanValidationError } from "./plan-hash.js";
import { SecurityBoundaryError, type WorkspaceRegistry } from "../security/jail.js";
import type { AuditLogger } from "../security/audit.js";

export class ConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConflictError";
  }
}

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

  constructor(
    private executionEngine: ExecutionEngine,
    private missionManager: MissionManager,
    private workspaceRegistry: WorkspaceRegistry,
    private auditLogger: AuditLogger
  ) {}

  public isExecuting(missionId: string): boolean {
    return this.activeExecutions.has(missionId);
  }

  /**
   * Cancels in-flight mission execution and marks state safely.
   */
  public async cancelMission(
    missionId: string,
    operatorSubject?: string
  ): Promise<Mission> {
    const mission = await this.missionManager.getMission(missionId);
    if (!mission) {
      throw new EntityNotFoundError("Mission", missionId);
    }

    if (mission.status === "COMPLETED" || mission.status === "FAILED") {
      throw new InvalidStateTransitionError(
        "mission",
        missionId,
        mission.status,
        "Cannot cancel a terminal mission."
      );
    }

    // Signal abort to any active in-flight execution loop
    const controller = this.abortControllers.get(missionId);
    if (controller) {
      controller.abort();
    }

    const now = new Date().toISOString();

    // Mark active in-progress or waiting tasks as failed with precise uncertain-outcome audit
    for (const t of mission.tasks) {
      if (t.status === "IN_PROGRESS" || t.status === "WAITING_APPROVAL") {
        const isMutating =
          t.currentTool === "write_file" ||
          t.currentTool === "execute_approved_command" ||
          t.currentTool === "run_approved_verification";

        const errorPayload =
          isMutating && t.status === "IN_PROGRESS"
            ? JSON.stringify({
                code: "UNCERTAIN_OUTCOME",
                reason:
                  "Task aborted due to mission cancellation while in-flight. External side effects may have occurred and were not undone.",
                sideEffectType: t.currentTool ?? "unknown",
                requiresManualReconciliation: true,
                abortedAt: now,
              })
            : "Task aborted due to mission cancellation.";

        await this.missionManager["dbCtx"].db
          .update(tasks)
          .set({
            status: "FAILED",
            errorMessage: errorPayload,
            completedAt: now,
          })
          .where(eq(tasks.id, t.id));

        // If the task was waiting for approval, expire the pending approval in SQLite
        if (t.currentApprovalId) {
          await this.missionManager["dbCtx"].db
            .update(approvals)
            .set({
              status: "EXPIRED",
              respondedAt: now,
            })
            .where(eq(approvals.id, t.currentApprovalId));
        }

        this.missionManager["emitEvent"]({
          type: "task_status",
          taskId: t.id,
          status: "FAILED",
          timestamp: now,
        });
      }
    }

    // Atomically transition mission to FAILED with cancelledAt
    await this.missionManager["dbCtx"].db
      .update(missions)
      .set({
        status: "FAILED",
        cancelledAt: now,
        failureReason: "Mission cancelled by operator.",
        completedAt: now,
      })
      .where(eq(missions.id, missionId));

    this.missionManager["emitEvent"]({
      type: "mission_status",
      missionId,
      status: "FAILED",
      timestamp: now,
    });

    const canonicalWorkspace = mission.workspaceRoot
      ? fs.realpathSync(mission.workspaceRoot)
      : process.cwd();

    await this.auditLogger.log({
      missionId,
      taskId: "mission_root",
      agentRole: "reviewer",
      toolName: "execute_approved_command",
      operation: "mission_cancellation",
      workspaceRoot: canonicalWorkspace,
      targetPathOrCommand: mission.planHash ?? missionId,
      approvalDecision: "HUMAN_APPROVED",
      status: "FAILED",
      blockReason: "Mission cancelled by operator.",
      outputSummary: JSON.stringify({
        operatorSubject,
        cancelledAt: now,
      }),
      startedAt: now,
      completedAt: now,
      durationMs: 0,
    });

    this.activeExecutions.delete(missionId);
    this.abortControllers.delete(missionId);

    const updated = await this.missionManager.getMission(missionId);
    return updated!;
  }

  /**
   * Scans SQLite for interrupted in-progress tasks after a server reboot/crash.
   * Marks uncertain tasks as UNCERTAIN_OUTCOME without automatic replay.
   */
  public async scanAndReconcileInterruptedExecutions(): Promise<{
    reconciledTasks: number;
    reconciledMissions: number;
  }> {
    const dbCtx = this.missionManager["dbCtx"];
    const now = new Date().toISOString();

    const inProgressTasks = dbCtx.sqlite
      .prepare("SELECT * FROM tasks WHERE status = 'IN_PROGRESS'")
      .all() as any[];

    const executingMissions = dbCtx.sqlite
      .prepare("SELECT * FROM missions WHERE status = 'EXECUTING'")
      .all() as any[];

    let reconciledTasks = 0;
    for (const t of inProgressTasks) {
      const uncertainPayload = JSON.stringify({
        code: "UNCERTAIN_OUTCOME",
        reason:
          "Server terminated abruptly while executing a side-effecting operation. The workspace state could not be verified.",
        interruptedAt: now,
        sideEffectType: t.current_tool ?? "unknown",
        requiresManualReconciliation: true,
      });

      dbCtx.sqlite
        .prepare(
          "UPDATE tasks SET status = 'FAILED', error_message = ?, completed_at = ? WHERE id = ?"
        )
        .run(uncertainPayload, now, t.id);

      this.missionManager["emitEvent"]({
        type: "task_status",
        taskId: t.id,
        status: "FAILED",
        timestamp: now,
      });
      reconciledTasks++;
    }

    let reconciledMissions = 0;
    for (const m of executingMissions) {
      dbCtx.sqlite
        .prepare(
          "UPDATE missions SET status = 'FAILED', failure_reason = ?, completed_at = ? WHERE id = ?"
        )
        .run(
          "Mission interrupted by server restart with uncertain task outcome.",
          now,
          m.id
        );

      this.missionManager["emitEvent"]({
        type: "mission_status",
        missionId: m.id,
        status: "FAILED",
        timestamp: now,
      });
      reconciledMissions++;
    }

    return { reconciledTasks, reconciledMissions };
  }

  /**
   * Main controlled execution method.
   */
  public async executeMission(options: ExecuteMissionOptions): Promise<Mission> {
    const { missionId } = options;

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

    // 3. Concurrency Guard
    if (this.activeExecutions.has(missionId)) {
      throw new ConflictError(
        `Mission '${missionId}' is already executing. Concurrent duplicate execution is prohibited.`
      );
    }

    // 4. Dual-Check Audit Record Verification (Proposal Section 4.2)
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

    // 5. Canonical Plan Hash Immediate Recomputation & Verification
    const currentPlanHash = computePlanHash(mission);
    if (currentPlanHash !== mission.planHash) {
      throw new SecurityBoundaryError(
        `Plan hash mismatch: Persisted plan has been modified since approval (current: '${currentPlanHash}', approved: '${mission.planHash}'). Plan approval invalidated; a new human approval is required.`
      );
    }

    // 6. Workspace Validation & Substitution Check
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

    // 7. Task Count Limits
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

    // 8. DAG Topological Sort & Validation
    const orderedTasks = this.buildTopologicalOrder(mission.tasks);

    // 9. Acquire Concurrency Lock & Setup Cancellation
    this.activeExecutions.add(missionId);
    const controller = new AbortController();
    this.abortControllers.set(missionId, controller);

    const mergedSignal = options.signal;
    if (mergedSignal) {
      mergedSignal.addEventListener("abort", () => controller.abort(), { once: true });
    }

    try {
      // Transition mission to EXECUTING if currently in PLANNING
      if (mission.status === "PLANNING") {
        await this.missionManager.transitionMissionStatus(missionId, "EXECUTING");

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
          }),
          startedAt: new Date().toISOString(),
          completedAt: new Date().toISOString(),
          durationMs: 0,
        });
      }

      // 10. Sequential Execution Loop
      for (const task of orderedTasks) {
        if (controller.signal.aborted) {
          break;
        }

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
          // Blocked by failed prerequisite
          const failMsg = `Blocked: Prerequisite dependency '${depCheck.failedDepId}' failed.`;
          await this.missionManager["dbCtx"].db
            .update(tasks)
            .set({
              status: "FAILED",
              errorMessage: failMsg,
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
            `Task '${currentTask.id}' failed: ${failMsg}`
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
          if (!currentTask.currentApprovalId) {
            throw new SecurityBoundaryError(
              `Task '${currentTask.id}' in WAITING_APPROVAL is missing currentApprovalId.`
            );
          }

          const [approvalRecord] = await this.missionManager["dbCtx"].db
            .select()
            .from(approvals)
            .where(eq(approvals.id, currentTask.currentApprovalId));

          if (!approvalRecord) {
            throw new EntityNotFoundError(
              "ApprovalRequest",
              currentTask.currentApprovalId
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
            // Operator rejected the action
            const rejectMsg = `Human rejected approval request '${currentTask.currentApprovalId}'.`;
            await this.missionManager["dbCtx"].db
              .update(tasks)
              .set({
                status: "FAILED",
                errorMessage: rejectMsg,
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
              `Task '${currentTask.id}' failed: ${rejectMsg}`
            );
            return (await this.missionManager.getMission(missionId))!;
          }

          if (approvalRecord.status === "APPROVED") {
            // Resume the exact persisted action without regenerating parameters
            const toolName = (currentTask.currentTool ??
              (approvalRecord.actionType === "file_write"
                ? "write_file"
                : "run_approved_verification")) as ToolName;
            const params = JSON.parse(approvalRecord.payload);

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

              if (res.status === "COMPLETED") {
                await this.missionManager.transitionTaskStatus(
                  currentTask.id,
                  "VERIFYING"
                );
                await this.missionManager.transitionTaskStatus(
                  currentTask.id,
                  "DONE",
                  typeof res.output === "string"
                    ? res.output
                    : JSON.stringify(res.output)
                );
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
          // Transition task to IN_PROGRESS
          await this.missionManager.transitionTaskStatus(
            currentTask.id,
            "IN_PROGRESS"
          );

          // Resolve tool action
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
              await this.missionManager.transitionTaskStatus(
                currentTask.id,
                "VERIFYING"
              );
              await this.missionManager.transitionTaskStatus(
                currentTask.id,
                "DONE",
                typeof res.output === "string"
                  ? res.output
                  : JSON.stringify(res.output)
              );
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
            }),
            startedAt: new Date().toISOString(),
            completedAt: new Date().toISOString(),
            durationMs: 0,
          });
        }
      }

      return (await this.missionManager.getMission(missionId))!;
    } finally {
      this.activeExecutions.delete(missionId);
      this.abortControllers.delete(missionId);
    }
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
