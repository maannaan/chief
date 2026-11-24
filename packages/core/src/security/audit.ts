import { eq, desc } from "drizzle-orm";
import crypto from "node:crypto";
import type { AuditLogEntry } from "@chief/types";
import { auditLogs } from "../db/schema.js";
import type { DatabaseContext } from "../db/client.js";

/**
 * SEC-10: Comprehensive credential and secret redaction helper.
 * Redacts OpenAI keys, GitHub tokens, AWS IDs, Bearer tokens, URL credentials,
 * CLI argument secrets, private keys, and JWTs.
 */
export function redactSensitiveCredentials(input: string): string {
  if (!input || typeof input !== "string") return "";

  let sanitized = input;

  // 1. Private Keys
  sanitized = sanitized.replace(
    /-----BEGIN [A-Z\s]+ PRIVATE KEY-----[^-]+-----END [A-Z\s]+ PRIVATE KEY-----/gs,
    "[REDACTED_PRIVATE_KEY]"
  );

  // 2. OpenAI / Model API Keys (sk-, sk-proj-, sk-admin-)
  sanitized = sanitized.replace(
    /\b(sk-(?:proj-|admin-)?[A-Za-z0-9_\-]{20,})\b/g,
    "[REDACTED_API_KEY]"
  );

  // 3. GitHub Personal Access Tokens (ghp_, gho_, ghu_, ghs_, ghr_)
  sanitized = sanitized.replace(
    /\b(gh[pousr]_[A-Za-z0-9_]{30,})\b/g,
    "[REDACTED_GITHUB_TOKEN]"
  );

  // 4. AWS Access Key IDs
  sanitized = sanitized.replace(
    /\b(AKIA[0-9A-Z]{16})\b/g,
    "[REDACTED_AWS_KEY]"
  );

  // 5. Bearer tokens
  sanitized = sanitized.replace(
    /\b(Bearer\s+)[A-Za-z0-9_\-\.]{8,}/gi,
    "$1[REDACTED_BEARER_TOKEN]"
  );

  // 6. Credentials inside URLs (e.g. https://user:pass@github.com)
  sanitized = sanitized.replace(
    /(https?:\/\/)([^:\/\s]+):([^@\/\s]+)@/g,
    "$1$2:[REDACTED_PASSWORD]@"
  );

  // 7. CLI flag credentials (--password=..., --token=..., --key=...)
  sanitized = sanitized.replace(
    /(--(?:password|token|secret|key|api[-_]?key)[=\s])([^\s"']+)/gi,
    "$1[REDACTED_ARGUMENT]"
  );

  // 8. JSON password / secret fields
  sanitized = sanitized.replace(
    /("(?:password|secret|token|apiKey|api_key)"\s*:\s*)"[^"]+"/gi,
    '$1"[REDACTED_VALUE]"'
  );

  // 9. Standard JWT tokens
  sanitized = sanitized.replace(
    /\bey[A-Za-z0-9_\-]{15,}\.[A-Za-z0-9_\-]{15,}\.[A-Za-z0-9_\-]{15,}\b/g,
    "[REDACTED_JWT]"
  );

  return sanitized;
}

const MAX_AUDIT_OUTPUT_BYTES = 20 * 1024; // 20 KB limit per field

function boundOutput(val?: string | null): string | null {
  if (!val) return null;
  const redacted = redactSensitiveCredentials(val);
  if (redacted.length > MAX_AUDIT_OUTPUT_BYTES) {
    return redacted.slice(0, MAX_AUDIT_OUTPUT_BYTES) + "\n...[audit output truncated]";
  }
  return redacted;
}

export class AuditLogger {
  constructor(private dbCtx: DatabaseContext) {}

  /**
   * Records a security and execution audit event with sanitized summaries and bounded sizes.
   */
  public async log(entry: Omit<AuditLogEntry, "id">): Promise<AuditLogEntry> {
    const id = `audit_${crypto.randomUUID()}`;

    // SEC-10: Redact all user-controlled audit fields
    const sanitizedTarget = boundOutput(entry.targetPathOrCommand) ?? "";
    const sanitizedBlockReason = boundOutput(entry.blockReason);
    const sanitizedOutput = boundOutput(entry.outputSummary);
    const sanitizedOperation = boundOutput(entry.operation) ?? entry.operation;

    const [created] = await this.dbCtx.db
      .insert(auditLogs)
      .values({
        id,
        missionId: entry.missionId,
        taskId: entry.taskId,
        agentRole: entry.agentRole,
        toolName: entry.toolName,
        operation: sanitizedOperation,
        workspaceRoot: entry.workspaceRoot,
        targetPathOrCommand: sanitizedTarget,
        approvalId: entry.approvalId ?? null,
        approvalDecision: entry.approvalDecision,
        status: entry.status,
        blockReason: sanitizedBlockReason,
        exitCode: entry.exitCode ?? null,
        outputSummary: sanitizedOutput,
        startedAt: entry.startedAt,
        completedAt: entry.completedAt,
        durationMs: entry.durationMs,
      })
      .returning();

    return {
      id: created.id,
      missionId: created.missionId,
      taskId: created.taskId,
      agentRole: created.agentRole as AuditLogEntry["agentRole"],
      toolName: created.toolName as AuditLogEntry["toolName"],
      operation: created.operation,
      workspaceRoot: created.workspaceRoot,
      targetPathOrCommand: created.targetPathOrCommand,
      approvalId: created.approvalId ?? undefined,
      approvalDecision: created.approvalDecision as AuditLogEntry["approvalDecision"],
      status: created.status as AuditLogEntry["status"],
      blockReason: created.blockReason ?? undefined,
      exitCode: created.exitCode ?? undefined,
      outputSummary: created.outputSummary ?? undefined,
      startedAt: created.startedAt,
      completedAt: created.completedAt,
      durationMs: created.durationMs,
    };
  }

  /**
   * Retrieves audit logs for a mission or task.
   */
  public async listLogs(filters?: {
    missionId?: string;
    taskId?: string;
  }): Promise<AuditLogEntry[]> {
    let query = this.dbCtx.db.select().from(auditLogs).orderBy(desc(auditLogs.startedAt));

    const records = await query;
    let filtered = records;

    if (filters?.missionId) {
      filtered = filtered.filter((r) => r.missionId === filters.missionId);
    }
    if (filters?.taskId) {
      filtered = filtered.filter((r) => r.taskId === filters.taskId);
    }

    return filtered.map((r) => ({
      id: r.id,
      missionId: r.missionId,
      taskId: r.taskId,
      agentRole: r.agentRole as AuditLogEntry["agentRole"],
      toolName: r.toolName as AuditLogEntry["toolName"],
      operation: r.operation,
      workspaceRoot: r.workspaceRoot,
      targetPathOrCommand: r.targetPathOrCommand,
      approvalId: r.approvalId ?? undefined,
      approvalDecision: r.approvalDecision as AuditLogEntry["approvalDecision"],
      status: r.status as AuditLogEntry["status"],
      blockReason: r.blockReason ?? undefined,
      exitCode: r.exitCode ?? undefined,
      outputSummary: r.outputSummary ?? undefined,
      startedAt: r.startedAt,
      completedAt: r.completedAt,
      durationMs: r.durationMs,
    }));
  }
}
