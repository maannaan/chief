import { eq, desc } from "drizzle-orm";
import crypto from "node:crypto";
import type {
  ApprovalRequest,
  ApprovalStatus,
  RiskLevel,
} from "@chief/types";
import { approvals } from "../db/schema.js";
import type { DatabaseContext } from "../db/client.js";
import { SecurityBoundaryError } from "./jail.js";
import { EntityNotFoundError } from "../mission/manager.js";

/**
 * SEC-05: Recursively canonicalizes any JSON-compatible structure by sorting object keys.
 * Ensures deterministic hashing regardless of object key order.
 */
export function canonicalizeContext(obj: unknown): string {
  if (obj === null || typeof obj !== "object") {
    return JSON.stringify(obj);
  }
  if (Array.isArray(obj)) {
    return "[" + obj.map(canonicalizeContext).join(",") + "]";
  }
  const keys = Object.keys(obj as Record<string, unknown>).sort();
  const entries = keys.map(
    (k) => `${JSON.stringify(k)}:${canonicalizeContext((obj as Record<string, unknown>)[k])}`
  );
  return "{" + entries.join(",") + "}";
}

/**
 * SEC-05: Computes SHA-256 hash over all security-critical context fields.
 */
export function computeContextHash(context: {
  missionId?: string;
  taskId: string;
  agentRole?: string;
  toolName?: string;
  actionType: string;
  workspaceRoot: string;
  paramsOrPayload: unknown;
}): string {
  const canonical = canonicalizeContext(context);
  return crypto.createHash("sha256").update(canonical).digest("hex");
}

export function computePayloadHash(payload: string): string {
  return crypto.createHash("sha256").update(payload).digest("hex");
}

export class ApprovalEngine {
  constructor(private dbCtx: DatabaseContext) {}

  /**
   * Creates a tamper-evident approval request with full context binding and an expiration TTL.
   */
  public async createRequest(input: {
    missionId?: string;
    taskId: string;
    agentRole?: string;
    toolName?: string;
    actionType: "file_write" | "command_exec" | "network_request";
    description: string;
    payload: string;
    workspaceRoot: string;
    riskLevel: RiskLevel;
    params?: Record<string, unknown>;
    ttlMs?: number;
  }): Promise<ApprovalRequest> {
    const {
      missionId,
      taskId,
      agentRole,
      toolName,
      actionType,
      description,
      payload,
      workspaceRoot,
      riskLevel,
      params,
      ttlMs = 10 * 60 * 1000, // 10 minutes default TTL
    } = input;

    const id = `approval_${crypto.randomUUID()}`;
    const now = new Date();
    const createdAt = now.toISOString();
    const expiresAt = new Date(now.getTime() + ttlMs).toISOString();

    // SEC-05: Bind full execution context to the payload hash
    const payloadHash = computeContextHash({
      missionId,
      taskId,
      agentRole,
      toolName,
      actionType,
      workspaceRoot,
      paramsOrPayload: params ?? payload,
    });

    const [created] = await this.dbCtx.db
      .insert(approvals)
      .values({
        id,
        taskId,
        actionType,
        description,
        payload,
        payloadHash,
        workspaceRoot,
        riskLevel,
        status: "PENDING",
        createdAt,
        expiresAt,
      })
      .returning();

    return {
      id: created.id,
      taskId: created.taskId,
      actionType: created.actionType as "file_write" | "command_exec" | "network_request",
      description: created.description,
      payload: created.payload,
      payloadHash: created.payloadHash,
      workspaceRoot: created.workspaceRoot,
      riskLevel: created.riskLevel as RiskLevel,
      status: created.status as ApprovalStatus,
      createdAt: created.createdAt,
      expiresAt: created.expiresAt,
    };
  }

  /**
   * Responds to an approval request (Approve or Reject), with expiration and payload tampering checks.
   */
  public async respond(input: {
    approvalId: string;
    decision: "APPROVED" | "REJECTED";
    expectedPayload?: string;
  }): Promise<ApprovalRequest> {
    const { approvalId, decision, expectedPayload } = input;
    const now = new Date();
    const respondedAt = now.toISOString();

    this.dbCtx.sqlite.exec("BEGIN IMMEDIATE TRANSACTION;");
    let updatedRow: any;
    try {
      const record = this.dbCtx.sqlite
        .prepare("SELECT * FROM approvals WHERE id = ?")
        .get(approvalId) as any;

      if (!record) {
        throw new EntityNotFoundError("ApprovalRequest", approvalId);
      }

      // 1. Check Expiration (persisting EXPIRED atomically if expired while PENDING)
      if (new Date(record.expires_at) <= now) {
        if (record.status === "PENDING") {
          this.dbCtx.sqlite
            .prepare("UPDATE approvals SET status = 'EXPIRED' WHERE id = ? AND status = 'PENDING'")
            .run(approvalId);
          this.dbCtx.sqlite.exec("COMMIT;");
        } else {
          this.dbCtx.sqlite.exec("ROLLBACK;");
        }
        throw new SecurityBoundaryError(
          `Approval request '${approvalId}' expired at ${record.expires_at} and cannot be processed.`
        );
      }

      // 2. State Guard
      if (record.status !== "PENDING") {
        throw new SecurityBoundaryError(
          `Approval request '${approvalId}' cannot be resolved; current status is '${record.status}'.`
        );
      }

      // 3. Lifecycle Race Guard: fail closed if task/mission was cancelled, failed, or superseded
      const taskRow = this.dbCtx.sqlite
        .prepare(
          "SELECT id, mission_id, status, current_approval_id FROM tasks WHERE id = ?"
        )
        .get(record.task_id) as
        | {
            id: string;
            mission_id: string;
            status: string;
            current_approval_id: string | null;
          }
        | undefined;

      if (taskRow) {
        const missionRow = this.dbCtx.sqlite
          .prepare("SELECT id, status, cancelled_at FROM missions WHERE id = ?")
          .get(taskRow.mission_id) as
          | { id: string; status: string; cancelled_at: string | null }
          | undefined;

        if (
          missionRow &&
          (missionRow.cancelled_at ||
            missionRow.status === "FAILED" ||
            missionRow.status === "COMPLETED")
        ) {
          throw new SecurityBoundaryError(
            `Approval request '${approvalId}' cannot be resolved because parent mission '${missionRow.id}' is ${
              missionRow.cancelled_at ? "cancelled" : missionRow.status
            }.`
          );
        }

        if (taskRow.status === "FAILED" || taskRow.status === "DONE") {
          throw new SecurityBoundaryError(
            `Approval request '${approvalId}' cannot be resolved because task '${taskRow.id}' is in terminal '${taskRow.status}' status.`
          );
        }

        if (taskRow.current_approval_id && taskRow.current_approval_id !== approvalId) {
          throw new SecurityBoundaryError(
            `Approval request '${approvalId}' has been superseded by '${taskRow.current_approval_id}'.`
          );
        }
      }

      // 4. Payload Integrity Check (Anti-Tampering)
      if (expectedPayload !== undefined) {
        if (
          computePayloadHash(expectedPayload) !== record.payload_hash &&
          expectedPayload !== record.payload
        ) {
          throw new SecurityBoundaryError(
            `Payload verification failed: Action payload has been modified since approval request was created.`
          );
        }
      }

      // 5. Atomic Conditional Transition
      const upd = this.dbCtx.sqlite
        .prepare(
          "UPDATE approvals SET status = ?, responded_at = ? WHERE id = ? AND status = 'PENDING'"
        )
        .run(decision, respondedAt, approvalId);

      if (upd.changes !== 1) {
        throw new SecurityBoundaryError(
          `Approval request '${approvalId}' could not be updated due to concurrent state change.`
        );
      }

      updatedRow = this.dbCtx.sqlite
        .prepare("SELECT * FROM approvals WHERE id = ?")
        .get(approvalId);

      this.dbCtx.sqlite.exec("COMMIT;");
    } catch (err) {
      // Only rollback if transaction is still open (expired branch may have committed EXPIRED status)
      try {
        if (this.dbCtx.sqlite.isTransaction) {
          this.dbCtx.sqlite.exec("ROLLBACK;");
        }
      } catch {
        try {
          this.dbCtx.sqlite.exec("ROLLBACK;");
        } catch {
          // already rolled back or committed
        }
      }
      throw err;
    }

    return {
      id: updatedRow.id,
      taskId: updatedRow.task_id,
      actionType: updatedRow.action_type as "file_write" | "command_exec" | "network_request",
      description: updatedRow.description,
      payload: updatedRow.payload,
      payloadHash: updatedRow.payload_hash,
      workspaceRoot: updatedRow.workspace_root,
      riskLevel: updatedRow.risk_level as RiskLevel,
      status: updatedRow.status as ApprovalStatus,
      createdAt: updatedRow.created_at,
      expiresAt: updatedRow.expires_at,
      respondedAt: updatedRow.responded_at ?? undefined,
    };
  }

  /**
   * SEC-03 & SEC-05: Atomically consumes an approved action in SQLite before execution.
   * Enforces single-use consumption and full context binding.
   */
  public async consumeApprovedAction(input: {
    approvalId: string;
    missionId?: string;
    taskId: string;
    agentRole?: string;
    toolName?: string;
    actionType: string;
    workspaceRoot: string;
    paramsOrPayload: unknown;
  }): Promise<boolean> {
    const {
      approvalId,
      missionId,
      taskId,
      agentRole,
      toolName,
      actionType,
      workspaceRoot,
      paramsOrPayload,
    } = input;

    const [record] = await this.dbCtx.db
      .select()
      .from(approvals)
      .where(eq(approvals.id, approvalId));

    if (!record) {
      throw new SecurityBoundaryError(`Approval '${approvalId}' not found.`);
    }

    // Check status is APPROVED
    if (record.status !== "APPROVED") {
      throw new SecurityBoundaryError(
        `Action blocked: Approval status is '${record.status}', expected 'APPROVED'.`
      );
    }

    // Check expiration
    if (new Date(record.expiresAt) <= new Date()) {
      throw new SecurityBoundaryError(
        `Action blocked: Approval '${approvalId}' has expired.`
      );
    }

    // SEC-05: Task Binding
    if (record.taskId !== taskId) {
      throw new SecurityBoundaryError(
        `Action blocked: Approval is bound to task '${record.taskId}', not '${taskId}'.`
      );
    }

    // SEC-05: Workspace Binding
    if (record.workspaceRoot !== workspaceRoot) {
      throw new SecurityBoundaryError(
        `Action blocked: Approval is bound to workspace '${record.workspaceRoot}', not '${workspaceRoot}'.`
      );
    }

    // SEC-05: ActionType Binding
    if (record.actionType !== actionType) {
      throw new SecurityBoundaryError(
        `Action blocked: Approval is bound to actionType '${record.actionType}', not '${actionType}'.`
      );
    }

    // SEC-05: Payload & Context Hash Binding
    const expectedContextHash = computeContextHash({
      missionId,
      taskId,
      agentRole,
      toolName,
      actionType,
      workspaceRoot,
      paramsOrPayload,
    });

    const isContextHashMatch = expectedContextHash === record.payloadHash;
    const isDirectPayloadMatch =
      typeof paramsOrPayload === "string" &&
      computePayloadHash(paramsOrPayload) === record.payloadHash;

    if (!isContextHashMatch && !isDirectPayloadMatch) {
      throw new SecurityBoundaryError(
        `Action blocked: Context and payload cryptographic hash mismatch.`
      );
    }

    // SEC-03: ATOMIC SINGLE-USE CONSUMPTION IN SQLITE
    // Conditional update: only succeeds if current status is APPROVED.
    const now = new Date().toISOString();
    const result = this.dbCtx.sqlite
      .prepare(
        `UPDATE approvals SET status = 'CONSUMED', responded_at = ? WHERE id = ? AND status = 'APPROVED'`
      )
      .run(now, approvalId);

    if (result.changes !== 1) {
      throw new SecurityBoundaryError(
        `Action blocked: Approval '${approvalId}' was already consumed or transitioned by another request.`
      );
    }

    return true;
  }

  /**
   * Read-only verification check for an approved action.
   */
  public async verifyApprovedAction(
    approvalId: string,
    actionPayload: string,
    workspaceRoot: string
  ): Promise<boolean> {
    const [record] = await this.dbCtx.db
      .select()
      .from(approvals)
      .where(eq(approvals.id, approvalId));

    if (!record) {
      throw new SecurityBoundaryError(`Approval '${approvalId}' not found.`);
    }

    if (record.status !== "APPROVED") {
      throw new SecurityBoundaryError(
        `Action blocked: Approval status is '${record.status}', expected 'APPROVED'.`
      );
    }

    if (new Date(record.expiresAt) <= new Date()) {
      throw new SecurityBoundaryError(
        `Action blocked: Approval '${approvalId}' has expired.`
      );
    }

    if (record.workspaceRoot !== workspaceRoot) {
      throw new SecurityBoundaryError(
        `Action blocked: Approval is bound to workspace '${record.workspaceRoot}', not '${workspaceRoot}'.`
      );
    }

    const hash = computePayloadHash(actionPayload);
    if (hash !== record.payloadHash && actionPayload !== record.payload) {
      throw new SecurityBoundaryError(
        `Action blocked: Action payload does not match approved cryptographic hash.`
      );
    }

    return true;
  }

  /**
   * List pending approvals
   */
  public async listPending(taskId?: string): Promise<ApprovalRequest[]> {
    const query = this.dbCtx.db
      .select()
      .from(approvals)
      .where(eq(approvals.status, "PENDING"))
      .orderBy(desc(approvals.createdAt));

    const records = await query;
    const filtered = taskId ? records.filter((r) => r.taskId === taskId) : records;

    return filtered.map((r) => ({
      id: r.id,
      taskId: r.taskId,
      actionType: r.actionType as "file_write" | "command_exec" | "network_request",
      description: r.description,
      payload: r.payload,
      payloadHash: r.payloadHash,
      workspaceRoot: r.workspaceRoot,
      riskLevel: r.riskLevel as RiskLevel,
      status: r.status as ApprovalStatus,
      createdAt: r.createdAt,
      expiresAt: r.expiresAt,
      respondedAt: r.respondedAt ?? undefined,
    }));
  }
}
