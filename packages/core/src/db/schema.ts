import { sqliteTable, text, integer, index } from "drizzle-orm/sqlite-core";

export const missions = sqliteTable("missions", {
  id: text("id").primaryKey(),
  title: text("title").notNull(),
  objective: text("objective").notNull(),
  summary: text("summary"),
  status: text("status", {
    enum: ["DRAFT", "PLANNING", "EXECUTING", "WAITING_APPROVAL", "COMPLETED", "FAILED"],
  }).notNull().default("DRAFT"),
  createdAt: text("created_at").notNull(),
  completedAt: text("completed_at"),
  failureReason: text("failure_reason"),
  cancelledAt: text("cancelled_at"),
  lastCancelledAt: text("last_cancelled_at"),
  cancellationCount: integer("cancellation_count").notNull().default(0),
  reopenedAt: text("reopened_at"),
  reopenedBy: text("reopened_by"),
  reopenCount: integer("reopen_count").notNull().default(0),
  workspaceRoot: text("workspace_root"),
  planHash: text("plan_hash"),
  approvedAt: text("approved_at"),
  approvedBy: text("approved_by"),
  executionScope: text("execution_scope"),
  approvalAuditId: text("approval_audit_id"),
  executionLeaseOwner: text("execution_lease_owner"),
  executionLeaseToken: integer("execution_lease_token").notNull().default(0),
  executionLeaseExpiresAt: text("execution_lease_expires_at"),
  executionHeartbeatAt: text("execution_heartbeat_at"),
}, (table) => [
  index("idx_missions_lease").on(table.executionLeaseOwner, table.executionLeaseExpiresAt),
]);

export const tasks = sqliteTable("tasks", {
  id: text("id").primaryKey(),
  missionId: text("mission_id")
    .notNull()
    .references(() => missions.id, { onDelete: "cascade" }),
  title: text("title").notNull(),
  description: text("description").notNull(),
  agentRole: text("agent_role", {
    enum: ["researcher", "engineer", "reviewer"],
  }).notNull(),
  status: text("status", {
    enum: ["PENDING", "IN_PROGRESS", "WAITING_APPROVAL", "VERIFYING", "DONE", "FAILED"],
  }).notNull().default("PENDING"),
  sequenceOrder: integer("sequence_order").notNull().default(0),
  dependencies: text("dependencies").notNull().default("[]"),
  expectedOutput: text("expected_output"),
  outputSummary: text("output_summary"),
  errorMessage: text("error_message"),
  retryCount: integer("retry_count").notNull().default(0),
  currentTool: text("current_tool"),
  currentApprovalId: text("current_approval_id"),
  createdAt: text("created_at").notNull(),
  startedAt: text("started_at"),
  completedAt: text("completed_at"),
}, (table) => [
  index("idx_tasks_mission_id").on(table.missionId),
  index("idx_tasks_status").on(table.status),
]);

export const approvals = sqliteTable("approvals", {
  id: text("id").primaryKey(),
  taskId: text("task_id")
    .notNull()
    .references(() => tasks.id, { onDelete: "cascade" }),
  actionType: text("action_type", {
    enum: ["file_write", "command_exec", "network_request"],
  }).notNull(),
  description: text("description").notNull(),
  payload: text("payload").notNull(),
  payloadHash: text("payload_hash").notNull(),
  workspaceRoot: text("workspace_root").notNull(),
  riskLevel: text("risk_level", {
    enum: ["LOW", "MEDIUM", "HIGH"],
  }).notNull(),
  status: text("status", {
    enum: ["PENDING", "APPROVED", "REJECTED", "EXPIRED", "CONSUMED"],
  }).notNull().default("PENDING"),
  createdAt: text("created_at").notNull(),
  expiresAt: text("expires_at").notNull(),
  respondedAt: text("responded_at"),
}, (table) => [
  index("idx_approvals_task_id").on(table.taskId),
  index("idx_approvals_status").on(table.status),
]);

export const artifacts = sqliteTable("artifacts", {
  id: text("id").primaryKey(),
  missionId: text("mission_id").notNull().default(""),
  taskId: text("task_id")
    .notNull()
    .references(() => tasks.id, { onDelete: "cascade" }),
  producingRole: text("producing_role", {
    enum: ["researcher", "engineer", "reviewer"],
  })
    .notNull()
    .default("engineer"),
  producingTool: text("producing_tool").notNull().default("write_file"),
  filePath: text("file_path").notNull(),
  artifactType: text("artifact_type", {
    enum: ["file", "diff", "report", "verification"],
  }).notNull(),
  content: text("content"),
  contentRef: text("content_ref"),
  summary: text("summary").notNull().default(""),
  contentHash: text("content_hash").notNull().default(""),
  verificationStatus: text("verification_status", {
    enum: ["UNVERIFIED", "VERIFIED", "FAILED"],
  })
    .notNull()
    .default("UNVERIFIED"),
  evidenceRef: text("evidence_ref"),
  superseded: integer("superseded").notNull().default(0),
  idempotencyKey: text("idempotency_key"),
  createdAt: text("created_at").notNull(),
}, (table) => [
  index("idx_artifacts_task_id").on(table.taskId),
  index("idx_artifacts_mission_id").on(table.missionId),
  index("idx_artifacts_task_superseded").on(table.taskId, table.superseded),
]);

export const auditLogs = sqliteTable("audit_logs", {
  id: text("id").primaryKey(),
  missionId: text("mission_id").notNull(),
  taskId: text("task_id").notNull(),
  agentRole: text("agent_role").notNull(),
  toolName: text("tool_name").notNull(),
  operation: text("operation").notNull(),
  workspaceRoot: text("workspace_root").notNull(),
  targetPathOrCommand: text("target_path_or_command").notNull(),
  approvalId: text("approval_id"),
  approvalDecision: text("approval_decision", {
    enum: ["AUTO_APPROVED", "HUMAN_APPROVED", "REJECTED", "BLOCKED_POLICY", "OPERATOR_ACTION"],
  }).notNull(),
  status: text("status", {
    enum: ["SUCCESS", "FAILED", "BLOCKED", "TIMEOUT"],
  }).notNull(),
  blockReason: text("block_reason"),
  exitCode: integer("exit_code"),
  outputSummary: text("output_summary"),
  startedAt: text("started_at").notNull(),
  completedAt: text("completed_at").notNull(),
  durationMs: integer("duration_ms").notNull(),
}, (table) => [
  index("idx_audit_mission_id").on(table.missionId),
  index("idx_audit_task_id").on(table.taskId),
]);

export const workspaceTrust = sqliteTable("workspace_trust", {
  canonicalPath: text("canonical_path").primaryKey(),
  trustedAt: text("trusted_at").notNull(),
  grantedBy: text("granted_by").notNull().default("human_user"),
  revokedAt: text("revoked_at"),
  revocationReason: text("revocation_reason"),
});

export const conversations = sqliteTable(
  "conversations",
  {
    id: text("id").primaryKey(),
    title: text("title").notNull(),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
  },
  (table) => [
    index("idx_conversations_updated_at").on(table.updatedAt),
    index("idx_conversations_created_at").on(table.createdAt),
  ]
);

export const messages = sqliteTable(
  "messages",
  {
    id: text("id").primaryKey(),
    conversationId: text("conversation_id")
      .notNull()
      .references(() => conversations.id, { onDelete: "cascade" }),
    role: text("role", { enum: ["user", "assistant", "system"] }).notNull(),
    content: text("content").notNull(),
    intentCategory: text("intent_category"),
    intentData: text("intent_data"),
    createdAt: text("created_at").notNull(),
  },
  (table) => [
    index("idx_messages_conversation_id").on(table.conversationId),
    index("idx_messages_created_at").on(table.createdAt),
  ]
);

export const memories = sqliteTable(
  "memories",
  {
    id: text("id").primaryKey(),
    category: text("category").notNull(),
    key: text("key").notNull(),
    content: text("content").notNull(),
    sourceType: text("source_type").notNull(),
    sourceId: text("source_id"),
    provenance: text("provenance").notNull(),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
  },
  (table) => [
    index("idx_memories_category").on(table.category),
    index("idx_memories_key").on(table.key),
    index("idx_memories_created_at").on(table.createdAt),
  ]
);

