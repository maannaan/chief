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
