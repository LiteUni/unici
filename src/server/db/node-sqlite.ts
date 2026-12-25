import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import type { SqlDatabase, SqlParam, SqlRunResult, SqlStatement } from "./database.ts";

function toSqliteValue(param: SqlParam): SQLInputValue {
  return param;
}

export interface NodeSqliteDatabase extends SqlDatabase {
  readonly raw: DatabaseSync;
  close(): void;
}

export function createNodeSqliteDatabase(path = ":memory:"): NodeSqliteDatabase {
  const db = new DatabaseSync(path);
  db.exec("PRAGMA foreign_keys = ON;");
  if (path !== ":memory:") {
    db.exec("PRAGMA journal_mode = WAL;");
  }

  return {
    raw: db,
    close(): void {
      db.close();
    },
    async exec(sql: string): Promise<void> {
      db.exec(sql);
    },
    async run(sql: string, params?: readonly SqlParam[]): Promise<SqlRunResult> {
      const stmt = db.prepare(sql);
      const info = stmt.run(...(params ?? []).map(toSqliteValue));
      return {
        changes: Number(info.changes),
        lastInsertRowid: info.lastInsertRowid,
      };
    },
    async first<T = Record<string, unknown>>(
      sql: string,
      params?: readonly SqlParam[],
    ): Promise<T | null> {
      const stmt = db.prepare(sql);
      const row = stmt.get(...(params ?? []).map(toSqliteValue));
      return row === undefined ? null : (row as T);
    },
    async all<T = Record<string, unknown>>(
      sql: string,
      params?: readonly SqlParam[],
    ): Promise<T[]> {
      const stmt = db.prepare(sql);
      const rows = stmt.all(...(params ?? []).map(toSqliteValue));
      return rows as T[];
    },
    async batch(statements: readonly SqlStatement[]): Promise<SqlRunResult[]> {
      if (statements.length === 0) {
        return [];
      }
      const results: SqlRunResult[] = [];
      db.exec("BEGIN IMMEDIATE");
      try {
        for (const statement of statements) {
          const stmt = db.prepare(statement.sql);
          const info = stmt.run(...(statement.params ?? []).map(toSqliteValue));
          results.push({
            changes: Number(info.changes),
            lastInsertRowid: info.lastInsertRowid,
          });
        }
        db.exec("COMMIT");
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
      return results;
    },
  };
}

export async function runMigrations(
  db: SqlDatabase,
  migrationsDir = resolve(process.cwd(), "migrations"),
): Promise<string[]> {
  await db.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      name TEXT PRIMARY KEY,
      applied_at INTEGER NOT NULL
    );
  `);
  const appliedRows = await db.all<{ name: string }>("SELECT name FROM schema_migrations");
  const applied = new Set(appliedRows.map((row) => row.name));
  const files = readdirSync(migrationsDir)
    .filter((entry) => entry.endsWith(".sql"))
    .toSorted();
  const newlyApplied: string[] = [];

  for (const file of files) {
    if (applied.has(file)) {
      continue;
    }
    const sql = readFileSync(resolve(migrationsDir, file), "utf8");
    await db.exec(sql);
    await db.run("INSERT INTO schema_migrations (name, applied_at) VALUES (?, ?)", [
      file,
      Date.now(),
    ]);
    newlyApplied.push(file);
  }
  return newlyApplied;
}
