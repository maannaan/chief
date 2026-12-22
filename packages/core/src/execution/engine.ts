import type {
  AgentRole,
  ToolName,
  AuditLogEntry,
  ExecutionScope,
  Mission,
  MissionReopenRequest,
  Task,
  TaskRetryRequest,
} from "@chief/types";
import type { LlmProvider } from "../llm/index.js";
import { ArtifactStore } from "./artifacts.js";
import { PolicyEngine } from "../security/policy.js";
import {
  assertPathWithinWorkspace,
  safeReadFile,
  safeWriteFile,
  safeListDirectory,
  SecurityBoundaryError,
  type WorkspaceRegistry,
  type VerificationTrustProof,
} from "../security/jail.js";
import {
  executeControlledCommand,
  type ProcessExecutionResult,
  APPROVED_VERIFICATION_PROFILES,
  type VerificationProfile,
} from "../security/process.js";
import { ApprovalEngine } from "../security/approvals.js";
import { AuditLogger } from "../security/audit.js";
import type { MissionManager } from "../mission/manager.js";
import {
  SequentialDagScheduler,
  type ExecuteMissionOptions,
  ConflictError,
  LeaseIntegrityError,
  LEASE_TTL_MS,
  HEARTBEAT_INTERVAL_MS,
  type ExecutionLease,
} from "./scheduler.js";

export {
  ConflictError,
  LeaseIntegrityError,
  SequentialDagScheduler,
  type ExecuteMissionOptions,
  LEASE_TTL_MS,
  HEARTBEAT_INTERVAL_MS,
  type ExecutionLease,
};

export interface ToolInvocationContext {
  missionId: string;
  taskId: string;
  role: AgentRole;
  tool: ToolName;
  params: Record<string, unknown>;
  workspaceRoot: string;
  approvalId?: string;
  executionScope?: ExecutionScope;
  signal?: AbortSignal;
}

export type ExecutionInvocationResult =
  | {
      status: "WAITING_APPROVAL";
      approvalId: string;
      reason: string;
    }
  | {
      status: "COMPLETED";
      output: unknown;
      durationMs: number;
    }
  | {
      status: "BLOCKED";
      error: string;
    };

/**
 * Enforces execution scope boundaries on tool actions.
 * Execution scope constrains what tools can do.
 */
export function assertToolAllowedInScope(tool: ToolName, scope: ExecutionScope): void {
  switch (scope) {
    case "read_only": {
      const readOnlyTools: Set<ToolName> = new Set([
        "list_directory",
        "read_file",
        "search_files",
        "inspect_diff",
      ]);
      if (!readOnlyTools.has(tool)) {
        throw new SecurityBoundaryError(
          `Security violation: Tool '${tool}' is prohibited under executionScope 'read_only'. Only read-only inspection tools are permitted.`
        );
      }
      break;
    }

    case "workspace_write": {
      const writeScopeTools: Set<ToolName> = new Set([
        "list_directory",
        "read_file",
        "search_files",
        "inspect_diff",
        "write_file",
      ]);
      if (!writeScopeTools.has(tool)) {
        throw new SecurityBoundaryError(
          `Security violation: Tool '${tool}' is prohibited under executionScope 'workspace_write'. Command execution is not permitted.`
        );
      }
      break;
    }

    case "verification_only": {
      const verificationScopeTools: Set<ToolName> = new Set([
        "list_directory",
        "read_file",
        "search_files",
        "inspect_diff",
        "run_approved_verification",
        "execute_approved_command",
      ]);
      if (!verificationScopeTools.has(tool)) {
        throw new SecurityBoundaryError(
          `Security violation: Tool '${tool}' is prohibited under executionScope 'verification_only'. File modifications are not permitted.`
        );
      }
      break;
    }

    case "full_execution": {
      // All approved tools in registry are permitted subject to normal role and approval gates
      break;
    }

    default:
      throw new SecurityBoundaryError(`Invalid executionScope: '${scope}'`);
  }
}

export class ExecutionEngine {
  private policyEngine = new PolicyEngine();
  private approvalEngine: ApprovalEngine;
  private auditLogger: AuditLogger;
  private artifactStore: ArtifactStore;
  private scheduler: SequentialDagScheduler;

  constructor(
    private missionManager: MissionManager,
    private workspaceRegistry: WorkspaceRegistry,
    private llmProvider?: LlmProvider
  ) {
    this.approvalEngine = new ApprovalEngine(missionManager["dbCtx"]);
    this.auditLogger = new AuditLogger(missionManager["dbCtx"]);
    this.artifactStore = new ArtifactStore(missionManager["dbCtx"]);
    this.scheduler = new SequentialDagScheduler(
      this,
      missionManager,
      workspaceRegistry,
      this.auditLogger,
      this.llmProvider
    );
  }

  public getArtifactStore(): ArtifactStore {
    return this.artifactStore;
  }

  public getApprovalEngine(): ApprovalEngine {
    return this.approvalEngine;
  }

  public getAuditLogger(): AuditLogger {
    return this.auditLogger;
  }

  public getWorkspaceRegistry(): WorkspaceRegistry {
    return this.workspaceRegistry;
  }

  public getScheduler(): SequentialDagScheduler {
    return this.scheduler;
  }

  /**
   * Executes a human-approved mission through the bounded sequential DAG scheduler.
   */
  public async executeMission(options: ExecuteMissionOptions): Promise<Mission> {
    return this.scheduler.executeMission(options);
  }

  /**
   * Cancels in-flight mission execution.
   */
  public async cancelMission(missionId: string, operatorSubject?: string): Promise<Mission> {
    return this.scheduler.cancelMission(missionId, operatorSubject);
  }

  /**
   * Retries a failed task according to the Phase 4.4 retry contract.
   */
  public async retryTask(
    taskId: string,
    request: TaskRetryRequest,
    operatorSubject?: string
  ): Promise<Task> {
    return this.missionManager.retryTask(taskId, request, operatorSubject);
  }

  /**
   * Explicitly reopens a cancelled mission into PLANNING, preserving cancellation history and clearing old approvals.
   */
  public async reopenMission(
    missionId: string,
    request: MissionReopenRequest,
    operatorSubject?: string
  ): Promise<Mission> {
    return this.missionManager.reopenMission(missionId, request, operatorSubject);
  }

  /**
   * Gracefully aborts and drains active mission executions within a bounded timeout.
   */
  public async shutdown(
    timeoutMs?: number
  ): Promise<{ abortedCount: number; timedOut: boolean }> {
    return this.scheduler.shutdown(timeoutMs);
  }

  /**
   * Resolves once all currently active mission executions have settled.
   */
  public async whenDrained(): Promise<void> {
    return this.scheduler.whenDrained();
  }

  /**
   * Reconciles interrupted tasks on server startup.
   */
  public async scanAndReconcileInterruptedExecutions(): Promise<{
    reconciledTasks: number;
    reconciledMissions: number;
    skippedActiveLeases: number;
    preservedWaitingApproval: number;
  }> {
    return this.scheduler.scanAndReconcileInterruptedExecutions();
  }

  /**
   * Central security gatekeeper for all tool invocations.
   * Enforces:
   * 1. Execution scope boundary
   * 2. Workspace approval check
   * 3. Role permission matrix check
   * 4. Human approval gate if high/medium risk
   * 5. Cryptographic approval verification
   * 6. Sandboxed/Jailed execution
   * 7. Audit logging
   */
  public async invokeTool(context: ToolInvocationContext): Promise<ExecutionInvocationResult> {
    const {
      missionId,
      taskId,
      role,
      tool,
      params,
      workspaceRoot,
      approvalId,
      executionScope,
      signal,
    } = context;
    const startTime = Date.now();
    const startedAt = new Date(startTime).toISOString();

    // 0. Execution Scope Enforcement
    if (executionScope) {
      assertToolAllowedInScope(tool, executionScope);
    }

    // 0b. Strict Command Perimeter Pre-Flight Check (before approval gate)
    if (tool === "execute_approved_command") {
      const executable = params.executable as string;
      if (executable !== "git") {
        const err = `Execution blocked: Tool 'execute_approved_command' only permits read-only 'git' inspection commands. Executable '${executable}' is strictly prohibited.`;
        await this.auditLogger.log({
          missionId,
          taskId,
          agentRole: role,
          toolName: tool,
          operation: `invoke_${tool}`,
          workspaceRoot,
          targetPathOrCommand: JSON.stringify(params),
          approvalDecision: "BLOCKED_POLICY",
          status: "BLOCKED",
          blockReason: err,
          startedAt,
          completedAt: new Date().toISOString(),
          durationMs: Date.now() - startTime,
        });
        throw new SecurityBoundaryError(err);
      }
    }

    if (tool === "run_approved_verification") {
      let profile: VerificationProfile | undefined;
      const profileId = params.profileId as string | undefined;
      if (profileId) {
        profile = APPROVED_VERIFICATION_PROFILES[profileId];
        if (!profile) {
          const err = `Execution blocked: Unrecognized verification profile '${profileId}'. Approved profiles: ${Object.keys(
            APPROVED_VERIFICATION_PROFILES
          ).join(", ")}.`;
          await this.auditLogger.log({
            missionId,
            taskId,
            agentRole: role,
            toolName: tool,
            operation: `invoke_${tool}`,
            workspaceRoot,
            targetPathOrCommand: JSON.stringify(params),
            approvalDecision: "BLOCKED_POLICY",
            status: "BLOCKED",
            blockReason: err,
            startedAt,
            completedAt: new Date().toISOString(),
            durationMs: Date.now() - startTime,
          });
          throw new SecurityBoundaryError(err);
        }
      } else {
        const reqExec = params.executable as string;
        const reqArgs = (params.args as string[]) ?? [];
        profile = Object.values(APPROVED_VERIFICATION_PROFILES).find(
          (p) =>
            p.executable === reqExec &&
            p.fixedArgs.length === reqArgs.length &&
            p.fixedArgs.every((arg, idx) => arg === reqArgs[idx])
        );
        if (!profile) {
          const err = `Execution blocked: Command '${reqExec} ${reqArgs.join(
            " "
          )}' does not match any approved server-defined verification profile (${Object.keys(
            APPROVED_VERIFICATION_PROFILES
          ).join(", ")}). Generic package-manager execution is prohibited.`;
          await this.auditLogger.log({
            missionId,
            taskId,
            agentRole: role,
            toolName: tool,
            operation: `invoke_${tool}`,
            workspaceRoot,
            targetPathOrCommand: JSON.stringify(params),
            approvalDecision: "BLOCKED_POLICY",
            status: "BLOCKED",
            blockReason: err,
            startedAt,
            completedAt: new Date().toISOString(),
            durationMs: Date.now() - startTime,
          });
          throw new SecurityBoundaryError(err);
        }
      }
    }

    // 1. Verify workspaceRoot is explicitly approved
    if (!this.workspaceRegistry.isApproved(workspaceRoot)) {
      const err = `Workspace '${workspaceRoot}' is not registered or approved.`;
      await this.auditLogger.log({
        missionId,
        taskId,
        agentRole: role,
        toolName: tool,
        operation: `invoke_${tool}`,
        workspaceRoot,
        targetPathOrCommand: JSON.stringify(params),
        approvalDecision: "BLOCKED_POLICY",
        status: "BLOCKED",
        blockReason: err,
        startedAt,
        completedAt: new Date().toISOString(),
        durationMs: Date.now() - startTime,
      });
      throw new SecurityBoundaryError(err);
    }

    // Verification executes workspace-controlled code (package scripts) which requires explicit trust
    const isVerificationAction = tool === "run_approved_verification";

    if (isVerificationAction && !this.workspaceRegistry.isVerificationTrusted(workspaceRoot)) {
      const err = `Workspace '${workspaceRoot}' is registered but not trusted for verification execution. Explicit verification trust must be granted before running verification.`;
      await this.auditLogger.log({
        missionId,
        taskId,
        agentRole: role,
        toolName: tool,
        operation: `invoke_${tool}`,
        workspaceRoot,
        targetPathOrCommand: JSON.stringify(params),
        approvalDecision: "BLOCKED_POLICY",
        status: "BLOCKED",
        blockReason: err,
        startedAt,
        completedAt: new Date().toISOString(),
        durationMs: Date.now() - startTime,
      });
      throw new SecurityBoundaryError(err);
    }

    // 2. Central Policy Check
    const decision = this.policyEngine.evaluateToolInvocation(role, tool, params);

    // 3. Human Approval Gate
    if (decision.requiresApproval) {
      const payloadString = JSON.stringify(params);

      if (!approvalId) {
        // Pause execution and create approval request with full context binding (SEC-05)
        const description = isVerificationAction
          ? `Action requires approval: ${tool} on ${params.executable ?? "workspace"}. WARNING: Verification executes workspace-controlled code which may access the network or perform side effects.`
          : `Action requires approval: ${tool} on ${params.path ?? params.executable ?? "workspace"}`;

        const approval = await this.approvalEngine.createRequest({
          missionId,
          taskId,
          agentRole: role,
          toolName: tool,
          actionType: tool === "write_file" ? "file_write" : "command_exec",
          description,
          payload: payloadString,
          workspaceRoot,
          riskLevel: decision.riskLevel,
          params,
        });

        // Set task status to WAITING_APPROVAL
        try {
          await this.missionManager.transitionTaskStatus(taskId, "WAITING_APPROVAL");
        } catch {
          // Task might already be in WAITING_APPROVAL
        }

        await this.auditLogger.log({
          missionId,
          taskId,
          agentRole: role,
          toolName: tool,
          operation: `request_approval_${tool}`,
          workspaceRoot,
          targetPathOrCommand: payloadString,
          approvalId: approval.id,
          approvalDecision: "BLOCKED_POLICY",
          status: "BLOCKED",
          blockReason: "Waiting for human approval",
          startedAt,
          completedAt: new Date().toISOString(),
          durationMs: Date.now() - startTime,
        });

        return {
          status: "WAITING_APPROVAL",
          approvalId: approval.id,
          reason: decision.reason,
        };
      }

      // SEC-03 & SEC-05: Atomically consume approval before sensitive execution starts
      await this.approvalEngine.consumeApprovedAction({
        approvalId,
        missionId,
        taskId,
        agentRole: role,
        toolName: tool,
        actionType: tool === "write_file" ? "file_write" : "command_exec",
        workspaceRoot,
        paramsOrPayload: params,
      });
    }

    // 4. Controlled Execution
    let output: unknown;
    let exitCode: number | undefined;
    let executionStatus: AuditLogEntry["status"] = "SUCCESS";
    let blockReason: string | undefined;

    try {
      switch (tool) {
        case "list_directory": {
          const dirPath = (params.path as string) ?? ".";
          output = await safeListDirectory(dirPath, workspaceRoot);
          break;
        }

        case "read_file": {
          const filePath = params.path as string;
          output = await safeReadFile(filePath, workspaceRoot);
          break;
        }

        case "write_file": {
          const filePath = params.path as string;
          const content = params.content as string;
          output = await safeWriteFile(filePath, content, workspaceRoot);
          break;
        }

        case "search_files": {
          const searchPath = (params.path as string) ?? ".";
          const query = (params.query as string) ?? "";
          const files = await safeListDirectory(searchPath, workspaceRoot);
          output = files.filter((f) => f.includes(query));
          break;
        }

        case "inspect_diff": {
          const filePath = params.path as string;
          output = await safeReadFile(filePath, workspaceRoot);
          break;
        }

        case "execute_approved_command": {
          const executable = params.executable as string;
          if (executable !== "git") {
            throw new SecurityBoundaryError(
              `Execution blocked: Tool 'execute_approved_command' only permits read-only 'git' inspection commands. Executable '${executable}' is strictly prohibited.`
            );
          }
          const args = (params.args as string[]) ?? [];
          const timeoutMs = typeof params.timeoutMs === "number" ? params.timeoutMs : 15000;

          const result: ProcessExecutionResult = await executeControlledCommand({
            executable: "git",
            args,
            workspaceRoot,
            timeoutMs,
            signal,
          });

          exitCode = result.exitCode;
          output = {
            exitCode: result.exitCode,
            stdout: result.stdout,
            stderr: result.stderr,
          };
          break;
        }

        case "run_approved_verification": {
          // Resolve profile
          let profile: VerificationProfile | undefined;
          const profileId = params.profileId as string | undefined;
          if (profileId) {
            profile = APPROVED_VERIFICATION_PROFILES[profileId];
            if (!profile) {
              throw new SecurityBoundaryError(
                `Execution blocked: Unrecognized verification profile '${profileId}'. Approved profiles: ${Object.keys(
                  APPROVED_VERIFICATION_PROFILES
                ).join(", ")}.`
              );
            }
          } else {
            // Match against approved profiles by executable and fixed args
            const reqExec = params.executable as string;
            const reqArgs = (params.args as string[]) ?? [];
            profile = Object.values(APPROVED_VERIFICATION_PROFILES).find(
              (p) =>
                p.executable === reqExec &&
                p.fixedArgs.length === reqArgs.length &&
                p.fixedArgs.every((arg, idx) => arg === reqArgs[idx])
            );
            if (!profile) {
              throw new SecurityBoundaryError(
                `Execution blocked: Command '${reqExec} ${reqArgs.join(
                  " "
                )}' does not match any approved server-defined verification profile (${Object.keys(
                  APPROVED_VERIFICATION_PROFILES
                ).join(", ")}). Generic package-manager execution is prohibited.`
              );
            }
          }

          // Strict verification trust assertion
          if (!this.workspaceRegistry.isVerificationTrusted(workspaceRoot)) {
            throw new SecurityBoundaryError(
              `Execution blocked: Workspace '${workspaceRoot}' is registered but not trusted for verification execution. Trust may have been revoked.`
            );
          }
          const trustProof = this.workspaceRegistry.createVerificationTrustProof(workspaceRoot);

          const result: ProcessExecutionResult = await executeControlledCommand({
            executable: profile.executable,
            args: [...profile.fixedArgs],
            workspaceRoot,
            timeoutMs: profile.maxTimeoutMs,
            trustProof,
            signal,
          });

          exitCode = result.exitCode;
          output = {
            exitCode: result.exitCode,
            stdout: result.stdout,
            stderr: result.stderr,
          };
          break;
        }

        default:
          throw new SecurityBoundaryError(`Unsupported tool: '${tool}'`);
      }
    } catch (err: unknown) {
      executionStatus = "FAILED";
      blockReason = err instanceof Error ? err.message : String(err);
      throw err;
    } finally {
      const durationMs = Date.now() - startTime;
      await this.auditLogger.log({
        missionId,
        taskId,
        agentRole: role,
        toolName: tool,
        operation: `execute_${tool}`,
        workspaceRoot,
        targetPathOrCommand: JSON.stringify(params),
        approvalId,
        approvalDecision: decision.requiresApproval ? "HUMAN_APPROVED" : "AUTO_APPROVED",
        status: executionStatus,
        blockReason,
        exitCode,
        outputSummary: typeof output === "string" ? output : JSON.stringify(output),
        startedAt,
        completedAt: new Date().toISOString(),
        durationMs,
      });
    }

    return {
      status: "COMPLETED",
      output,
      durationMs: Date.now() - startTime,
    };
  }
}
