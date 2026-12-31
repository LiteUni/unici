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
  it("applies 0001-0004 migrations including knot_did and indexes inside workerd", async () => {
    const workerEnv = env as unknown as TestWorkerEnv;
    await applyD1Migrations(workerEnv.DB, workerEnv.TEST_MIGRATIONS);

    const db = createD1Database(workerEnv.DB);
    const created = await upsertProject(db, {
      slug: "acme/widgets",
      displayName: "Widgets",
      forge: "github",
      repoUrl: "https://github.com/acme/widgets",
      knotDid: "did:plc:knot123",
    });

    expect(await getProjectBySlug(db, "acme/widgets")).toEqual(created);
    expect(created.knotDid).toBe("did:plc:knot123");

    const indexes = await db.all<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type = 'index' AND name IN ('idx_eval_bindings_github_pr', 'idx_evaluations_project_ref_created', 'idx_builds_jobset_attr', 'idx_evaluations_oidc_binding', 'idx_evaluations_unbound_commit') ORDER BY name ASC",
    );
    expect(indexes.map((row) => row.name)).toEqual([
      "idx_builds_jobset_attr",
      "idx_eval_bindings_github_pr",
      "idx_evaluations_oidc_binding",
      "idx_evaluations_project_ref_created",
      "idx_evaluations_unbound_commit",
    ]);
  });
});
