import { applyD1Migrations, type D1Migration } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { createD1Database } from "../../src/server/db/d1.ts";
import { getProjectBySlug, upsertProject } from "../../src/server/db/repository.ts";

interface TestWorkerEnv {
  DB: D1Database;
  TEST_MIGRATIONS: D1Migration[];
}

describe("worker D1 migrations", () => {
  it("applies 0001_init.sql and runs repository queries inside workerd", async () => {
    const workerEnv = env as unknown as TestWorkerEnv;
    await applyD1Migrations(workerEnv.DB, workerEnv.TEST_MIGRATIONS);

    const db = createD1Database(workerEnv.DB);
    const created = await upsertProject(db, {
      slug: "acme/widgets",
      displayName: "Widgets",
      forge: "github",
      repoUrl: "https://github.com/acme/widgets",
    });

    expect(await getProjectBySlug(db, "acme/widgets")).toEqual(created);
  });
});
