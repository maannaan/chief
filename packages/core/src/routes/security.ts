import type { FastifyPluginAsync, FastifyRequest, FastifyReply } from "fastify";
import { eq } from "drizzle-orm";
import type { AgentRole } from "@chief/types";
import type { ExecutionEngine } from "../execution/engine.js";
import { SecurityBoundaryError } from "../security/jail.js";
import { PermissionDeniedError } from "../security/policy.js";
import { EntityNotFoundError } from "../mission/manager.js";
import { tasks } from "../db/schema.js";
import { ALLOWED_FRONTEND_ORIGINS } from "../index.js";
import {
  checkIdentityAntiSpoofing,
  type IdpTokenVerifier,
} from "../security/identity.js";

interface SecurityRoutesOptions {
  executionEngine: ExecutionEngine;
  authToken: string;
  hmacSecret?: string;
  idpVerifier?: IdpTokenVerifier;
}

export function verifyAuthAndOrigin(
  request: FastifyRequest,
  reply: FastifyReply,
  expectedToken: string
): boolean {
  // If request has already been authenticated and identity bound by preHandler hook
  if ((request as any).operatorIdentity) {
    return true;
  }

  // SEC-02: Browser Origin validation (CSRF protection)
  const origin = request.headers.origin;
  if (origin && !ALLOWED_FRONTEND_ORIGINS.has(origin)) {
    reply.status(403).send({
      error: "Forbidden",
      message: `CORS / CSRF protection: Origin '${origin}' is not authorized.`,
    });
    return false;
  }

  // SEC-02: Authentication validation
  const authHeader = request.headers["x-chief-auth"] ?? request.headers.authorization;
  if (!authHeader) {
    reply.status(401).send({
      error: "Unauthorized",
      message: "Authentication required. Missing 'X-Chief-Auth' or 'Authorization' header.",
    });
    return false;
  }

  const token =
    typeof authHeader === "string" && authHeader.startsWith("Bearer ")
      ? authHeader.slice(7).trim()
      : String(authHeader).trim();

  if (token !== expectedToken) {
    reply.status(401).send({
      error: "Unauthorized",
      message: "Invalid authentication credentials.",
    });
    return false;
  }

  return true;
}

export const securityRoutes: FastifyPluginAsync<SecurityRoutesOptions> = async (
  fastify,
  options
) => {
  const { executionEngine, authToken } = options;
  const approvalEngine = executionEngine.getApprovalEngine();
  const auditLogger = executionEngine.getAuditLogger();
  const workspaceRegistry = executionEngine.getWorkspaceRegistry();

  // GET /api/approvals - List pending approval requests
  fastify.get<{
    Querystring: { taskId?: string };
  }>("/api/approvals", async (request) => {
    return approvalEngine.listPending(request.query.taskId);
  });

  // POST /api/approvals/:id/respond - Approve or Reject an approval request
  fastify.post<{
    Params: { id: string };
    Body: { decision?: "APPROVED" | "REJECTED"; expectedPayload?: string };
  }>("/api/approvals/:id/respond", async (request, reply) => {
    try {
      checkIdentityAntiSpoofing(request);
    } catch (err: any) {
      return reply.status(400).send({
        error: "BadRequest",
        message: err.message,
      });
    }

    if (!verifyAuthAndOrigin(request, reply, authToken)) {
      return;
    }

    const { decision, expectedPayload } = request.body ?? {};

    if (!decision || !["APPROVED", "REJECTED"].includes(decision)) {
      return reply.status(400).send({
        error: "BadRequest",
        message: "Field 'decision' must be either 'APPROVED' or 'REJECTED'.",
      });
    }

    try {
      const result = await approvalEngine.respond({
        approvalId: request.params.id,
        decision,
        expectedPayload,
      });
      return reply.status(200).send(result);
    } catch (err) {
      if (err instanceof EntityNotFoundError) {
        return reply.status(404).send({ error: "NotFound", message: err.message });
      }
      if (err instanceof SecurityBoundaryError) {
        return reply.status(400).send({ error: "SecurityError", message: err.message });
      }
      throw err;
    }
  });

  // POST /api/tools/execute - Invokes a tool under central security controls
  fastify.post<{
    Body: {
      missionId?: string;
      taskId?: string;
      role?: string;
      tool?: string;
      params?: Record<string, unknown>;
      workspaceRoot?: string;
      approvalId?: string;
    };
  }>("/api/tools/execute", async (request, reply) => {
    if (!verifyAuthAndOrigin(request, reply, authToken)) {
      return;
    }

    const { missionId, taskId, role, tool, params = {}, workspaceRoot, approvalId } =
      request.body ?? {};

    if (!missionId || !taskId || !tool || !workspaceRoot) {
      return reply.status(400).send({
        error: "BadRequest",
        message: "Fields 'missionId', 'taskId', 'tool', and 'workspaceRoot' are required.",
      });
    }

    // SEC-02: Server-side trusted role verification (Prevent Role Forgery)
    const dbCtx = executionEngine["missionManager"]["dbCtx"];
    const [taskRecord] = await dbCtx.db
      .select()
      .from(tasks)
      .where(eq(tasks.id, taskId));

    if (!taskRecord) {
      return reply.status(404).send({
        error: "NotFound",
        message: `Task '${taskId}' not found.`,
      });
    }

    if (role && role !== taskRecord.agentRole) {
      return reply.status(403).send({
        error: "Forbidden",
        message: `Role forgery detected: Task '${taskId}' is assigned to role '${taskRecord.agentRole}', but request specified '${role}'.`,
      });
    }

    const effectiveRole = taskRecord.agentRole as AgentRole;

    try {
      const result = await executionEngine.invokeTool({
        missionId,
        taskId,
        role: effectiveRole,
        tool: tool as any,
        params,
        workspaceRoot,
        approvalId,
      });

      return reply.status(200).send(result);
    } catch (err) {
      if (err instanceof PermissionDeniedError) {
        return reply.status(403).send({ error: "PermissionDenied", message: err.message });
      }
      if (err instanceof SecurityBoundaryError) {
        return reply.status(400).send({ error: "SecurityBoundaryViolation", message: err.message });
      }
      throw err;
    }
  });

  // GET /api/audit-logs - Retrieve execution audit logs
  fastify.get<{
    Querystring: { missionId?: string; taskId?: string };
  }>("/api/audit-logs", async (request, reply) => {
    if (!verifyAuthAndOrigin(request, reply, authToken)) {
      return;
    }
    return auditLogger.listLogs(request.query);
  });

  // POST /api/workspaces/trust - Explicitly grant verification trust to a workspace
  fastify.post<{
    Body: { workspacePath?: string; grantedBy?: string; confirmed?: boolean };
  }>("/api/workspaces/trust", async (request, reply) => {
    if (!verifyAuthAndOrigin(request, reply, authToken)) {
      return;
    }

    const { workspacePath, grantedBy = "human_user", confirmed } = request.body ?? {};
    if (!workspacePath || typeof workspacePath !== "string") {
      return reply.status(400).send({
        error: "BadRequest",
        message: "Field 'workspacePath' is required.",
      });
    }

    // Explicit confirmation of verification execution risk required
    if (confirmed !== true) {
      return reply.status(400).send({
        error: "ConfirmationRequired",
        message:
          "Explicit confirmation required: Verification executes workspace-controlled code (package scripts) which may access the network and cause side effects. Set 'confirmed: true' to grant trust.",
        warning:
          "WARNING: Verification executes workspace-controlled package scripts which may access the network and perform side effects. This runs with application-level process controls, not an OS kernel sandbox.",
      });
    }

    try {
      const result = workspaceRegistry.grantVerificationTrust(workspacePath, grantedBy);

      // Remediation 2: Audit log trust grant
      const now = new Date().toISOString();
      await auditLogger.log({
        missionId: "system",
        taskId: "system",
        agentRole: "reviewer",
        toolName: "run_approved_verification",
        operation: "grant_workspace_trust",
        workspaceRoot: result.canonicalPath,
        targetPathOrCommand: workspacePath,
        approvalDecision: "HUMAN_APPROVED",
        status: "SUCCESS",
        outputSummary: JSON.stringify({ ...result, confirmed: true }),
        startedAt: now,
        completedAt: now,
        durationMs: 0,
      });

      return reply.status(200).send({
        status: "TRUSTED",
        warning:
          "WARNING: Verification executes workspace-controlled package scripts which may access the network and perform side effects. Application-level process controls are active.",
        ...result,
      });
    } catch (err) {
      if (err instanceof SecurityBoundaryError) {
        return reply.status(400).send({ error: "SecurityError", message: err.message });
      }
      throw err;
    }
  });

  // POST /api/workspaces/revoke-trust - Revoke verification trust from a workspace
  fastify.post<{
    Body: { workspacePath?: string; reason?: string };
  }>("/api/workspaces/revoke-trust", async (request, reply) => {
    if (!verifyAuthAndOrigin(request, reply, authToken)) {
      return;
    }

    const { workspacePath, reason = "user_revoked" } = request.body ?? {};
    if (!workspacePath || typeof workspacePath !== "string") {
      return reply.status(400).send({
        error: "BadRequest",
        message: "Field 'workspacePath' is required.",
      });
    }

    try {
      const result = workspaceRegistry.revokeVerificationTrust(workspacePath, reason);

      // Remediation 2: Audit log trust revocation
      const now = new Date().toISOString();
      await auditLogger.log({
        missionId: "system",
        taskId: "system",
        agentRole: "reviewer",
        toolName: "run_approved_verification",
        operation: "revoke_workspace_trust",
        workspaceRoot: result.canonicalPath,
        targetPathOrCommand: workspacePath,
        approvalDecision: "HUMAN_APPROVED",
        status: "SUCCESS",
        outputSummary: JSON.stringify(result),
        startedAt: now,
        completedAt: now,
        durationMs: 0,
      });

      return reply.status(200).send({
        status: "REVOKED",
        ...result,
      });
    } catch (err) {
      if (err instanceof SecurityBoundaryError) {
        return reply.status(400).send({ error: "SecurityError", message: err.message });
      }
      throw err;
    }
  });

  // GET /api/workspaces/trust - Query verification trust status
  fastify.get<{
    Querystring: { workspacePath?: string };
  }>("/api/workspaces/trust", async (request, reply) => {
    if (!verifyAuthAndOrigin(request, reply, authToken)) {
      return;
    }

    const { workspacePath } = request.query ?? {};
    if (workspacePath) {
      const trusted = workspaceRegistry.isVerificationTrusted(workspacePath);
      return reply.status(200).send({
        workspacePath,
        trusted,
      });
    }

    return reply.status(200).send({
      workspaces: workspaceRegistry.listTrustedWorkspaces(),
    });
  });
};
