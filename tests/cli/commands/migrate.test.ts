import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { runMigrateCommand } from "../../../packages/cli/src/commands/migrate.ts";

describe("runMigrateCommand", () => {
  it("applies migrations to SQLite idempotently", async () => {
    const dir = mkdtempSync(join(tmpdir(), "unici-migrate-test-"));
    const dbPath = join(dir, "test.db");
    try {
      const first = await runMigrateCommand({ dbPath });
      expect(first.backend).toBe("sqlite");
      expect(first.applied).toContain("0001_init.sql");

      const second = await runMigrateCommand({ dbPath });
      expect(second.applied).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("supports in-memory SQLite", async () => {
    const result = await runMigrateCommand({ dbPath: ":memory:" });
    expect(result.backend).toBe("sqlite");
    expect(result.applied).toContain("0001_init.sql");
  });
});
