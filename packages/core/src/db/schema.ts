import { sqliteTable, text, integer, index } from "drizzle-orm/sqlite-core";

export const missions = sqliteTable("missions", {
  id: text("id").primaryKey(),
  title: text("title").notNull(),
  objective: text("objective").notNull(),
  status: text("status", {
    enum: ["DRAFT", "PLANNING", "EXECUTING", "WAITING_APPROVAL", "COMPLETED", "FAILED"],
  }).notNull().default("DRAFT"),
  createdAt: text("created_at").notNull(),
  completedAt: text("completed_at"),
});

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
  outputSummary: text("output_summary"),
  createdAt: text("created_at").notNull(),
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
  taskId: text("task_id")
    .notNull()
    .references(() => tasks.id, { onDelete: "cascade" }),
  filePath: text("file_path").notNull(),
  artifactType: text("artifact_type", {
    enum: ["file", "diff", "report"],
  }).notNull(),
  createdAt: text("created_at").notNull(),
}, (table) => [
  index("idx_artifacts_task_id").on(table.taskId),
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
    enum: ["AUTO_APPROVED", "HUMAN_APPROVED", "REJECTED", "BLOCKED_POLICY"],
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
