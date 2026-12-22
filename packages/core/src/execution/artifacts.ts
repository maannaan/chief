import crypto from "node:crypto";
import { z } from "zod";
import type {
  AgentRole,
  ArtifactReference,
  ArtifactType,
  ArtifactVerificationStatus,
  StructuredArtifact,
  ToolName,
} from "@chief/types";
import type { DatabaseContext } from "../db/client.js";
import { redactSensitiveCredentials } from "../security/audit.js";

export const MAX_ARTIFACT_CONTENT_CHARS = 8000;
export const MAX_ARTIFACT_SUMMARY_CHARS = 1500;

export const ArtifactTypeSchema = z.enum(["file", "diff", "report", "verification"]);

export const ArtifactVerificationStatusSchema = z.enum(["UNVERIFIED", "VERIFIED", "FAILED"]);

export const CreateArtifactInputSchema = z
  .object({
    missionId: z.string().min(1),
    taskId: z.string().min(1),
    producingRole: z.enum(["researcher", "engineer", "reviewer"]),
    producingTool: z.enum([
      "list_directory",
      "read_file",
      "search_files",
      "write_file",
      "execute_approved_command",
      "inspect_diff",
      "run_approved_verification",
    ]),
    artifactType: ArtifactTypeSchema,
    filePath: z.string().min(1).optional(),
    content: z.string().optional(),
    contentRef: z.string().min(1).optional(),
    summary: z.string().min(1),
    idempotencyKey: z.string().min(1).max(200).optional(),
  })
  .refine(
    (v) => Boolean(v.content !== undefined || v.contentRef !== undefined || v.filePath !== undefined),
    {
      message: "Artifact must provide at least one of 'content', 'contentRef', or 'filePath'.",
    }
  );

export type CreateArtifactInput = z.infer<typeof CreateArtifactInputSchema>;

export const StructuredArtifactSchema = z.object({
  artifactId: z.string().min(1),
  missionId: z.string().min(1),
  taskId: z.string().min(1),
  producingRole: z.enum(["researcher", "engineer", "reviewer"]),
  producingTool: z.enum([
    "list_directory",
    "read_file",
    "search_files",
    "write_file",
    "execute_approved_command",
    "inspect_diff",
    "run_approved_verification",
  ]),
  artifactType: ArtifactTypeSchema,
  filePath: z.string().min(1).optional(),
  content: z.string().optional(),
  contentRef: z.string().min(1).optional(),
  summary: z.string().min(1),
  contentHash: z.string().regex(/^[a-f0-9]{64}$/),
  createdAt: z.string().min(1),
  verificationStatus: ArtifactVerificationStatusSchema,
  evidenceRef: z.string().min(1).optional(),
  superseded: z.boolean().optional(),
});

export function sanitizeArtifactText(input: string, maxChars: number): string {
  const redacted = redactSensitiveCredentials(input);
  if (redacted.length <= maxChars) {
    return redacted;
  }
  return redacted.slice(0, maxChars) + "\n...[truncated]";
}

export function computeArtifactContentHash(input: {
  artifactType: ArtifactType;
  filePath?: string;
  content?: string;
  contentRef?: string;
  summary: string;
}): string {
  const canonical = JSON.stringify({
    artifactType: input.artifactType,
    filePath: input.filePath ?? null,
    content: input.content ?? null,
    contentRef: input.contentRef ?? null,
    summary: input.summary,
  });
  return crypto.createHash("sha256").update(canonical, "utf8").digest("hex");
}

export function verifyArtifactIntegrity(artifact: StructuredArtifact): boolean {
  if (!artifact.contentHash || !/^[a-f0-9]{64}$/.test(artifact.contentHash)) {
    return false;
  }
  const expected = computeArtifactContentHash({
    artifactType: artifact.artifactType,
    filePath: artifact.filePath,
    content: artifact.content,
    contentRef: artifact.contentRef,
    summary: artifact.summary,
  });
  return expected === artifact.contentHash;
}

export function toArtifactReference(artifact: StructuredArtifact): ArtifactReference {
  return {
    artifactId: artifact.artifactId,
    missionId: artifact.missionId,
    taskId: artifact.taskId,
    producingRole: artifact.producingRole,
    producingTool: artifact.producingTool,
    artifactType: artifact.artifactType,
    filePath: artifact.filePath,
    contentRef: artifact.contentRef,
    summary: artifact.summary,
    contentHash: artifact.contentHash,
    verificationStatus: artifact.verificationStatus,
    evidenceRef: artifact.evidenceRef,
    createdAt: artifact.createdAt,
  };
}

function mapArtifactRow(row: any): StructuredArtifact {
  return {
    artifactId: row.id,
    missionId: row.mission_id,
    taskId: row.task_id,
    producingRole: row.producing_role as AgentRole,
    producingTool: row.producing_tool as ToolName,
    artifactType: row.artifact_type as ArtifactType,
    filePath: row.file_path && row.file_path !== "" ? row.file_path : undefined,
    content: row.content ?? undefined,
    contentRef: row.content_ref ?? undefined,
    summary: row.summary,
    contentHash: row.content_hash,
    createdAt: row.created_at,
    verificationStatus: (row.verification_status ?? "UNVERIFIED") as ArtifactVerificationStatus,
    evidenceRef: row.evidence_ref ?? undefined,
    superseded: Boolean(row.superseded),
  };
}

/**
 * Durable, provenance-aware artifact store backed by SQLite.
 * Enforces Zod schema validation, secret redaction, SHA-256 content hashes,
 * mission/task ownership binding, idempotency on retry, and no self-certification.
 */
export class ArtifactStore {
  constructor(private readonly dbCtx: DatabaseContext) {}

  public recordArtifact(rawInput: CreateArtifactInput): StructuredArtifact {
    const parsed = CreateArtifactInputSchema.safeParse(rawInput);
    if (!parsed.success) {
      const details = parsed.error.issues
        .map((i) => `${i.path.join(".") || "artifact"}: ${i.message}`)
        .join("; ");
      throw new Error(`Invalid artifact input: ${details}`);
    }

    const input = parsed.data;
    const sanitizedSummary = sanitizeArtifactText(input.summary, MAX_ARTIFACT_SUMMARY_CHARS);
    const sanitizedContent =
      input.content !== undefined
        ? sanitizeArtifactText(input.content, MAX_ARTIFACT_CONTENT_CHARS)
        : undefined;
    const sanitizedFilePath = input.filePath
      ? sanitizeArtifactText(input.filePath, 500)
      : undefined;
    const sanitizedContentRef = input.contentRef
      ? sanitizeArtifactText(input.contentRef, 500)
      : undefined;

    const contentHash = computeArtifactContentHash({
      artifactType: input.artifactType,
      filePath: sanitizedFilePath,
      content: sanitizedContent,
      contentRef: sanitizedContentRef,
      summary: sanitizedSummary,
    });

    const id = `artifact_${crypto.randomUUID()}`;
    const createdAt = new Date().toISOString();

    // Producer-created artifacts ALWAYS start UNVERIFIED (never self-certified)
    const verificationStatus: ArtifactVerificationStatus = "UNVERIFIED";

    let txActive = false;
    this.dbCtx.sqlite.exec("BEGIN IMMEDIATE TRANSACTION;");
    txActive = true;
    try {
      // Verify task exists and belongs to the specified mission
      const taskRow = this.dbCtx.sqlite
        .prepare("SELECT id, mission_id FROM tasks WHERE id = ?")
        .get(input.taskId) as { id: string; mission_id: string } | undefined;

      if (!taskRow) {
        throw new Error(`Cannot record artifact: task '${input.taskId}' does not exist.`);
      }
      if (taskRow.mission_id !== input.missionId) {
        throw new Error(
          `Artifact mission mismatch: task '${input.taskId}' belongs to mission '${taskRow.mission_id}', not '${input.missionId}'.`
        );
      }

      // Idempotency guard: prevent duplicate artifact creation on retry/replay
      if (input.idempotencyKey) {
        const existing = this.dbCtx.sqlite
          .prepare(
            `SELECT * FROM artifacts
             WHERE task_id = ? AND idempotency_key = ? AND superseded = 0
             LIMIT 1`
          )
          .get(input.taskId, input.idempotencyKey) as any;

        if (existing) {
          this.dbCtx.sqlite.exec("COMMIT;");
          txActive = false;
          return mapArtifactRow(existing);
        }
      }

      this.dbCtx.sqlite
        .prepare(
          `INSERT INTO artifacts (
            id, mission_id, task_id, producing_role, producing_tool,
            file_path, artifact_type, content, content_ref, summary,
            content_hash, verification_status, evidence_ref, superseded,
            idempotency_key, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 0, ?, ?)`
        )
        .run(
          id,
          input.missionId,
          input.taskId,
          input.producingRole,
          input.producingTool,
          sanitizedFilePath ?? sanitizedContentRef ?? "",
          input.artifactType,
          sanitizedContent ?? null,
          sanitizedContentRef ?? null,
          sanitizedSummary,
          contentHash,
          verificationStatus,
          input.idempotencyKey ?? null,
          createdAt
        );

      const inserted = this.dbCtx.sqlite
        .prepare("SELECT * FROM artifacts WHERE id = ?")
        .get(id) as any;

      this.dbCtx.sqlite.exec("COMMIT;");
      txActive = false;
      return mapArtifactRow(inserted);
    } catch (err) {
      if (txActive) {
        txActive = false;
        try {
          this.dbCtx.sqlite.exec("ROLLBACK;");
        } catch {
          // Preserve original error
        }
      }
      throw err;
    }
  }

  public getArtifact(artifactId: string): StructuredArtifact | null {
    const row = this.dbCtx.sqlite
      .prepare("SELECT * FROM artifacts WHERE id = ?")
      .get(artifactId) as any;
    return row ? mapArtifactRow(row) : null;
  }

  public listMissionArtifacts(
    missionId: string,
    options?: { includeSuperseded?: boolean }
  ): StructuredArtifact[] {
    const includeSuperseded = options?.includeSuperseded ?? false;
    const rows = (
      includeSuperseded
        ? this.dbCtx.sqlite
            .prepare("SELECT * FROM artifacts WHERE mission_id = ? ORDER BY created_at ASC, id ASC")
            .all(missionId)
        : this.dbCtx.sqlite
            .prepare(
              "SELECT * FROM artifacts WHERE mission_id = ? AND superseded = 0 ORDER BY created_at ASC, id ASC"
            )
            .all(missionId)
    ) as any[];
    return rows.map(mapArtifactRow);
  }

  public listTaskArtifacts(
    taskId: string,
    options?: { includeSuperseded?: boolean }
  ): StructuredArtifact[] {
    const includeSuperseded = options?.includeSuperseded ?? false;
    const rows = (
      includeSuperseded
        ? this.dbCtx.sqlite
            .prepare("SELECT * FROM artifacts WHERE task_id = ? ORDER BY created_at ASC, id ASC")
            .all(taskId)
        : this.dbCtx.sqlite
            .prepare(
              "SELECT * FROM artifacts WHERE task_id = ? AND superseded = 0 ORDER BY created_at ASC, id ASC"
            )
            .all(taskId)
    ) as any[];
    return rows.map(mapArtifactRow);
  }

  public supersedeTaskArtifacts(taskId: string): number {
    const res = this.dbCtx.sqlite
      .prepare("UPDATE artifacts SET superseded = 1 WHERE task_id = ? AND superseded = 0")
      .run(taskId);
    return Number(res.changes ?? 0);
  }

  /**
   * Updates artifact verification status strictly from an independent verifier task
   * (never self-certified by the producing task).
   */
  public verifyArtifact(input: {
    artifactId: string;
    verifierTaskId: string;
    verifierRole: AgentRole;
    status: "VERIFIED" | "FAILED";
    evidenceRef: string;
  }): StructuredArtifact {
    if (!input.evidenceRef || !input.evidenceRef.trim()) {
      throw new Error("Independent artifact verification requires a non-empty evidenceRef.");
    }
    if (input.verifierRole !== "reviewer") {
      throw new Error(
        `Artifact verification requires 'reviewer' role, received '${input.verifierRole}'.`
      );
    }

    let txActive = false;
    this.dbCtx.sqlite.exec("BEGIN IMMEDIATE TRANSACTION;");
    txActive = true;
    try {
      const existing = this.dbCtx.sqlite
        .prepare("SELECT * FROM artifacts WHERE id = ?")
        .get(input.artifactId) as any;

      if (!existing) {
        throw new Error(`Artifact '${input.artifactId}' not found.`);
      }
      if (existing.superseded) {
        throw new Error(`Artifact '${input.artifactId}' is superseded and cannot be verified.`);
      }
      if (existing.task_id === input.verifierTaskId) {
        throw new Error(
          `Self-certification prohibited: task '${input.verifierTaskId}' cannot verify its own artifact '${input.artifactId}'.`
        );
      }

      const artifact = mapArtifactRow(existing);
      if (!verifyArtifactIntegrity(artifact)) {
        throw new Error(
          `Artifact '${input.artifactId}' failed contentHash integrity verification.`
        );
      }

      const sanitizedEvidence = sanitizeArtifactText(input.evidenceRef.trim(), 500);
      this.dbCtx.sqlite
        .prepare(
          `UPDATE artifacts
           SET verification_status = ?, evidence_ref = ?
           WHERE id = ?`
        )
        .run(input.status, sanitizedEvidence, input.artifactId);

      const updated = this.dbCtx.sqlite
        .prepare("SELECT * FROM artifacts WHERE id = ?")
        .get(input.artifactId) as any;

      this.dbCtx.sqlite.exec("COMMIT;");
      txActive = false;
      return mapArtifactRow(updated);
    } catch (err) {
      if (txActive) {
        txActive = false;
        try {
          this.dbCtx.sqlite.exec("ROLLBACK;");
        } catch {
          // Preserve original error
        }
      }
      throw err;
    }
  }
}
