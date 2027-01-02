import { applyD1Migrations, type D1Migration } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { createD1Database } from "../../packages/server/src/db/d1.ts";
import {
  getProjectBySlug,
  listSpindleSecrets,
  upsertProject,
  upsertSpindleSecret,
} from "../../packages/server/src/db/repository.ts";

interface TestWorkerEnv {
  DB: D1Database;
  TEST_MIGRATIONS: D1Migration[];
}

describe("worker D1 migrations", () => {
  it("applies 0001-0005 migrations including knot_did, repo_did, hydra_id, spindle_secrets, and indexes inside workerd", async () => {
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
    expect(created.repoDid).toBeNull();
    expect(created.defaultBranchConfirmed).toBe(false);

    const ciphertext = new Uint8Array([1, 2, 3, 4]);
    const iv = new Uint8Array([9, 8, 7, 6]);
    await upsertSpindleSecret(db, {
      repoDid: "did:plc:repo123",
      key: "API_TOKEN",
      ciphertext,
      iv,
      createdBy: "did:plc:owner123",
      createdAt: 1700000000000,
    });
    expect(await listSpindleSecrets(db, "did:plc:repo123")).toEqual([
      {
        repoDid: "did:plc:repo123",
        key: "API_TOKEN",
        ciphertext,
        iv,
        createdBy: "did:plc:owner123",
        createdAt: 1700000000000,
      },
    ]);

    const indexes = await db.all<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type = 'index' AND name IN ('idx_eval_bindings_github_pr', 'idx_evaluations_project_ref_created', 'idx_builds_jobset_attr', 'idx_evaluations_oidc_binding', 'idx_evaluations_unbound_commit', 'idx_projects_repo_did', 'idx_evaluations_hydra_id', 'idx_builds_hydra_id', 'idx_spindle_secrets_repo') ORDER BY name ASC",
    );
    expect(indexes.map((row) => row.name)).toEqual([
      "idx_builds_hydra_id",
      "idx_builds_jobset_attr",
      "idx_eval_bindings_github_pr",
      "idx_evaluations_hydra_id",
      "idx_evaluations_oidc_binding",
      "idx_evaluations_project_ref_created",
      "idx_evaluations_unbound_commit",
      "idx_projects_repo_did",
      "idx_spindle_secrets_repo",
    ]);
  });
});
