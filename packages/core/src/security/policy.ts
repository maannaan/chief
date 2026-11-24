import {
  type AgentRole,
  type ToolName,
  type RiskLevel,
  ROLE_CAPABILITIES,
} from "@chief/types";

export class PermissionDeniedError extends Error {
  constructor(public readonly role: AgentRole, public readonly tool: ToolName) {
    super(
      `[PermissionDeniedError] Agent role '${role}' is not authorized to invoke tool '${tool}'.`
    );
    this.name = "PermissionDeniedError";
  }
}

export interface PolicyDecision {
  allowed: boolean;
  requiresApproval: boolean;
  riskLevel: RiskLevel;
  reason: string;
}

export class PolicyEngine {
  /**
   * Evaluates if an agent persona can execute a tool and whether human approval is required.
   */
  public evaluateToolInvocation(
    role: AgentRole,
    tool: ToolName,
    _params: Record<string, unknown> = {}
  ): PolicyDecision {
    const allowedTools = ROLE_CAPABILITIES[role];

    // 1. Strict Role Capability Matrix check
    if (!allowedTools || !allowedTools.includes(tool)) {
      throw new PermissionDeniedError(role, tool);
    }

    // 2. Risk classification and human approval requirement
    switch (tool) {
      case "list_directory":
      case "read_file":
      case "search_files":
      case "inspect_diff":
        return {
          allowed: true,
          requiresApproval: false,
          riskLevel: "LOW",
          reason: "Read-only inspection tool; automatically approved.",
        };

      case "write_file":
        return {
          allowed: true,
          requiresApproval: true,
          riskLevel: "MEDIUM",
          reason: "File write or modification modifies repository state; requires approval.",
        };

      case "execute_approved_command":
      case "run_approved_verification":
        return {
          allowed: true,
          requiresApproval: true,
          riskLevel: "HIGH",
          reason: "Process execution interacts with system binaries; requires explicit human approval.",
        };

      default:
        return {
          allowed: false,
          requiresApproval: true,
          riskLevel: "HIGH",
          reason: "Unrecognized tool action; blocked by default.",
        };
    }
  }
}
