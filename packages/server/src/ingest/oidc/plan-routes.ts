import type { Hono } from "hono";
import * as v from "valibot";
import {
  ingestPlanRequestSchema,
  readBoundedJsonBody,
  toHydraNumericId,
  type Evaluation,
  type TrustTier,
} from "@unici/shared";
import type { SqlDatabase } from "../../db/database.ts";
import { mapEvaluation } from "../../db/mappers.ts";
import {
  addEvalBinding,
  setEvaluationFlakeLock,
  upsertBuildPlan,
  upsertJobset,
} from "../../db/repository.ts";
import {
  authorizeGithubOidc,
  deriveOidcTrustTier,
  getEvaluationById,
  maxPlanBodyBytes,
  type GithubIngestDeps,
  type OidcBinding,
  type OidcEvaluationRow,
} from "./auth.ts";

export async function reconcileEvaluationStatusFromBuilds(params: {
  db: SqlDatabase;
  evaluationId: string;
  fallbackStatus: Evaluation["status"];
  evalError?: string | null;
  finishedAt: number;
}): Promise<void> {
  const evalError = params.evalError ?? null;
  const activeCountExpr =
    "(SELECT SUM(CASE WHEN status IN ('blocked', 'queued', 'running') THEN 1 ELSE 0 END) FROM builds WHERE evaluation_id = evaluations.id)";
  const buildCountExpr = "(SELECT COUNT(*) FROM builds WHERE evaluation_id = evaluations.id)";
  const failedCountExpr =
    "(SELECT SUM(CASE WHEN status IN ('failed_build', 'dependency_failed', 'aborted_infra') THEN 1 ELSE 0 END) FROM builds WHERE evaluation_id = evaluations.id)";
  const cancelledCountExpr =
    "(SELECT SUM(CASE WHEN status = 'cancelled' THEN 1 ELSE 0 END) FROM builds WHERE evaluation_id = evaluations.id)";
  await params.db.run(
    `UPDATE evaluations
     SET status = CASE
           WHEN ${buildCountExpr} = 0 THEN ?
           WHEN ${activeCountExpr} > 0 THEN 'running'
           WHEN ${failedCountExpr} > 0 THEN 'failed'
           WHEN ${cancelledCountExpr} > 0 THEN 'cancelled'
           ELSE 'succeeded'
         END,
         eval_error = CASE
           WHEN ? IS NOT NULL THEN ?
           WHEN ${buildCountExpr} > 0 AND (${activeCountExpr} > 0 OR ${failedCountExpr} > 0) THEN eval_error
           ELSE NULL
         END,
         finished_at = CASE
           WHEN ${buildCountExpr} > 0 AND ${activeCountExpr} > 0 THEN NULL
           WHEN ${buildCountExpr} = 0 AND ? IN ('pending', 'running') THEN NULL
           ELSE COALESCE(finished_at, ?)
         END
     WHERE id = ?`,
    [
      params.fallbackStatus,
      evalError,
      evalError,
      params.fallbackStatus,
      params.finishedAt,
      params.evaluationId,
    ],
  );
}

async function resolveOidcPlanEvaluation(params: {
  db: SqlDatabase;
  projectId: string;
  jobsetId: string;
  gitRef: string | null;
  flakeRef: string | null;
  trustTier: TrustTier;
  retry: boolean;
  oidcBinding: OidcBinding;
}): Promise<{ evaluation: Evaluation; created: boolean }> {
  const { db, projectId, jobsetId, gitRef, flakeRef, trustTier, retry, oidcBinding } = params;
  const findBoundEvaluation = async (): Promise<Evaluation | null> => {
    const row = await db.first<OidcEvaluationRow>(
      `SELECT * FROM evaluations
       WHERE project_id = ? AND commit_sha = ?
         AND oidc_repository_id = ? AND oidc_run_id = ? AND oidc_run_attempt = ?
         AND oidc_sha = ? AND oidc_ref = ?
       ORDER BY run_seq DESC LIMIT 1`,
      [
        projectId,
        oidcBinding.sha,
        oidcBinding.repositoryId,
        oidcBinding.runId,
        oidcBinding.runAttempt,
        oidcBinding.sha,
        oidcBinding.ref,
      ],
    );
    return row ? mapEvaluation(row) : null;
  };

  if (!retry) {
    const bound = await findBoundEvaluation();
    if (bound) {
      return { evaluation: bound, created: false };
    }
    const unbound = await db.first<OidcEvaluationRow>(
      `SELECT * FROM evaluations
       WHERE project_id = ? AND commit_sha = ? AND oidc_run_id IS NULL
       ORDER BY run_seq DESC LIMIT 1`,
      [projectId, oidcBinding.sha],
    );
    if (
      unbound &&
      !(unbound.trust_tier === "trusted_only" && trustTier !== "trusted_only") &&
      (unbound.git_ref === null || gitRef === null || unbound.git_ref === gitRef)
    ) {
      const bindResult = await db.run(
        `UPDATE evaluations
         SET oidc_repository_id = ?, oidc_run_id = ?, oidc_run_attempt = ?, oidc_sha = ?, oidc_ref = ?,
             jobset_id = ?, git_ref = COALESCE(git_ref, ?), flake_ref = COALESCE(flake_ref, ?)
         WHERE id = ? AND oidc_run_id IS NULL`,
        [
          oidcBinding.repositoryId,
          oidcBinding.runId,
          oidcBinding.runAttempt,
          oidcBinding.sha,
          oidcBinding.ref,
          jobsetId,
          gitRef,
          flakeRef,
          unbound.id,
        ],
      );
      if (bindResult.changes > 0) {
        const refreshed = await getEvaluationById(db, unbound.id);
        if (refreshed) {
          return { evaluation: refreshed, created: false };
        }
      } else {
        const racedBound = await findBoundEvaluation();
        if (racedBound) {
          return { evaluation: racedBound, created: false };
        }
      }
    }
  }

  // Loop retries concurrent run_seq collisions on UNIQUE(project_id, commit_sha, run_seq)
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const id = crypto.randomUUID();
    const now = Date.now();
    const notExistsClause = retry
      ? ""
      : `
       FROM (SELECT 1)
       WHERE NOT EXISTS (
         SELECT 1 FROM evaluations
         WHERE project_id = ? AND commit_sha = ?
           AND oidc_repository_id = ? AND oidc_run_id = ? AND oidc_run_attempt = ?
           AND oidc_sha = ? AND oidc_ref = ?
       )`;
    const insertSql = `INSERT OR IGNORE INTO evaluations (
         id, project_id, jobset_id, commit_sha, run_seq, git_ref, flake_ref,
         hydra_id, status, trust_tier, started_at, created_at,
         oidc_repository_id, oidc_run_id, oidc_run_attempt, oidc_sha, oidc_ref
       )
       SELECT
         ?, ?, ?, ?,
         COALESCE((SELECT MAX(run_seq) FROM evaluations WHERE project_id = ? AND commit_sha = ?), 0) + 1,
         ?, ?, ?, 'pending', ?, ?, ?,
         ?, ?, ?, ?, ?${notExistsClause}`;
    const baseParams = [
      id,
      projectId,
      jobsetId,
      oidcBinding.sha,
      projectId,
      oidcBinding.sha,
      gitRef,
      flakeRef,
      toHydraNumericId(id),
      trustTier,
      now,
      now,
      oidcBinding.repositoryId,
      oidcBinding.runId,
      oidcBinding.runAttempt,
      oidcBinding.sha,
      oidcBinding.ref,
    ];
    const insertParams = retry
      ? baseParams
      : [
          ...baseParams,
          projectId,
          oidcBinding.sha,
          oidcBinding.repositoryId,
          oidcBinding.runId,
          oidcBinding.runAttempt,
          oidcBinding.sha,
          oidcBinding.ref,
        ];
    const insertResult = await db.run(insertSql, insertParams);
    if (insertResult.changes > 0) {
      const inserted = await getEvaluationById(db, id);
      if (inserted) {
        return { evaluation: inserted, created: true };
      }
    }
    if (!retry) {
      const racedBound = await findBoundEvaluation();
      if (racedBound) {
        return { evaluation: racedBound, created: false };
      }
    }
  }

  throw new Error("Failed to resolve OIDC evaluation after retrying run_seq collisions");
}

export function registerPlanRoutes(app: Hono, deps: GithubIngestDeps): void {
  app.post("/api/v1/ingest/plan", async (c) => {
    const auth = await authorizeGithubOidc(deps, c.req.header("authorization"));
    if (!auth.ok) {
      return c.json({ error: auth.error }, auth.status);
    }
    const bodyResult = await readBoundedJsonBody(c.req.raw, maxPlanBodyBytes);
    if (!bodyResult.ok) {
      return c.json({ error: bodyResult.error }, bodyResult.status);
    }
    const parsed = v.safeParse(ingestPlanRequestSchema, bodyResult.value);
    if (!parsed.success) {
      return c.json({ error: parsed.issues[0]?.message ?? "invalid plan payload" }, 400);
    }
    const body = parsed.output;
    if (body.projectSlug.toLowerCase() !== auth.project.slug.toLowerCase()) {
      return c.json({ error: "projectSlug does not match authenticated repository" }, 403);
    }
    if (body.commitSha !== auth.oidcBinding.sha) {
      return c.json({ error: "commitSha does not match authenticated OIDC token" }, 403);
    }

    const jobset = await upsertJobset(deps.db, {
      projectId: auth.project.id,
      name: body.jobsetName,
      branch: body.gitRef ?? auth.project.defaultBranch,
      flakeRef: body.flakeRef ?? null,
    });
    const trustTier = deriveOidcTrustTier({
      claims: auth.claims,
      defaultBranch: auth.project.defaultBranch,
      requested: body.trustTier,
    });
    const { evaluation, created } = await resolveOidcPlanEvaluation({
      db: deps.db,
      projectId: auth.project.id,
      jobsetId: jobset.id,
      gitRef: body.gitRef ?? auth.oidcBinding.ref,
      flakeRef: body.flakeRef ?? null,
      trustTier,
      retry: body.retry,
      oidcBinding: auth.oidcBinding,
    });
    if (typeof body.flakeLock === "string" && body.flakeLock.length > 0) {
      await setEvaluationFlakeLock(deps.db, evaluation.id, body.flakeLock);
    }
    const githubBinding = body.binding?.platform === "github" ? body.binding : undefined;
    // Derive repository, installation, run, and commit bindings strictly from verified OIDC claims
    await addEvalBinding(deps.db, {
      evaluationId: evaluation.id,
      platform: "github",
      repoFullName: auth.repo,
      installationId: null,
      checkSuiteId: githubBinding?.checkSuiteId ?? null,
      workflowRunId: auth.oidcBinding.runId,
      prNumber: githubBinding?.prNumber ?? null,
      externalRef: auth.oidcBinding.sha,
    });
    const effectiveTrustTier: TrustTier =
      evaluation.trustTier === "ephemeral_sandboxed" ? "ephemeral_sandboxed" : trustTier;
    const builds = await upsertBuildPlan(deps.db, {
      evaluationId: evaluation.id,
      projectId: auth.project.id,
      jobsetId: jobset.id,
      trustTier: effectiveTrustTier,
      builds: body.builds,
    });
    await reconcileEvaluationStatusFromBuilds({
      db: deps.db,
      evaluationId: evaluation.id,
      fallbackStatus: "running",
      evalError: null,
      finishedAt: Date.now(),
    });
    const refreshedEval = (await getEvaluationById(deps.db, evaluation.id)) ?? evaluation;
    const submittedDrvPaths = new Set(body.builds.map((entry) => entry.drvPath));
    const changedBuildIds = builds
      .filter((build) => submittedDrvPaths.has(build.drvPath))
      .map((build) => build.id);
    await deps.onEvaluationUpdated?.({ evaluation: refreshedEval, builds, changedBuildIds });
    return c.json(
      { evaluationId: refreshedEval.id, evaluation: refreshedEval, created, builds },
      created ? 201 : 200,
    );
  });
}
