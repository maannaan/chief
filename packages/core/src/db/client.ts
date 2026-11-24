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

  // Bootstrap schema DDL if tables do not exist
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

    -- Foreign-key lookup indexes for high-performance joins
    CREATE INDEX IF NOT EXISTS idx_tasks_mission_id ON tasks(mission_id);
    CREATE INDEX IF NOT EXISTS idx_tasks_status ON tasks(status);
    CREATE INDEX IF NOT EXISTS idx_approvals_task_id ON approvals(task_id);
    CREATE INDEX IF NOT EXISTS idx_artifacts_task_id ON artifacts(task_id);
  `);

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

      // If SQL statement contains RETURNING clause, fetch rows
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
    close: () => sqlite.close(),
  };
}
