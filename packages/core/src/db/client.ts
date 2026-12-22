import { DatabaseSync } from "node:sqlite";
import { drizzle } from "drizzle-orm/sqlite-proxy";
import * as schema from "./schema.js";
import fs from "node:fs";
import path from "node:path";

export interface DatabaseContext {
  db: ReturnType<typeof drizzle<typeof schema>>;
  sqlite: DatabaseSync;
  close: () => void;
}

/**
 * SEC-07: Versioned, idempotent SQLite migrations with PRAGMA user_version.
 * Safely upgrades existing Milestone 2.1 databases without data loss.
 */
export function runDatabaseMigrations(sqlite: DatabaseSync): void {
  const versionRow = sqlite.prepare("PRAGMA user_version;").get() as Record<string, unknown> | undefined;
  const currentVersion = versionRow ? Number(Object.values(versionRow)[0] ?? 0) : 0;

  // Migration 1: Milestone 2 & 2.1 baseline tables
  if (currentVersion < 1) {
    sqlite.exec(`
      CREATE TABLE IF NOT EXISTS missions (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        objective TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'DRAFT',
        created_at TEXT NOT NULL,
        completed_at TEXT
      );

      CREATE TABLE IF NOT EXISTS tasks (
        id TEXT PRIMARY KEY,
        mission_id TEXT NOT NULL REFERENCES missions(id) ON DELETE CASCADE,
        title TEXT NOT NULL,
        description TEXT NOT NULL,
        agent_role TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'PENDING',
        sequence_order INTEGER NOT NULL DEFAULT 0,
        output_summary TEXT,
        created_at TEXT NOT NULL,
        completed_at TEXT
      );

      CREATE TABLE IF NOT EXISTS approvals (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        action_type TEXT NOT NULL,
        description TEXT NOT NULL,
        payload TEXT NOT NULL,
        risk_level TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'PENDING',
        created_at TEXT NOT NULL,
        responded_at TEXT
      );

      CREATE TABLE IF NOT EXISTS artifacts (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        file_path TEXT NOT NULL,
        artifact_type TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_tasks_mission_id ON tasks(mission_id);
      CREATE INDEX IF NOT EXISTS idx_tasks_status ON tasks(status);
      CREATE INDEX IF NOT EXISTS idx_approvals_task_id ON approvals(task_id);
      CREATE INDEX IF NOT EXISTS idx_artifacts_task_id ON artifacts(task_id);

      PRAGMA user_version = 1;
    `);
  }

  // Migration 2: Milestone 3 & 3.1 Schema Hardening
  const checkVersionRow = sqlite.prepare("PRAGMA user_version;").get() as Record<string, unknown> | undefined;
  const versionAfter1 = checkVersionRow ? Number(Object.values(checkVersionRow)[0] ?? 1) : 1;

  if (versionAfter1 < 2) {
    // Inspect approvals table to add missing columns dynamically
    const tableInfo = sqlite.prepare("PRAGMA table_info(approvals);").all() as Array<{ name: string }>;
    const colNames = new Set(tableInfo.map((c) => c.name));

    if (!colNames.has("payload_hash")) {
      sqlite.exec("ALTER TABLE approvals ADD COLUMN payload_hash TEXT NOT NULL DEFAULT '';");
    }
    if (!colNames.has("workspace_root")) {
      sqlite.exec("ALTER TABLE approvals ADD COLUMN workspace_root TEXT NOT NULL DEFAULT '';");
    }
    if (!colNames.has("expires_at")) {
      sqlite.exec("ALTER TABLE approvals ADD COLUMN expires_at TEXT NOT NULL DEFAULT '';");
    }

    // Create audit_logs table
    sqlite.exec(`
      CREATE TABLE IF NOT EXISTS audit_logs (
        id TEXT PRIMARY KEY,
        mission_id TEXT NOT NULL,
        task_id TEXT NOT NULL,
        agent_role TEXT NOT NULL,
        tool_name TEXT NOT NULL,
        operation TEXT NOT NULL,
        workspace_root TEXT NOT NULL,
        target_path_or_command TEXT NOT NULL,
        approval_id TEXT,
        approval_decision TEXT NOT NULL,
        status TEXT NOT NULL,
        block_reason TEXT,
        exit_code INTEGER,
        output_summary TEXT,
        started_at TEXT NOT NULL,
        completed_at TEXT NOT NULL,
        duration_ms INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_approvals_status ON approvals(status);
      CREATE INDEX IF NOT EXISTS idx_audit_mission_id ON audit_logs(mission_id);
      CREATE INDEX IF NOT EXISTS idx_audit_task_id ON audit_logs(task_id);

      PRAGMA user_version = 2;
    `);
  }

  // Migration 3: Workspace Verification Trust (Phase 4.1 Remediation)
  const checkVersionRow2 = sqlite.prepare("PRAGMA user_version;").get() as Record<string, unknown> | undefined;
  const versionAfter2 = checkVersionRow2 ? Number(Object.values(checkVersionRow2)[0] ?? 2) : 2;

  if (versionAfter2 < 3) {
    sqlite.exec(`
      CREATE TABLE IF NOT EXISTS workspace_trust (
        canonical_path TEXT PRIMARY KEY,
        trusted_at TEXT NOT NULL,
        granted_by TEXT NOT NULL DEFAULT 'human_user',
        revoked_at TEXT,
        revocation_reason TEXT
      );

      PRAGMA user_version = 3;
    `);
  }

  // Migration 4: Milestone 4 - Phase 4.2 Conversations, Messages, and Relational Memories
  const checkVersionRow3 = sqlite.prepare("PRAGMA user_version;").get() as Record<string, unknown> | undefined;
  const versionAfter3 = checkVersionRow3 ? Number(Object.values(checkVersionRow3)[0] ?? 3) : 3;

  if (versionAfter3 < 4) {
    sqlite.exec(`
      CREATE TABLE IF NOT EXISTS conversations (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS messages (
        id TEXT PRIMARY KEY,
        conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
        role TEXT NOT NULL,
        content TEXT NOT NULL,
        intent_category TEXT,
        intent_data TEXT,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS memories (
        id TEXT PRIMARY KEY,
        category TEXT NOT NULL,
        key TEXT NOT NULL,
        content TEXT NOT NULL,
        source_type TEXT NOT NULL,
        source_id TEXT,
        provenance TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_conversations_updated_at ON conversations(updated_at);
      CREATE INDEX IF NOT EXISTS idx_conversations_created_at ON conversations(created_at);
      CREATE INDEX IF NOT EXISTS idx_messages_conversation_id ON messages(conversation_id);
      CREATE INDEX IF NOT EXISTS idx_messages_created_at ON messages(created_at);
      CREATE INDEX IF NOT EXISTS idx_memories_category ON memories(category);
      CREATE INDEX IF NOT EXISTS idx_memories_key ON memories(key);
      CREATE INDEX IF NOT EXISTS idx_memories_created_at ON memories(created_at);

      PRAGMA user_version = 4;
    `);
  }

  // Migration 5: Milestone 4 - Phase 4.3 DAG Planning & Task Dependencies
  const checkVersionRow4 = sqlite.prepare("PRAGMA user_version;").get() as Record<string, unknown> | undefined;
  const versionAfter4 = checkVersionRow4 ? Number(Object.values(checkVersionRow4)[0] ?? 4) : 4;

  if (versionAfter4 < 5) {
    // Check missions table columns safely and idempotently
    const missionsInfo = sqlite.prepare("PRAGMA table_info(missions);").all() as Array<{ name: string }>;
    const missionCols = new Set(missionsInfo.map((c) => c.name));
    if (!missionCols.has("summary")) {
      sqlite.exec("ALTER TABLE missions ADD COLUMN summary TEXT;");
    }

    // Check tasks table columns safely and idempotently
    const tasksInfo = sqlite.prepare("PRAGMA table_info(tasks);").all() as Array<{ name: string }>;
    const taskCols = new Set(tasksInfo.map((c) => c.name));
    if (!taskCols.has("dependencies")) {
      sqlite.exec("ALTER TABLE tasks ADD COLUMN dependencies TEXT NOT NULL DEFAULT '[]';");
    }
    if (!taskCols.has("expected_output")) {
      sqlite.exec("ALTER TABLE tasks ADD COLUMN expected_output TEXT;");
    }

    sqlite.exec("PRAGMA user_version = 5;");
  }

  // Migration 6: Milestone 4 - Phase 4.4 Controlled Mission Execution
  const checkVersionRow5 = sqlite.prepare("PRAGMA user_version;").get() as Record<string, unknown> | undefined;
  const versionAfter5 = checkVersionRow5 ? Number(Object.values(checkVersionRow5)[0] ?? 5) : 5;

  if (versionAfter5 < 6) {
    sqlite.exec("BEGIN IMMEDIATE TRANSACTION;");
    try {
      const taskCols = new Set(
        (sqlite.prepare("PRAGMA table_info(tasks);").all() as Array<{ name: string }>).map((c) => c.name)
      );
      if (!taskCols.has("error_message")) {
        sqlite.exec("ALTER TABLE tasks ADD COLUMN error_message TEXT;");
      }
      if (!taskCols.has("retry_count")) {
        sqlite.exec("ALTER TABLE tasks ADD COLUMN retry_count INTEGER NOT NULL DEFAULT 0;");
      }
      if (!taskCols.has("current_tool")) {
        sqlite.exec("ALTER TABLE tasks ADD COLUMN current_tool TEXT;");
      }
      if (!taskCols.has("current_approval_id")) {
        sqlite.exec("ALTER TABLE tasks ADD COLUMN current_approval_id TEXT;");
      }

      const missionCols = new Set(
        (sqlite.prepare("PRAGMA table_info(missions);").all() as Array<{ name: string }>).map((c) => c.name)
      );
      if (!missionCols.has("failure_reason")) {
        sqlite.exec("ALTER TABLE missions ADD COLUMN failure_reason TEXT;");
      }
      if (!missionCols.has("cancelled_at")) {
        sqlite.exec("ALTER TABLE missions ADD COLUMN cancelled_at TEXT;");
      }
      if (!missionCols.has("workspace_root")) {
        sqlite.exec("ALTER TABLE missions ADD COLUMN workspace_root TEXT;");
      }
      if (!missionCols.has("plan_hash")) {
        sqlite.exec("ALTER TABLE missions ADD COLUMN plan_hash TEXT;");
      }
      if (!missionCols.has("approved_at")) {
        sqlite.exec("ALTER TABLE missions ADD COLUMN approved_at TEXT;");
      }
      if (!missionCols.has("approved_by")) {
        sqlite.exec("ALTER TABLE missions ADD COLUMN approved_by TEXT;");
      }
      if (!missionCols.has("execution_scope")) {
        sqlite.exec("ALTER TABLE missions ADD COLUMN execution_scope TEXT;");
      }
      if (!missionCols.has("approval_audit_id")) {
        sqlite.exec("ALTER TABLE missions ADD COLUMN approval_audit_id TEXT;");
      }

      // Immutability triggers on audit_logs
      sqlite.exec(`
        CREATE TRIGGER IF NOT EXISTS prevent_audit_logs_update
        BEFORE UPDATE ON audit_logs
        BEGIN
          SELECT RAISE(FAIL, 'Security violation: audit_logs records are strictly append-only and cannot be updated.');
        END;

        CREATE TRIGGER IF NOT EXISTS prevent_audit_logs_delete
        BEFORE DELETE ON audit_logs
        BEGIN
          SELECT RAISE(FAIL, 'Security violation: audit_logs records are strictly append-only and cannot be deleted.');
        END;
      `);

      // user_version is ONLY updated upon successful execution of all DDL and triggers
      sqlite.exec("PRAGMA user_version = 6;");
      sqlite.exec("COMMIT;");
    } catch (err) {
      sqlite.exec("ROLLBACK;");
      throw new Error(`Migration 6 failed and rolled back cleanly: ${(err as Error).message}`);
    }
  }

  // Migration 7: Stage 5.4-C1 Persistent Execution Lease Foundation
  const checkVersionRow6 = sqlite.prepare("PRAGMA user_version;").get() as Record<string, unknown> | undefined;
  const versionAfter6 = checkVersionRow6 ? Number(Object.values(checkVersionRow6)[0] ?? 6) : 6;

  if (versionAfter6 < 7) {
    sqlite.exec("BEGIN IMMEDIATE TRANSACTION;");
    try {
      const missionCols = new Set(
        (sqlite.prepare("PRAGMA table_info(missions);").all() as Array<{ name: string }>).map((c) => c.name)
      );
      if (!missionCols.has("execution_lease_owner")) {
        sqlite.exec("ALTER TABLE missions ADD COLUMN execution_lease_owner TEXT DEFAULT NULL;");
      }
      if (!missionCols.has("execution_lease_token")) {
        sqlite.exec("ALTER TABLE missions ADD COLUMN execution_lease_token INTEGER NOT NULL DEFAULT 0;");
      }
      if (!missionCols.has("execution_lease_expires_at")) {
        sqlite.exec("ALTER TABLE missions ADD COLUMN execution_lease_expires_at TEXT DEFAULT NULL;");
      }
      if (!missionCols.has("execution_heartbeat_at")) {
        sqlite.exec("ALTER TABLE missions ADD COLUMN execution_heartbeat_at TEXT DEFAULT NULL;");
      }

      sqlite.exec(`
        CREATE INDEX IF NOT EXISTS idx_missions_lease
        ON missions(execution_lease_owner, execution_lease_expires_at);
      `);

      sqlite.exec("PRAGMA user_version = 7;");
      sqlite.exec("COMMIT;");
    } catch (err) {
      sqlite.exec("ROLLBACK;");
      throw new Error(`Migration 7 failed and rolled back cleanly: ${(err as Error).message}`);
    }
  }

  // Migration 8: Stage 5.4-D Retry, Cancellation Consistency & Explicit Mission Reopen
  const checkVersionRow7 = sqlite.prepare("PRAGMA user_version;").get() as Record<string, unknown> | undefined;
  const versionAfter7 = checkVersionRow7 ? Number(Object.values(checkVersionRow7)[0] ?? 7) : 7;

  if (versionAfter7 < 8) {
    sqlite.exec("BEGIN IMMEDIATE TRANSACTION;");
    try {
      const missionCols = new Set(
        (sqlite.prepare("PRAGMA table_info(missions);").all() as Array<{ name: string }>).map((c) => c.name)
      );
      if (!missionCols.has("last_cancelled_at")) {
        sqlite.exec("ALTER TABLE missions ADD COLUMN last_cancelled_at TEXT DEFAULT NULL;");
      }
      if (!missionCols.has("cancellation_count")) {
        sqlite.exec("ALTER TABLE missions ADD COLUMN cancellation_count INTEGER NOT NULL DEFAULT 0;");
      }
      if (!missionCols.has("reopened_at")) {
        sqlite.exec("ALTER TABLE missions ADD COLUMN reopened_at TEXT DEFAULT NULL;");
      }
      if (!missionCols.has("reopened_by")) {
        sqlite.exec("ALTER TABLE missions ADD COLUMN reopened_by TEXT DEFAULT NULL;");
      }
      if (!missionCols.has("reopen_count")) {
        sqlite.exec("ALTER TABLE missions ADD COLUMN reopen_count INTEGER NOT NULL DEFAULT 0;");
      }

      const taskCols = new Set(
        (sqlite.prepare("PRAGMA table_info(tasks);").all() as Array<{ name: string }>).map((c) => c.name)
      );
      if (!taskCols.has("started_at")) {
        sqlite.exec("ALTER TABLE tasks ADD COLUMN started_at TEXT DEFAULT NULL;");
      }

      // Backfill cancellation history for any previously cancelled missions
      sqlite.exec(`
        UPDATE missions
        SET
          last_cancelled_at = COALESCE(last_cancelled_at, cancelled_at),
          cancellation_count = CASE
            WHEN COALESCE(cancellation_count, 0) = 0 THEN 1
            ELSE cancellation_count
          END
        WHERE cancelled_at IS NOT NULL;
      `);

      sqlite.exec("PRAGMA user_version = 8;");
      sqlite.exec("COMMIT;");
    } catch (err) {
      sqlite.exec("ROLLBACK;");
      throw new Error(`Migration 8 failed and rolled back cleanly: ${(err as Error).message}`);
    }
  }

  // Migration 9: Stage 5.9.1 Structured Artifacts & Provenance
  const checkVersionRow8 = sqlite.prepare("PRAGMA user_version;").get() as Record<string, unknown> | undefined;
  const versionAfter8 = checkVersionRow8 ? Number(Object.values(checkVersionRow8)[0] ?? 8) : 8;

  if (versionAfter8 < 9) {
    sqlite.exec("BEGIN IMMEDIATE TRANSACTION;");
    try {
      const artifactCols = new Set(
        (sqlite.prepare("PRAGMA table_info(artifacts);").all() as Array<{ name: string }>).map((c) => c.name)
      );

      if (!artifactCols.has("mission_id")) {
        sqlite.exec("ALTER TABLE artifacts ADD COLUMN mission_id TEXT NOT NULL DEFAULT '';");
      }
      if (!artifactCols.has("producing_role")) {
        sqlite.exec("ALTER TABLE artifacts ADD COLUMN producing_role TEXT NOT NULL DEFAULT 'engineer';");
      }
      if (!artifactCols.has("producing_tool")) {
        sqlite.exec("ALTER TABLE artifacts ADD COLUMN producing_tool TEXT NOT NULL DEFAULT 'write_file';");
      }
      if (!artifactCols.has("content")) {
        sqlite.exec("ALTER TABLE artifacts ADD COLUMN content TEXT DEFAULT NULL;");
      }
      if (!artifactCols.has("content_ref")) {
        sqlite.exec("ALTER TABLE artifacts ADD COLUMN content_ref TEXT DEFAULT NULL;");
      }
      if (!artifactCols.has("summary")) {
        sqlite.exec("ALTER TABLE artifacts ADD COLUMN summary TEXT NOT NULL DEFAULT '';");
      }
      if (!artifactCols.has("content_hash")) {
        sqlite.exec("ALTER TABLE artifacts ADD COLUMN content_hash TEXT NOT NULL DEFAULT '';");
      }
      if (!artifactCols.has("verification_status")) {
        sqlite.exec("ALTER TABLE artifacts ADD COLUMN verification_status TEXT NOT NULL DEFAULT 'UNVERIFIED';");
      }
      if (!artifactCols.has("evidence_ref")) {
        sqlite.exec("ALTER TABLE artifacts ADD COLUMN evidence_ref TEXT DEFAULT NULL;");
      }
      if (!artifactCols.has("superseded")) {
        sqlite.exec("ALTER TABLE artifacts ADD COLUMN superseded INTEGER NOT NULL DEFAULT 0;");
      }
      if (!artifactCols.has("idempotency_key")) {
        sqlite.exec("ALTER TABLE artifacts ADD COLUMN idempotency_key TEXT DEFAULT NULL;");
      }

      sqlite.exec(`
        CREATE INDEX IF NOT EXISTS idx_artifacts_mission_id ON artifacts(mission_id);
        CREATE INDEX IF NOT EXISTS idx_artifacts_task_superseded ON artifacts(task_id, superseded);
      `);

      // Backfill mission_id for any pre-existing artifact rows from tasks
      sqlite.exec(`
        UPDATE artifacts
        SET mission_id = COALESCE(
          (SELECT tasks.mission_id FROM tasks WHERE tasks.id = artifacts.task_id),
          ''
        )
        WHERE mission_id = '';
      `);

      sqlite.exec("PRAGMA user_version = 9;");
      sqlite.exec("COMMIT;");
    } catch (err) {
      sqlite.exec("ROLLBACK;");
      throw new Error(`Migration 9 failed and rolled back cleanly: ${(err as Error).message}`);
    }
  }
}

export function initDatabase(dbPath?: string): DatabaseContext {
  const resolvedPath =
    dbPath ??
    process.env.CHIEF_DB_PATH ??
    path.resolve(process.cwd(), "data", "chief.db");

  // Ensure data directory exists if not in-memory
  if (resolvedPath !== ":memory:") {
    const dir = path.dirname(resolvedPath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
  }

  const sqlite = new DatabaseSync(resolvedPath);

  // Performance & integrity pragmas
  sqlite.exec("PRAGMA journal_mode = WAL;");
  sqlite.exec("PRAGMA busy_timeout = 5000;");
  sqlite.exec("PRAGMA foreign_keys = ON;");

  // Run versioned migrations (SEC-07)
  runDatabaseMigrations(sqlite);

  const db = drizzle(
    async (sql, params, method) => {
      const stmt = sqlite.prepare(sql);

      if (method === "all" || method === "values") {
        const rows = stmt.all(...params) as Record<string, unknown>[];
        return { rows: rows.map((r) => Object.values(r)) };
      }

      if (method === "get") {
        const row = stmt.get(...params) as Record<string, unknown> | undefined;
        return { rows: row ? Object.values(row) : [] };
      }

      if (/returning/i.test(sql)) {
        const rows = stmt.all(...params) as Record<string, unknown>[];
        return { rows: rows.map((r) => Object.values(r)) };
      }

      stmt.run(...params);
      return { rows: [] };
    },
    { schema }
  );

  return {
    db,
    sqlite,
    close: () => {
      sqlite.close();
    },
  };
}
