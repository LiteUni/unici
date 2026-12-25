import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createLibsqlDatabase } from "../../server/db/libsql.ts";
import { createNodeSqliteDatabase, runMigrations } from "../../server/db/node-sqlite.ts";

export interface MigrateOptions {
  dbPath?: string;
  libsqlUrl?: string;
  libsqlAuthToken?: string;
  migrationsDir?: string;
}

export interface MigrateResult {
  backend: "sqlite" | "libsql";
  applied: string[];
}

const defaultMigrationsDir = resolve(
  fileURLToPath(new URL("../../../migrations", import.meta.url)),
);

export async function runMigrateCommand(options: MigrateOptions = {}): Promise<MigrateResult> {
  const migrationsDir = options.migrationsDir ?? defaultMigrationsDir;
  if (options.libsqlUrl) {
    const db = createLibsqlDatabase({
      url: options.libsqlUrl,
      authToken: options.libsqlAuthToken,
    });
    try {
      const applied = await runMigrations(db, migrationsDir);
      return { backend: "libsql", applied };
    } finally {
      db.close();
    }
  }

  const dbPath = options.dbPath ?? "./unici.db";
  const db = createNodeSqliteDatabase(dbPath);
  try {
    const applied = await runMigrations(db, migrationsDir);
    return { backend: "sqlite", applied };
  } finally {
    db.close();
  }
}
