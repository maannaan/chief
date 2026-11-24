import type { AgentRole, ToolName, AuditLogEntry } from "@chief/types";
import { PolicyEngine } from "../security/policy.js";
import {
  assertPathWithinWorkspace,
  safeReadFile,
  safeWriteFile,
  safeListDirectory,
  SecurityBoundaryError,
  type WorkspaceRegistry,
} from "../security/jail.js";
import { executeControlledCommand, type ProcessExecutionResult } from "../security/process.js";
import { ApprovalEngine } from "../security/approvals.js";
import { AuditLogger } from "../security/audit.js";
import type { MissionManager } from "../mission/manager.js";

export interface ToolInvocationContext {
  missionId: string;
  taskId: string;
  role: AgentRole;
  tool: ToolName;
  params: Record<string, unknown>;
  workspaceRoot: string;
  approvalId?: string;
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

export class ExecutionEngine {
  private policyEngine = new PolicyEngine();
  private approvalEngine: ApprovalEngine;
  private auditLogger: AuditLogger;

  constructor(
    private missionManager: MissionManager,
    private workspaceRegistry: WorkspaceRegistry
  ) {
    this.approvalEngine = new ApprovalEngine(missionManager["dbCtx"]);
    this.auditLogger = new AuditLogger(missionManager["dbCtx"]);
  }

  public getApprovalEngine(): ApprovalEngine {
    return this.approvalEngine;
  }

  public getAuditLogger(): AuditLogger {
    return this.auditLogger;
  }

  /**
   * Central security gatekeeper for all tool invocations.
   * Enforces:
   * 1. Workspace approval check
   * 2. Role permission matrix check
   * 3. Human approval gate if high/medium risk
   * 4. Cryptographic approval verification
   * 5. Sandboxed/Jailed execution
   * 6. Audit logging
   */
  public async invokeTool(context: ToolInvocationContext): Promise<ExecutionInvocationResult> {
    const { missionId, taskId, role, tool, params, workspaceRoot, approvalId } = context;
    const startTime = Date.now();
    const startedAt = new Date(startTime).toISOString();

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

    // 2. Central Policy Check
    const decision = this.policyEngine.evaluateToolInvocation(role, tool, params);

    // 3. Human Approval Gate
    if (decision.requiresApproval) {
      const payloadString = JSON.stringify(params);

      if (!approvalId) {
        // Pause execution and create approval request with full context binding (SEC-05)
        const approval = await this.approvalEngine.createRequest({
          missionId,
          taskId,
          agentRole: role,
          toolName: tool,
          actionType: tool === "write_file" ? "file_write" : "command_exec",
          description: `Action requires approval: ${tool} on ${params.path ?? params.executable ?? "workspace"}`,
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

        case "execute_approved_command":
        case "run_approved_verification": {
          const executable = params.executable as string;
          const args = (params.args as string[]) ?? [];
          const timeoutMs = typeof params.timeoutMs === "number" ? params.timeoutMs : undefined;

          const result: ProcessExecutionResult = await executeControlledCommand({
            executable,
            args,
            workspaceRoot,
            timeoutMs,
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
